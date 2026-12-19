import { NextRequest, NextResponse } from "next/server";
import { db } from "@/server/db";
import { getPortalSessionSecret, verifyPortalSession } from "@/lib/portal-session";
import { notifyOrgAdmins } from "@/server/services/notifications";
import { cookies } from "next/headers";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params;
  // Only an explicit accept/decline may change the estimate. Before this
  // check, any other body (or a missing action) fell through to REJECTED.
  const body = (await req.json().catch(() => null)) as { action?: unknown } | null;
  const action = body?.action;
  if (action !== "accept" && action !== "decline") {
    return NextResponse.json({ error: "action must be accept or decline" }, { status: 400 });
  }

  const invoice = await db.invoice.findUnique({
    where: { portalToken: token },
    select: {
      id: true,
      number: true,
      type: true,
      status: true,
      organizationId: true,
      client: { select: { portalPassphraseHash: true } },
    },
  });
  if (!invoice || invoice.type !== "ESTIMATE") {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  // Verify portal auth cookie (set by /api/portal/[token]/auth)
  const storedHash = invoice.client?.portalPassphraseHash ?? null;
  if (storedHash) {
    const cookieStore = await cookies();
    const authCookie = cookieStore.get(`portal_auth_${token}`);
    if (!authCookie || !verifyPortalSession(authCookie.value, token, getPortalSessionSecret(), storedHash)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  if (invoice.status === "ACCEPTED" || invoice.status === "REJECTED") {
    return NextResponse.json({ error: "Estimate already finalised" }, { status: 409 });
  }

  const newStatus = action === "accept" ? "ACCEPTED" : "REJECTED";
  await db.invoice.update({ where: { id: invoice.id }, data: { status: newStatus } });

  await notifyOrgAdmins(invoice.organizationId, {
    type: newStatus === "ACCEPTED" ? "ESTIMATE_ACCEPTED" : "ESTIMATE_REJECTED",
    title: `Estimate ${newStatus === "ACCEPTED" ? "accepted" : "rejected"}`,
    body: `Client has ${newStatus === "ACCEPTED" ? "accepted" : "rejected"} estimate #${invoice.number}`,
    link: `/invoices/${invoice.id}`,
  });

  return NextResponse.json({ status: newStatus });
}
