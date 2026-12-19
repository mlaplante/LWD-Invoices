/**
 * What a client still owes on one invoice.
 *
 * An invoice's balance is not just `total - payments`. Four other things
 * already cover part of it without a matching Payment row:
 *
 * - `creditApplied`: client credit applied when the invoice was created
 *   (invoices.create with applyCreditBalance).
 * - credit notes applied to it (CreditNoteApplication rows).
 * - `retainerApplied`: retainer drawdowns (retainers.applyToInvoice).
 *
 * The pay paths used to charge `total - payments` (or the bare total), so an
 * invoice with any of these applied was charged more than the client owed.
 * Every amount a client can be charged for one invoice, and every webhook that
 * books such a charge, goes through `invoiceOutstanding`.
 *
 * A payment row with method "credit" is the bookkeeping twin of
 * `creditApplied`, written when credit covers the whole invoice, so it is not
 * subtracted a second time.
 *
 * Arithmetic is in integer cents so a balance never drifts by a float cent.
 */

import { outstandingCents } from "./multi-invoice-payment-math";

type Amount = number | { toNumber(): number };

function num(v: Amount | null | undefined): number {
  if (v == null) return 0;
  return typeof v === "number" ? v : v.toNumber();
}

function cents(v: Amount | null | undefined): number {
  return Math.round(num(v) * 100);
}

export type OutstandingInput = {
  total: Amount;
  payments: Array<{ amount: Amount; method?: string | null }>;
  creditApplied?: Amount | null;
  retainerApplied?: Amount | null;
  /** CreditNoteApplication rows targeting this invoice (only `amount` is read). */
  creditNotesReceived?: Array<{ amount: Amount }> | null;
};

/**
 * Outstanding balance in cents, never below zero. Takes invoice rows as Prisma
 * returns them (Decimal columns, CreditNoteApplication rows) and delegates to
 * the multi-invoice checkout's `outstandingCents`, so the one-invoice and
 * several-invoice checkouts can never disagree about what is owed.
 */
export function invoiceOutstandingCents(inv: OutstandingInput): number {
  return outstandingCents({
    total: num(inv.total),
    payments: inv.payments.map((p) => ({ amount: num(p.amount), method: p.method ?? "" })),
    creditApplied: num(inv.creditApplied),
    creditNotesApplied: (inv.creditNotesReceived ?? []).reduce((sum, a) => sum + num(a.amount), 0),
    retainerApplied: num(inv.retainerApplied),
  });
}

/** Outstanding balance in currency units (two decimals), never below zero. */
export function invoiceOutstanding(inv: OutstandingInput): number {
  return invoiceOutstandingCents(inv) / 100;
}

/**
 * Everything already covering the invoice: the total less what is still owed.
 * Fed to the early-pay redemption math as "already paid" so the payment row a
 * discounted checkout books is the discounted balance, not the discounted total.
 */
export function invoiceCovered(inv: OutstandingInput): number {
  return Math.max(0, cents(inv.total) - invoiceOutstandingCents(inv)) / 100;
}

/**
 * Charge for one installment: its scheduled amount, capped at what is still
 * owed so credit or a retainer applied after the schedule was set never makes
 * the installments add up to more than the balance.
 */
export function cappedInstallmentAmount(scheduled: number, outstanding: number): number {
  return Math.max(0, Math.min(Math.round(scheduled * 100), Math.round(outstanding * 100)) / 100);
}

/**
 * Prisma `include` fragment that loads what `invoiceOutstanding` reads beyond
 * the invoice's own scalar columns. Server-side only: never spread it into a
 * query whose result is returned to the portal as is.
 */
export const outstandingInclude = {
  payments: { select: { amount: true, method: true } },
  creditNotesReceived: { select: { amount: true } },
} as const;

/** Metadata key, on Checkout Sessions and PaymentIntents, for the priced base amount in cents (before surcharge). */
export const BASE_AMOUNT_METADATA_KEY = "baseAmountCents";

/** Read the priced base amount (cents) back from Stripe metadata, or null if absent or malformed. */
export function readBaseAmountCents(metadata: Record<string, string> | null | undefined): number | null {
  const raw = metadata?.[BASE_AMOUNT_METADATA_KEY];
  if (!raw || !/^\d{1,12}$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 ? n : null;
}

export type CapturedSplit = {
  /** Booked as the Payment row: what the client paid toward the invoice. */
  paymentCents: number;
  /** Card or bank-debit fee on top. */
  surchargeCents: number;
  /** Part of the payment above what the invoice still owed (still booked as payment, and flagged). */
  overpaymentCents: number;
  /** How far the payment falls short of what was owed. */
  shortCents: number;
};

/**
 * Split what Stripe captured into payment and surcharge, against what the
 * invoice owes now.
 *
 * When the charge carries the base amount it was priced on (every charge made
 * after this change), the surcharge is exactly captured − base, and anything
 * the base exceeds the balance by is an overpayment: the invoice changed while
 * the client was checking out. It is still booked as payment, so it shows on
 * the invoice and can be refunded, and the webhook tells an admin.
 *
 * Without it (a session opened before the base was recorded), the payment is
 * capped at what is owed and the rest is called surcharge, as before; when
 * nothing is owed, the whole capture is booked as payment.
 */
export function splitCapturedAmount(opts: {
  capturedCents: number;
  owedCents: number;
  pricedBaseCents: number | null;
}): CapturedSplit {
  const captured = Math.max(0, opts.capturedCents);
  const owed = Math.max(0, opts.owedCents);
  let paymentCents: number;
  if (opts.pricedBaseCents != null) {
    paymentCents = Math.min(captured, opts.pricedBaseCents);
  } else {
    paymentCents = owed > 0 ? Math.min(owed, captured) : captured;
  }
  return {
    paymentCents,
    surchargeCents: captured - paymentCents,
    overpaymentCents: Math.max(0, paymentCents - owed),
    shortCents: Math.max(0, owed - paymentCents),
  };
}
