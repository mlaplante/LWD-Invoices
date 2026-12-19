import { db } from "@/server/db";
import {
  dashboardSessionCookieName,
  getDashboardSession,
} from "@/server/services/portal-dashboard";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Download } from "lucide-react";
import { DashboardSummaryCards } from "@/components/portal/DashboardSummaryCards";
import { DashboardInvoiceTable } from "@/components/portal/DashboardInvoiceTable";
import { DashboardPaymentHistory } from "@/components/portal/DashboardPaymentHistory";
import { DashboardProjects } from "@/components/portal/DashboardProjects";
import { HoursSection } from "@/components/portal/HoursSection";
import { SavedCards } from "@/components/portal/SavedCards";
import { formatCurrency } from "@/lib/format";
import { PayInvoicesPanel, type PayableInvoiceRow } from "@/components/portal/PayInvoicesPanel";
import { GatewayType } from "@/generated/prisma";
import { decryptJson } from "@/server/services/encryption";
import type { StripeConfig } from "@/server/services/gateway-config";
import { multiInvoiceShareSelect, toShareInput } from "@/server/services/multi-invoice-payment";
import {
  MULTI_PAYABLE_STATUSES,
  MULTI_PAYABLE_TYPES,
  fromCents,
  planShares,
} from "@/server/services/multi-invoice-payment-math";

export default async function PortalDashboardPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientToken: string }>;
  searchParams?: Promise<{ payment?: string }>;
}) {
  const { clientToken } = await params;
  const paymentResult = (await searchParams)?.payment;

  // Verify session (same pattern as layout)
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(
    dashboardSessionCookieName(clientToken)
  )?.value;

  if (!sessionToken) {
    redirect(`/portal/dashboard/${clientToken}/login`);
  }

  const client = await db.client.findUnique({
    where: { portalToken: clientToken },
    select: {
      id: true,
      name: true,
      organizationId: true,
    },
  });

  if (!client) redirect("/");

  const session = await getDashboardSession(db, sessionToken);

  if (!session || session.clientId !== client.id) {
    redirect(`/portal/dashboard/${clientToken}/login`);
  }

  // Fetch invoices (exclude drafts)
  const invoices = await db.invoice.findMany({
    where: {
      clientId: client.id,
      status: { notIn: ["DRAFT"] },
    },
    include: {
      currency: true,
      payments: { select: { amount: true, method: true, paidAt: true, id: true } },
    },
    orderBy: { date: "desc" },
  });

  // Fetch active projects viewable by client
  const projects = await db.project.findMany({
    where: {
      clientId: client.id,
      status: "ACTIVE",
      isViewable: true,
    },
    select: {
      id: true,
      name: true,
      status: true,
      dueDate: true,
      projectedHours: true,
    },
    orderBy: { dueDate: "asc" },
  });

  // Derive currency from first invoice (all client invoices typically share currency)
  const firstCurrency = invoices[0]?.currency;
  const sym = firstCurrency?.symbol ?? "$";
  const pos = firstCurrency?.symbolPosition ?? "before";

  // Compute summaries
  const summary = invoices.reduce(
    (acc, inv) => {
      const paid = inv.payments.reduce((s, p) => s + Number(p.amount), 0);
      const balance = Number(inv.total) - paid;

      if (["SENT", "PARTIALLY_PAID"].includes(inv.status) && balance > 0) {
        acc.outstandingTotal += balance;
      }
      if (inv.status === "OVERDUE" && balance > 0) {
        acc.outstandingTotal += balance;
        acc.overdueTotal += balance;
      }

      acc.invoiceRows.push({
        id: inv.id,
        number: inv.number,
        status: inv.status,
        date: inv.date.toISOString(),
        dueDate: inv.dueDate?.toISOString() ?? null,
        total: Number(inv.total).toFixed(2),
        amountPaid: paid.toFixed(2),
        portalToken: inv.portalToken ?? "",
        currency: {
          symbol: inv.currency.symbol,
          symbolPosition: inv.currency.symbolPosition,
        },
      });

      return acc;
    },
    {
      outstandingTotal: 0,
      overdueTotal: 0,
      invoiceRows: [] as Array<{
        id: string;
        number: string;
        status: string;
        date: string;
        dueDate: string | null;
        total: string;
        amountPaid: string;
        portalToken: string;
        currency: {
          symbol: string;
          symbolPosition: string;
        };
      }>,
    },
  );

  const { outstandingTotal, overdueTotal, invoiceRows } = summary;

  // Gather recent payments across all invoices (last 10)
  const allPayments = invoices
    .flatMap((inv) =>
      inv.payments.map((p) => ({
        id: p.id,
        amount: Number(p.amount).toFixed(2),
        method: p.method,
        paidAt: p.paidAt.toISOString(),
        invoiceNumber: inv.number,
        currencySymbol: sym,
      }))
    )
    .sort(
      (a, b) =>
        new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime()
    )
    .slice(0, 10);

  const multiPay = await loadMultiPay(client.id, client.organizationId);

  const projectRows = projects.map((p) => ({
    id: p.id,
    name: p.name,
    status: p.status,
    dueDate: p.dueDate?.toISOString() ?? null,
    projectedHours: p.projectedHours,
  }));

  return (
    <div className="space-y-6">
      {/* Welcome header + download */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="font-display text-3xl tracking-tight text-foreground">
            Welcome, {client.name}
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Your invoices and account overview
          </p>
        </div>
        <Button asChild variant="outline" size="sm">
          <a
            href={`/api/portal/dashboard/${clientToken}/statement`}
            download
          >
            <Download className="h-4 w-4 mr-1.5" />
            Download Statement
          </a>
        </Button>
      </div>

      {paymentResult === "success" && (
        <div className="rounded-[10px] border border-border bg-card px-4 py-3 text-sm text-foreground">
          Thank you, your payment went through. It can take a minute for the invoices below to
          show as paid.
        </div>
      )}

      {/* Summary cards */}
      <DashboardSummaryCards
        outstanding={formatCurrency(outstandingTotal, sym, pos)}
        overdue={formatCurrency(overdueTotal, sym, pos)}
        totalInvoices={invoices.length}
        currencySymbol={sym}
      />

      {multiPay && (
        <PayInvoicesPanel
          clientToken={clientToken}
          invoices={multiPay.invoices}
          cardSurcharge={multiPay.cardSurcharge}
          bankDebitByCurrency={multiPay.bankDebitByCurrency}
        />
      )}

      {/* Invoice table */}
      <DashboardInvoiceTable invoices={invoiceRows} />

      {/* Two-column: payments + projects */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <DashboardPaymentHistory payments={allPayments} />
        <DashboardProjects projects={projectRows} />
      </div>

      {/* Hours retainers */}
      <HoursSection clientId={client.id} />

      {/* Saved payment methods */}
      <SavedCards clientToken={clientToken} />
    </div>
  );
}

/**
 * Invoices the client can pay together, with what each would charge now.
 * Null when Stripe isn't set up. Amounts are a preview: the checkout
 * recomputes them server-side.
 */
async function loadMultiPay(clientId: string, organizationId: string) {
  const gateway = await db.gatewaySetting.findFirst({
    where: { organizationId, gatewayType: GatewayType.STRIPE, isEnabled: true },
    select: { surcharge: true, bankDebitSurcharge: true, configJson: true },
  });
  if (!gateway) return null;

  const rows = await db.invoice.findMany({
    where: {
      clientId,
      organizationId,
      isArchived: false,
      status: { in: [...MULTI_PAYABLE_STATUSES] },
      type: { in: [...MULTI_PAYABLE_TYPES] },
    },
    select: { ...multiInvoiceShareSelect, dueDate: true },
    orderBy: [{ dueDate: "asc" }, { date: "asc" }],
  });

  const now = new Date();
  const invoices: PayableInvoiceRow[] = [];
  for (const row of rows) {
    try {
      const { shares } = planShares([toShareInput(row)], now);
      invoices.push({
        id: row.id,
        number: row.number,
        dueDate: row.dueDate?.toISOString() ?? null,
        currencyCode: row.currency.code.toUpperCase(),
        symbol: row.currency.symbol,
        symbolPosition: row.currency.symbolPosition,
        amountDue: fromCents(shares[0].amountCents).toFixed(2),
        earlyPayDiscount: fromCents(shares[0].earlyPayDiscountCents).toFixed(2),
      });
    } catch {
      // Not payable right now (nothing due, bank payment clearing, ...).
    }
  }

  const bankDebitByCurrency: Record<string, number> = {};
  try {
    const config = decryptJson<StripeConfig>(gateway.configJson);
    if (config.achDebitEnabled) bankDebitByCurrency.USD = Number(gateway.bankDebitSurcharge);
    if (config.sepaDebitEnabled) bankDebitByCurrency.EUR = Number(gateway.bankDebitSurcharge);
  } catch {
    // Config unreadable: offer card only.
  }

  return { invoices, cardSurcharge: Number(gateway.surcharge), bankDebitByCurrency };
}
