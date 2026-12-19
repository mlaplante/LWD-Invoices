import { db } from "@/server/db";
import { notFound } from "next/navigation";
import { PaymentButtons } from "@/components/portal/PaymentButtons";
import { PortalComments } from "@/components/portal/PortalComments";
import { EstimateActions } from "@/components/portal/EstimateActions";
import { ProposalSignatureForm } from "@/components/portal/ProposalSignatureForm";
import { decryptJson } from "@/server/services/encryption";
import type { PayPalConfig, StripeConfig } from "@/server/services/gateway-config";
import { GatewayType, type InvoiceStatus } from "@/generated/prisma";
import { Button } from "@/components/ui/button";
import { Download, FileText, CheckCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatDateLong, formatCurrency } from "@/lib/format";
import { resolvePartialPaymentAmount } from "@/server/services/partial-payments";
import {
  cappedInstallmentAmount,
  invoiceOutstanding,
} from "@/server/services/invoice-outstanding";
import { getPortalBranding } from "@/lib/portal-branding";
import { PortalShell } from "@/components/portal/PortalShell";
import { resolveEarlyPayOffer } from "@/server/services/early-payment-discount";

const STATUS_BADGE: Record<InvoiceStatus, { label: string; className: string; dot: string }> = {
  DRAFT:          { label: "Draft",    className: "bg-muted text-muted-foreground",      dot: "bg-muted-foreground" },
  SENT:           { label: "Unpaid",   className: "bg-warning/12 text-warning-foreground",     dot: "bg-warning" },
  PARTIALLY_PAID: { label: "Partial",  className: "bg-accent text-accent-foreground",       dot: "bg-primary" },
  PAID:           { label: "Paid",     className: "bg-success/10 text-success-foreground", dot: "bg-success" },
  OVERDUE:        { label: "Overdue",  className: "bg-danger/10 text-danger-foreground",         dot: "bg-danger" },
  ACCEPTED:       { label: "Accepted", className: "bg-primary/10 text-primary",     dot: "bg-primary" },
  REJECTED:       { label: "Rejected", className: "bg-muted text-muted-foreground",      dot: "bg-border" },
};

const PAYABLE_STATUSES: InvoiceStatus[] = ["SENT", "PARTIALLY_PAID", "OVERDUE"];

export default async function PortalInvoicePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;

  const invoice = await db.invoice.findUnique({
    where: { portalToken: token },
    include: {
      client: true,
      currency: true,
      organization: true,
      lines: {
        include: { taxes: { include: { tax: true } }, stripeTaxBreakdown: true },
        orderBy: { sort: "asc" },
      },
      payments: { orderBy: { paidAt: "asc" } },
      partialPayments: { orderBy: { sortOrder: "asc" } },
      // Server-side only: summed into the outstanding balance below.
      creditNotesReceived: { select: { amount: true } },
      proposalContent: { select: { id: true, fileUrl: true } },
    },
  });

  if (!invoice) notFound();

  const sym = invoice.currency.symbol;
  const symPos = invoice.currency.symbolPosition;
  const f = (n: Parameters<typeof formatCurrency>[0]) => formatCurrency(n, sym, symPos, invoice.currency.code);

  // What the client still owes after payments, client credit, credit notes and
  // retainer drawdowns. The pay buttons charge exactly this (or an installment
  // capped at it), so every amount shown below derives from it.
  const outstanding = invoiceOutstanding(invoice);
  const creditNotesTotal = invoice.creditNotesReceived.reduce((sum, a) => sum + a.amount.toNumber(), 0);
  const paymentsTotal = invoice.payments
    .filter((p) => p.method !== "credit")
    .reduce((sum, p) => sum + p.amount.toNumber(), 0);
  const balanceAdjustments = [
    { label: "Credit Applied", amount: invoice.creditApplied.toNumber() },
    { label: "Credit Notes Applied", amount: creditNotesTotal },
    { label: "Retainer Applied", amount: invoice.retainerApplied.toNumber() },
    { label: "Payments Received", amount: paymentsTotal },
  ].filter((a) => a.amount > 0);
  // Show the breakdown only when something other than payments reduces the
  // balance (the payments table below already covers plain payments).
  const showBalanceBreakdown = balanceAdjustments.some((a) => a.label !== "Payments Received");

  // Load enabled gateways (configJson included so we can build the PayPal URL
  // server-side) and public comments together — both depend only on the invoice.
  const [gatewayRows, comments] = await Promise.all([
    db.gatewaySetting.findMany({
      where: { organizationId: invoice.organizationId, isEnabled: true },
      select: { gatewayType: true, surcharge: true, bankDebitSurcharge: true, label: true, configJson: true },
    }),
    db.comment.findMany({
      where: { invoiceId: invoice.id, isPrivate: false },
      orderBy: { createdAt: "asc" },
      select: { id: true, body: true, authorName: true, createdAt: true },
    }),
  ]);

  const gateways = gatewayRows.map((g) => {
    const base = {
      gatewayType: g.gatewayType,
      surcharge: g.surcharge.toNumber(),
      label: g.label ?? null,
      paypalUrl: undefined as string | undefined,
      // Present only when the Stripe gateway offers a bank debit for this
      // invoice's currency — carries its own (usually lower) surcharge.
      bankDebit: undefined as { surcharge: number; kind: "ach" | "sepa" } | undefined,
    };
    if (g.gatewayType === GatewayType.PAYPAL) {
      try {
        const config = decryptJson<PayPalConfig>(g.configJson);
        const amount = (outstanding * (1 + g.surcharge.toNumber() / 100)).toFixed(2);
        base.paypalUrl = `https://www.paypal.com/cgi-bin/webscr?cmd=_xclick&business=${encodeURIComponent(config.email)}&amount=${amount}&currency_code=${invoice.currency.code}&item_name=${encodeURIComponent(`Invoice ${invoice.number}`)}`;
      } catch {
        // configJson not set yet — PayPal button won't render
      }
    }
    if (g.gatewayType === GatewayType.STRIPE) {
      try {
        const config = decryptJson<StripeConfig>(g.configJson);
        const code = invoice.currency.code.toUpperCase();
        if (config.achDebitEnabled && code === "USD") {
          base.bankDebit = { surcharge: g.bankDebitSurcharge.toNumber(), kind: "ach" };
        } else if (config.sepaDebitEnabled && code === "EUR") {
          base.bankDebit = { surcharge: g.bankDebitSurcharge.toNumber(), kind: "sepa" };
        }
      } catch {
        // configJson not set yet — bank debit button won't render
      }
    }
    return base;
  });

  function buildPayPalUrl(amount: number): string | undefined {
    const paypalGw = gatewayRows.find((g) => g.gatewayType === GatewayType.PAYPAL);
    if (!paypalGw) return undefined;
    try {
      const config = decryptJson<PayPalConfig>(paypalGw.configJson);
      const chargedAmount = (amount * (1 + paypalGw.surcharge.toNumber() / 100)).toFixed(2);
      return `https://www.paypal.com/cgi-bin/webscr?cmd=_xclick&business=${encodeURIComponent(config.email)}&amount=${chargedAmount}&currency_code=${invoice!.currency.code}&item_name=${encodeURIComponent(`Invoice ${invoice!.number}`)}`;
    } catch {
      return undefined;
    }
  }

  const isPayable = PAYABLE_STATUSES.includes(invoice.status);

  // Live early-pay offer ("pay by X, save Y%") — only offered on the
  // full-balance path, never on installment schedules.
  const earlyPayOffer = resolveEarlyPayOffer({
    percent: invoice.earlyPayDiscountPercent?.toNumber(),
    days: invoice.earlyPayDiscountDays,
    invoiceDate: invoice.date,
    status: invoice.status,
    total: outstanding,
    paidSoFar: 0,
    hasInstallments: invoice.partialPayments.some((pp) => !pp.isPaid),
    redeemedAt: invoice.earlyPayDiscountRedeemedAt,
    now: new Date(),
  });

  const brandColor = invoice.organization.brandColor ?? "#2563eb";
  const branding = getPortalBranding(invoice.organization);

  return (
    <PortalShell branding={branding}>
      <main aria-label="Invoice details" className="space-y-6" data-template={invoice.organization.invoiceTemplate ?? "modern"}>
        {/* Invoice card */}
        <div className={cn(
          "border border-border bg-card overflow-hidden",
          (invoice.organization.invoiceTemplate ?? "modern") === "classic"
            ? "rounded-none border-t-2"
            : "rounded-[10px]"
        )}>
          {/* Invoice header */}
          <div className="px-6 py-5 text-white" style={{ backgroundColor: brandColor }}>
            <div className="flex items-start justify-between">
              <div>
                <p className="text-white/70 text-sm uppercase tracking-wide">
                  {invoice.type === "ESTIMATE" ? "Estimate" : "Invoice"}
                </p>
                <p className="text-3xl font-bold mt-1">#{invoice.number}</p>
              </div>
              <span className={cn("inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium", STATUS_BADGE[invoice.status].className)}>
                <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", STATUS_BADGE[invoice.status].dot)} aria-hidden="true" />
                <span className="sr-only">Status: </span>
                {STATUS_BADGE[invoice.status].label}
              </span>
            </div>
          </div>

          <div className="p-6 space-y-6">
            {/* Bill to + dates */}
            <div className="grid grid-cols-2 gap-6">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">Bill To</p>
                <p className="font-semibold text-foreground">{invoice.client.name}</p>
                {invoice.client.email && (
                  <p className="text-sm text-muted-foreground">{invoice.client.email}</p>
                )}
              </div>
              <div className="text-right">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">Invoice Date</p>
                <p className="text-sm text-foreground mb-3">{formatDateLong(invoice.date)}</p>
                {invoice.dueDate && (
                  <>
                    <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">Due Date</p>
                    <p className="text-sm text-foreground">{formatDateLong(invoice.dueDate)}</p>
                  </>
                )}
              </div>
            </div>

            {/* Line items */}
            <table className="w-full text-sm" aria-label="Invoice line items">
              <thead>
                <tr className="border-b border-border text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground pb-3">
                  <th className="pb-3 font-semibold">Description</th>
                  <th className="pb-3 text-right font-semibold">Qty</th>
                  <th className="pb-3 text-right font-semibold">Rate</th>
                  <th className="pb-3 text-right font-semibold">Amount</th>
                </tr>
              </thead>
              <tbody>
                {invoice.lines.map((line) => (
                  <tr key={line.id} className="border-b border-border">
                    <td className="py-3.5">
                      <p className="font-medium text-foreground">{line.name}</p>
                      {line.description && (
                        <p className="text-xs text-muted-foreground">{line.description}</p>
                      )}
                      {Number(line.discount) > 0 && (
                        <p className="text-xs text-success-foreground mt-0.5">
                          {line.discountIsPercentage
                            ? `${Number(line.discount)}% discount `
                            : "Discount "}
                          (-{f(
                            line.discountIsPercentage
                              ? Number(line.qty) * Number(line.rate) * Number(line.discount) / 100
                              : Number(line.discount)
                          )})
                        </p>
                      )}
                    </td>
                    <td className="py-3.5 text-right text-muted-foreground">
                      {Number(line.qty).toFixed(2)}
                    </td>
                    <td className="py-3.5 text-right text-muted-foreground">{f(line.rate)}</td>
                    <td className="py-3.5 text-right font-medium text-foreground">
                      {f(line.subtotal)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            {/* Totals */}
            <div className="flex justify-end">
              <div className="w-60 space-y-1.5">
                <div className="flex justify-between text-sm text-muted-foreground">
                  <span>Subtotal</span>
                  <span>{f(invoice.subtotal)}</span>
                </div>
                {invoice.discountType && Number(invoice.discountAmount) > 0 && (
                  <div className="flex justify-between text-sm text-muted-foreground">
                    <span>
                      Invoice Discount
                      {invoice.discountType === "percentage"
                        ? ` (${Number(invoice.discountAmount)}%)`
                        : ""}
                    </span>
                    <span>
                      -{f(invoice.discountType === "percentage"
                        ? Number(invoice.subtotal) * Number(invoice.discountAmount) / 100
                        : Number(invoice.discountAmount))}
                    </span>
                  </div>
                )}
                {Number(invoice.discountTotal) > 0 && (
                  <div className="flex justify-between text-sm text-muted-foreground">
                    <span>Total Discount</span>
                    <span>-{f(invoice.discountTotal)}</span>
                  </div>
                )}
                {(() => {
                  // Aggregate Stripe Tax breakdowns across lines into one
                  // row per (jurisdiction, rate). Falls back to a single
                  // "Tax" line for legacy invoices.
                  const buckets = new Map<string, { label: string; amount: number }>();
                  for (const line of invoice.lines) {
                    for (const b of line.stripeTaxBreakdown) {
                      const rate = Number(b.rateDecimal);
                      const key = `${b.jurisdictionDisplay}|${rate}`;
                      const existing = buckets.get(key);
                      const amount = Number(b.amount);
                      if (existing) existing.amount += amount;
                      else buckets.set(key, { label: `${b.jurisdictionDisplay} ${rate}%`, amount });
                    }
                  }
                  const stripeRows = Array.from(buckets.values()).sort((a, b) => b.amount - a.amount);
                  if (stripeRows.length > 0) {
                    return stripeRows.map((b) => (
                      <div key={b.label} className="flex justify-between text-sm text-muted-foreground">
                        <span>{b.label}</span>
                        <span>{f(b.amount)}</span>
                      </div>
                    ));
                  }
                  if (Number(invoice.taxTotal) > 0) {
                    return (
                      <div className="flex justify-between text-sm text-muted-foreground">
                        <span>Tax</span>
                        <span>{f(invoice.taxTotal)}</span>
                      </div>
                    );
                  }
                  return null;
                })()}
                <div className="flex justify-between border-t border-border pt-2 text-base font-bold text-foreground">
                  <span>Total</span>
                  <span className="font-display">{f(invoice.total)}</span>
                </div>
                {showBalanceBreakdown && (
                  <>
                    {balanceAdjustments.map((a) => (
                      <div key={a.label} className="flex justify-between text-sm">
                        <span className="text-muted-foreground">{a.label}</span>
                        <span className="text-success-foreground">-{f(a.amount)}</span>
                      </div>
                    ))}
                    <div className="flex justify-between text-sm font-semibold border-t border-border pt-1.5">
                      <span>Balance Due</span>
                      <span>{f(outstanding)}</span>
                    </div>
                  </>
                )}
              </div>
            </div>

            {/* Notes */}
            {invoice.notes && (
              <div className="rounded-xl bg-accent/30 p-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">Notes</p>
                <p className="text-sm text-foreground whitespace-pre-wrap">{invoice.notes}</p>
              </div>
            )}

            {/* Estimate accept/decline */}
            {invoice.type === "ESTIMATE" && (
              <EstimateActions
                invoiceId={invoice.id}
                token={token}
                currentStatus={invoice.status}
              />
            )}

            {/* Proposal signature */}
            {invoice.type === "ESTIMATE" &&
              invoice.proposalContent &&
              !invoice.signedAt &&
              invoice.status !== "ACCEPTED" &&
              invoice.status !== "REJECTED" && (
                <ProposalSignatureForm
                  token={token}
                  invoiceNumber={invoice.number}
                />
              )}

            {/* Signed indicator */}
            {invoice.signedAt && invoice.signedByName && (
              <div className="rounded-xl border border-success/30 bg-success/10 p-4 flex items-center gap-3">
                <CheckCircle className="h-5 w-5 text-success-foreground shrink-0" />
                <div>
                  <p className="text-sm font-medium text-success-foreground">
                    Signed by {invoice.signedByName}
                  </p>
                  <p className="text-xs text-success-foreground">
                    {formatDateLong(invoice.signedAt)}
                  </p>
                </div>
              </div>
            )}

            {/* View Full Proposal link */}
            {invoice.proposalContent && (
              <a
                href={`/api/portal/${token}/proposal-pdf`}
                target="_blank"
                className="inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium hover:bg-muted"
              >
                {invoice.proposalContent.fileUrl ? (
                  <>
                    <Download className="h-4 w-4" />
                    Download Proposal
                  </>
                ) : (
                  <>
                    <FileText className="h-4 w-4" />
                    View Full Proposal
                  </>
                )}
              </a>
            )}
          </div>
        </div>

        {/* Payment history */}
        {invoice.payments.length > 0 && (
          <div className="rounded-[10px] border border-border bg-card p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-base font-semibold text-foreground">Payment History</h2>
              <Button asChild variant="ghost" size="sm">
                <a href={`/api/portal/${token}/pdf`} download>
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  Download Receipt
                </a>
              </Button>
            </div>
            <table className="w-full text-sm" aria-label="Payment history">
              <thead>
                <tr className="border-b border-border text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="pb-3 font-semibold">Date</th>
                  <th className="pb-3 font-semibold">Method</th>
                  <th className="pb-3 text-right font-semibold">Amount</th>
                </tr>
              </thead>
              <tbody>
                {invoice.payments.map((p) => (
                  <tr key={p.id} className="border-b border-border last:border-0">
                    <td className="py-3.5 text-muted-foreground">{formatDateLong(p.paidAt)}</td>
                    <td className="py-3.5 capitalize text-muted-foreground">{p.method}</td>
                    <td className="py-3.5 text-right font-medium text-foreground">
                      {f(p.amount)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Payment Schedule */}
        {invoice.partialPayments.length > 0 && (
          <div className="rounded-[10px] border border-border bg-card p-6">
            <h2 className="text-base font-semibold text-foreground mb-4">Payment Schedule</h2>
            <table className="w-full text-sm" aria-label="Payment schedule">
              <thead>
                <tr className="border-b border-border text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="pb-3 font-semibold">#</th>
                  <th className="pb-3 font-semibold">Due Date</th>
                  <th className="pb-3 text-right font-semibold">Amount</th>
                  <th className="pb-3 text-right font-semibold">Status</th>
                </tr>
              </thead>
              <tbody>
                {invoice.partialPayments.map((pp, i) => (
                  <tr key={pp.id} className="border-b border-border last:border-0">
                    <td className="py-3.5 text-muted-foreground">{i + 1}</td>
                    <td className="py-3.5 text-muted-foreground">{formatDateLong(pp.dueDate)}</td>
                    <td className="py-3.5 text-right font-medium text-foreground">
                      {pp.isPercentage
                        ? `${Number(pp.amount).toFixed(0)}%`
                        : f(pp.amount)}
                    </td>
                    <td className="py-3.5 text-right">
                      {pp.isPaid ? (
                        <span className="inline-flex items-center rounded-md px-2 py-0.5 text-xs font-semibold bg-success/10 text-success-foreground">
                          Paid
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded-md px-2 py-0.5 text-xs font-semibold bg-muted text-muted-foreground">
                          Pending
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Early-payment discount offer */}
        {isPayable && earlyPayOffer && gateways.length > 0 && (
          <div className="rounded-[10px] border border-success/30 bg-success/10 p-5">
            <p className="text-sm font-semibold text-success-foreground">
              Pay by {formatDateLong(earlyPayOffer.deadline)} and save {earlyPayOffer.percent}%
            </p>
            <p className="mt-1 text-sm text-success-foreground">
              Pay the full balance online with card or bank debit by{" "}
              {formatDateLong(earlyPayOffer.deadline)} and you&apos;ll be charged{" "}
              <span className="font-semibold">{f(earlyPayOffer.discountedBalance)}</span> instead of{" "}
              <span className="line-through">{f(earlyPayOffer.balance)}</span>.
            </p>
          </div>
        )}

        {/* Payment buttons */}
        {/* Nothing to pay once credit, credit notes or a retainer cover the
            balance, even if the invoice hasn't been marked paid yet. */}
        {isPayable && outstanding > 0 && gateways.length > 0 && (() => {
          const unpaidInstallments = invoice.partialPayments.filter((pp) => !pp.isPaid);
          if (unpaidInstallments.length > 0) {
            const remaining = outstanding;

            return (
              <>
                {unpaidInstallments.map((pp, i) => {
                  const installmentAmount = cappedInstallmentAmount(
                    resolvePartialPaymentAmount(pp, invoice.total),
                    outstanding,
                  );

                  const ppPaypalUrl = buildPayPalUrl(installmentAmount);
                  const ppGateways = gateways.map((g) =>
                    g.gatewayType === "PAYPAL" ? { ...g, paypalUrl: ppPaypalUrl } : g
                  );

                  return (
                    <PaymentButtons
                      key={pp.id}
                      token={token}
                      gateways={ppGateways}
                      total={f(installmentAmount)}
                      orgName={invoice.organization.name}
                      partialPaymentId={pp.id}
                      label={`Pay Installment ${invoice.partialPayments.indexOf(pp) + 1}`}
                    />
                  );
                })}
                {remaining > 0 && (() => {
                  const fullBalanceGateways = gateways.map((g) =>
                    g.gatewayType === "PAYPAL" ? { ...g, paypalUrl: buildPayPalUrl(remaining) } : g
                  );
                  return (
                  <PaymentButtons
                    token={token}
                    gateways={fullBalanceGateways}
                    total={f(remaining)}
                    orgName={invoice.organization.name}
                    payFullBalance={true}
                    label="Pay Full Balance"
                  />
                  );
                })()}
              </>
            );
          }

          return (
            <PaymentButtons
              token={token}
              gateways={gateways}
              total={f(outstanding)}
              orgName={invoice.organization.name}
              earlyPayTotal={earlyPayOffer ? f(earlyPayOffer.discountedBalance) : undefined}
              earlyPayPercent={earlyPayOffer?.percent}
            />
          );
        })()}

        {/* Comments */}
        <PortalComments
          token={token}
          initialComments={comments.map((c) => ({
            id: c.id,
            body: c.body,
            authorName: c.authorName ?? "Client",
            createdAt: c.createdAt.toISOString(),
          }))}
        />
      </main>
    </PortalShell>
  );
}
