import { NextRequest, NextResponse } from "next/server";
import { db } from "@/server/db";
import { announceClientChange, updateClientRow } from "@/server/services/client-write";
import { normalizeTags } from "@/server/services/client-csv";
import { withV1Auth } from "../../auth";
import { errorResponse } from "../../errors";
import { jsonWithETag } from "../../etag";
import { clientUpdateSchema } from "../../schemas";
import { V1_CLIENT_SELECT, serializeClient } from "../../serializers";
import { notFound, patchRecord, readBody, refuseStale, withV1Write } from "../../write";

type Params = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  return withV1Auth(
    req,
    async ({ orgId, apiKey }) => {
      const { id } = await params;

      if (apiKey) {
        const client = await db.client.findFirst({
          where: { id, organizationId: orgId },
          select: V1_CLIENT_SELECT,
        });
        if (!client) throw notFound();
        return jsonWithETag(req, { data: serializeClient(client) });
      }

      const client = await db.client.findFirst({
        where: { id, organizationId: orgId },
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          address: true,
          city: true,
          state: true,
          zip: true,
          country: true,
          taxId: true,
          notes: true,
          isArchived: true,
          createdAt: true,
          updatedAt: true,
          organizationId: true,
          invoices: {
            select: { id: true, number: true, status: true, total: true, createdAt: true },
            orderBy: { createdAt: "desc" },
            take: 10,
          },
        },
      });

      if (!client) return errorResponse(404, "not_found", "Not found");
      return jsonWithETag(req, { data: client });
    },
    { scope: "clients:read" },
  );
}

/** Contact details and tags only. */
export async function PATCH(req: NextRequest, { params }: Params): Promise<NextResponse> {
  return withV1Write(req, "clients:write", async (ctx) => {
    const { id } = await params;
    const { body } = await readBody(req, clientUpdateSchema);
    const { orgId } = ctx;

    return patchRecord(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Client" WHERE id = ${id} AND "organizationId" = ${orgId} FOR UPDATE`;
      const current = await tx.client.findFirst({
        where: { id, organizationId: orgId },
        select: { updatedAt: true },
      });
      if (!current) throw notFound();
      refuseStale(current.updatedAt, body.updated_at);

      await updateClientRow(tx, orgId, id, {
        name: body.name,
        email: body.email,
        ccEmails: body.cc_emails,
        phone: body.phone,
        address: body.address,
        city: body.city,
        state: body.state,
        zip: body.zip,
        country: body.country,
        tags: body.tags && normalizeTags(body.tags),
      });
      const client = await tx.client.findUniqueOrThrow({
        where: { id, organizationId: orgId },
        select: V1_CLIENT_SELECT,
      });
      return {
        data: serializeClient(client),
        announce: () =>
          announceClientChange(db, { action: "UPDATED", client, organizationId: orgId, actor: ctx.actor }),
      };
    });
  });
}
