/**
 * Multi-invoice portal payment: recording what Stripe tells us.
 *
 * Called by the verified Stripe webhook for checkout sessions whose metadata
 * carries multiInvoicePaymentId. The amounts come from the
 * MultiInvoicePayment rows written when the checkout was created, never from
 * the event, and the event must match that row (session id, currency, total)
 * before anything is booked.
 *
 * Idempotency: the PENDING/PROCESSING → PAID transition is a conditional
 * update inside the same transaction as the Payment inserts, so a retried or
 * concurrently delivered event finds nothing to claim and books nothing. The
 * (organizationId, transactionId, invoiceId) unique index on Payment is the
 * last line of defence.
 */
import type Stripe from "stripe";
import type { PrismaClient } from "@/generated/prisma";
import { InvoiceStatus, InvoiceType, MultiInvoicePaymentStatus, Prisma } from "@/generated/prisma";
import { earlyPayDiscountLabel } from "./early-payment-discount";
import { bookShare, fromCents, outstandingCents, toCents } from "./multi-invoice-payment-math";

type Db = PrismaClient;

export type MultiInvoiceSettledInvoice = {
  invoiceId: string;
  number: string;
  paymentCents: number;
  paidInFull: boolean;
};

export type MultiInvoiceOutcome =
  | { kind: "ignored"; reason: string }
  | { kind: "processing"; invoiceIds: string[] }
  | { kind: "failed"; invoiceIds: string[] }
  | { kind: "expired" }
  | { kind: "already_settled" }
  | { kind: "mismatch"; reason: string }
  | {
      kind: "settled";
      clientId: string;
      paymentIntentId: string;
      chargedCents: number;
      excessCents: number;
      invoices: MultiInvoiceSettledInvoice[];
    };

function paymentIntentIdOf(session: Stripe.Checkout.Session): string | null {
  const pi = session.payment_intent;
  if (typeof pi === "string") return pi;
  return pi?.id ?? null;
}

const OPEN_STATUSES = [MultiInvoicePaymentStatus.PENDING, MultiInvoicePaymentStatus.PROCESSING];

const SETTLEABLE_STATUSES: string[] = [
  InvoiceStatus.SENT,
  InvoiceStatus.PARTIALLY_PAID,
  InvoiceStatus.OVERDUE,
  InvoiceStatus.PAID,
];

/**
 * Apply one checkout.session.* event to its MultiInvoicePayment. Pure
 * database work; the webhook route does emails, notifications and Stripe
 * follow-ups from the returned outcome.
 */
export async function applyMultiInvoiceCheckoutEvent(
  db: Db,
  opts: {
    orgId: string;
    eventType: string;
    session: Stripe.Checkout.Session;
    now?: Date;
  },
): Promise<MultiInvoiceOutcome> {
  const { orgId, eventType, session } = opts;
  const now = opts.now ?? new Date();
  const id = session.metadata?.multiInvoicePaymentId;
  if (!id) return { kind: "ignored", reason: "no multiInvoicePaymentId" };

  const record = await db.multiInvoicePayment.findFirst({
    where: { id, organizationId: orgId },
    include: { allocations: true },
  });
  if (!record) return { kind: "mismatch", reason: "unknown multi-invoice payment" };
  if (record.stripeSessionId !== session.id) {
    return { kind: "mismatch", reason: "session id does not match the stored checkout" };
  }
  if (session.metadata?.clientId && session.metadata.clientId !== record.clientId) {
    return { kind: "mismatch", reason: "client does not match the stored checkout" };
  }
  const invoiceIds = record.allocations.map((a) => a.invoiceId);

  if (eventType === "checkout.session.expired") {
    await db.multiInvoicePayment.updateMany({
      where: { id, status: MultiInvoicePaymentStatus.PENDING },
      data: { status: MultiInvoicePaymentStatus.EXPIRED },
    });
    return { kind: "expired" };
  }

  if (eventType === "checkout.session.async_payment_failed") {
    const res = await db.multiInvoicePayment.updateMany({
      where: { id, status: { in: OPEN_STATUSES } },
      data: { status: MultiInvoicePaymentStatus.FAILED },
    });
    if (res.count === 0) return { kind: "already_settled" };
    await db.invoice.updateMany({
      where: { id: { in: invoiceIds }, organizationId: orgId },
      data: { bankPaymentProcessingAt: null },
    });
    return { kind: "failed", invoiceIds };
  }

  if (
    eventType !== "checkout.session.completed" &&
    eventType !== "checkout.session.async_payment_succeeded"
  ) {
    return { kind: "ignored", reason: `unhandled ${eventType}` };
  }

  // Money checks: the session must charge exactly what was priced, in the
  // currency that was priced. A mismatch is never booked; a human reconciles.
  const chargedCents = session.amount_total ?? 0;
  if (chargedCents !== toCents(Number(record.totalAmount))) {
    return { kind: "mismatch", reason: "charged total does not match the stored checkout" };
  }
  if ((session.currency ?? "").toUpperCase() !== record.currencyCode.toUpperCase()) {
    return { kind: "mismatch", reason: "currency does not match the stored checkout" };
  }

  const paymentIntentId = paymentIntentIdOf(session) ?? session.id;

  // Bank debit submitted but not settled: mark the invoices as clearing and
  // wait for async_payment_succeeded.
  if (eventType === "checkout.session.completed" && session.payment_status === "unpaid") {
    const res = await db.multiInvoicePayment.updateMany({
      where: { id, status: MultiInvoicePaymentStatus.PENDING },
      data: { status: MultiInvoicePaymentStatus.PROCESSING, paymentIntentId },
    });
    if (res.count > 0) {
      await db.invoice.updateMany({
        where: { id: { in: invoiceIds }, organizationId: orgId },
        data: { bankPaymentProcessingAt: now },
      });
    }
    return { kind: "processing", invoiceIds };
  }
  if (session.payment_status !== "paid") {
    return { kind: "ignored", reason: `payment_status ${session.payment_status}` };
  }

  return db.$transaction(async (tx) => {
    // Claim the record. Any state but PAID can be claimed: Stripe has the
    // money, so even a checkout we had marked expired must be recorded.
    const claimed = await tx.multiInvoicePayment.updateMany({
      where: { id, status: { not: MultiInvoicePaymentStatus.PAID } },
      data: { status: MultiInvoicePaymentStatus.PAID, paidAt: now, paymentIntentId },
    });
    if (claimed.count === 0) return { kind: "already_settled" } as const;

    const settled: MultiInvoiceSettledInvoice[] = [];
    // An allocation whose invoice was deleted is gone with it (cascade); its
    // share and surcharge are the difference between the stored totals and
    // what's left.
    const allocatedCents = record.allocations.reduce(
      (s, a) => s + toCents(Number(a.amount)) + toCents(Number(a.surchargeAmount)),
      0,
    );
    let excessCents = Math.max(0, toCents(Number(record.totalAmount)) - allocatedCents);

    // Lock the invoices in a stable order before reading their balances, so a
    // second settlement (an overlapping checkout paid at the same moment)
    // waits and then sees this one's payments instead of the same balance.
    const allocations = [...record.allocations].sort((a, b) =>
      a.invoiceId < b.invoiceId ? -1 : a.invoiceId > b.invoiceId ? 1 : 0,
    );
    if (allocations.length > 0) {
      await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" IN (${Prisma.join(
        allocations.map((a) => a.invoiceId),
      )}) ORDER BY "id" FOR UPDATE`;
    }

    for (const alloc of allocations) {
      const inv = await tx.invoice.findFirst({
        where: { id: alloc.invoiceId, organizationId: orgId },
        select: {
          id: true,
          number: true,
          type: true,
          status: true,
          clientId: true,
          currency: { select: { code: true } },
          total: true,
          creditApplied: true,
          retainerApplied: true,
          earlyPayDiscountPercent: true,
          earlyPayDiscountDays: true,
          earlyPayDiscountRedeemedAt: true,
          payments: { select: { amount: true, method: true } },
          creditNotesReceived: { select: { amount: true } },
        },
      });
      const shareCents = toCents(Number(alloc.amount));
      const surchargeCents = toCents(Number(alloc.surchargeAmount));
      // Book only on an invoice that is still this client's, in the priced
      // currency, and still a bill (paid counts: it just owes nothing now).
      // Anything else keeps the money as client credit for a person to sort.
      if (
        !inv ||
        inv.clientId !== record.clientId ||
        inv.currency.code.toUpperCase() !== record.currencyCode.toUpperCase() ||
        !SETTLEABLE_STATUSES.includes(inv.status)
      ) {
        excessCents += shareCents + surchargeCents;
        continue;
      }

      const owedNow = outstandingCents({
        total: Number(inv.total),
        payments: inv.payments.map((p) => ({ amount: Number(p.amount), method: p.method })),
        creditApplied: Number(inv.creditApplied),
        creditNotesApplied: inv.creditNotesReceived.reduce((s, c) => s + Number(c.amount), 0),
        retainerApplied: Number(inv.retainerApplied),
      });
      const booked = bookShare({
        shareCents,
        surchargeCents,
        plannedDiscountCents: toCents(Number(alloc.earlyPayDiscount)),
        outstandingCentsNow: owedNow,
        discountStillAvailable:
          !inv.earlyPayDiscountRedeemedAt && Number(inv.earlyPayDiscountPercent ?? 0) > 0,
      });
      excessCents += booked.excessCents;

      if (booked.discountCents > 0) {
        const discount = fromCents(booked.discountCents);
        await tx.invoiceLine.create({
          data: {
            invoiceId: inv.id,
            lineType: "FIXED_DISCOUNT",
            name: earlyPayDiscountLabel(
              Number(inv.earlyPayDiscountPercent ?? 0),
              inv.earlyPayDiscountDays ?? 0,
            ),
            qty: 1,
            rate: discount,
            sort: 9999,
            subtotal: -discount,
            taxTotal: 0,
            total: -discount,
          },
        });
      }

      if (booked.paymentCents > 0) {
        await tx.payment.create({
          data: {
            amount: new Prisma.Decimal(fromCents(booked.paymentCents)),
            surchargeAmount: new Prisma.Decimal(fromCents(surchargeCents)),
            method: "stripe",
            transactionId: paymentIntentId,
            invoiceId: inv.id,
            organizationId: orgId,
            multiInvoicePaymentId: id,
            notes: `Paid with ${record.allocations.length} invoices in one client-portal payment`,
          },
        });
      }

      if (booked.paidInFull && booked.paymentCents > 0) {
        await tx.partialPayment.updateMany({
          where: { invoiceId: inv.id, isPaid: false },
          data: {
            isPaid: true,
            paidAt: now,
            paymentMethod: "stripe",
            transactionId: paymentIntentId,
          },
        });
      }

      const discountData =
        booked.discountCents > 0
          ? {
              discountTotal: { increment: fromCents(booked.discountCents) },
              total: { decrement: fromCents(booked.discountCents) },
              earlyPayDiscountRedeemedAt: now,
              earlyPayDiscountAmount: fromCents(booked.discountCents),
            }
          : {};
      const statusData =
        booked.paymentCents > 0 || booked.discountCents > 0
          ? { status: booked.paidInFull ? InvoiceStatus.PAID : InvoiceStatus.PARTIALLY_PAID }
          : {};
      await tx.invoice.update({
        where: { id: inv.id, organizationId: orgId },
        data: { bankPaymentProcessingAt: null, ...statusData, ...discountData },
      });

      // A deposit invoice paid in full becomes client credit, as on the
      // single-invoice path. Only when this payment is what completed it.
      if (
        inv.type === InvoiceType.DEPOSIT &&
        booked.paidInFull &&
        booked.paymentCents > 0 &&
        inv.status !== InvoiceStatus.PAID
      ) {
        await tx.client.update({
          where: { id: record.clientId },
          data: {
            creditBalance: {
              increment: Number(inv.total) - fromCents(booked.discountCents),
            },
          },
        });
      }

      settled.push({
        invoiceId: inv.id,
        number: inv.number,
        paymentCents: booked.paymentCents,
        paidInFull: booked.paidInFull,
      });
    }

    // Money that no invoice could take is the client's, not lost.
    if (excessCents > 0) {
      await tx.client.update({
        where: { id: record.clientId },
        data: { creditBalance: { increment: fromCents(excessCents) } },
      });
    }

    return {
      kind: "settled",
      clientId: record.clientId,
      paymentIntentId,
      chargedCents,
      excessCents,
      invoices: settled,
    } as const;
  });
}

/** Invoice ids covered by a multi-invoice payment in this org (for PaymentIntent events). */
export async function multiInvoicePaymentInvoices(
  db: Db,
  orgId: string,
  multiInvoicePaymentId: string,
): Promise<Array<{ id: string; number: string }>> {
  const record = await db.multiInvoicePayment.findFirst({
    where: { id: multiInvoicePaymentId, organizationId: orgId },
    select: { allocations: { select: { invoice: { select: { id: true, number: true } } } } },
  });
  return record?.allocations.map((a) => a.invoice) ?? [];
}
