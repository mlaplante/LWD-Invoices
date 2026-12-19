/**
 * Multi-invoice portal payment: pure money math.
 *
 * A client paying several invoices in one Stripe Checkout gets one charge,
 * which the webhook later splits back into one Payment row per invoice. All
 * of the arithmetic happens here, in integer cents, so the shares always add
 * up to exactly what Stripe charged and nothing depends on float rounding.
 *
 * Nothing in this file touches the database or Stripe; the checkout service
 * and the webhook settlement both build on it.
 */
import { resolveEarlyPayOffer } from "./early-payment-discount";

/** Most invoices one checkout may pay. Keeps line items and the webhook's work bounded. */
export const MAX_MULTI_INVOICES = 25;

/** Statuses a client can pay online (mirrors the single-invoice pay paths). */
export const MULTI_PAYABLE_STATUSES = ["SENT", "PARTIALLY_PAID", "OVERDUE"] as const;

/** Invoice types that are bills a client pays. Estimates and credit notes are not. */
export const MULTI_PAYABLE_TYPES = ["SIMPLE", "DETAILED", "DEPOSIT"] as const;

export function toCents(amount: number): number {
  return Math.round(amount * 100);
}

export function fromCents(cents: number): number {
  return cents / 100;
}

/**
 * What the client still owes on an invoice, in cents: the total less Stripe and
 * manual payments, client credit applied at creation, credit notes applied
 * to it, and retainer drawdowns.
 *
 * A payment row with method "credit" is the bookkeeping twin of
 * `creditApplied` (written when credit covers the whole invoice), so it is not
 * subtracted a second time.
 */
export function outstandingCents(inv: {
  total: number;
  payments: Array<{ amount: number; method: string }>;
  creditApplied: number;
  creditNotesApplied: number;
  retainerApplied: number;
}): number {
  // Sum first, round once: older rows store up to 10 decimals (e.g. three
  // thirds of an invoice), and rounding each one would leave a stray cent owed.
  const paid = inv.payments
    .filter((p) => p.method !== "credit")
    .reduce((sum, p) => sum + p.amount, 0);
  const owed = toCents(
    inv.total - paid - inv.creditApplied - inv.creditNotesApplied - inv.retainerApplied,
  );
  return Math.max(0, owed);
}

export type MultiInvoiceErrorCode =
  | "NOT_FOUND"
  | "DUPLICATE"
  | "TOO_MANY"
  | "NOT_PAYABLE"
  | "NOTHING_DUE"
  | "MIXED_CURRENCY"
  | "PAYMENT_IN_PROGRESS"
  | "PAYMENT_JUST_MADE"
  | "GATEWAY_UNAVAILABLE"
  | "METHOD_UNAVAILABLE";

/** A refusal the portal can show the client as is. Messages never name another client's data. */
export class MultiInvoicePaymentError extends Error {
  constructor(
    public readonly code: MultiInvoiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MultiInvoicePaymentError";
  }
}

export type ShareInput = {
  id: string;
  number: string;
  status: string;
  type: string;
  currencyCode: string;
  total: number;
  payments: Array<{ amount: number; method: string }>;
  creditApplied: number;
  creditNotesApplied: number;
  retainerApplied: number;
  bankPaymentProcessingAt: Date | null;
  hasUnpaidInstallments: boolean;
  invoiceDate: Date;
  earlyPayDiscountPercent: number | null;
  earlyPayDiscountDays: number | null;
  earlyPayDiscountRedeemedAt: Date | null;
};

export type PlannedShare = {
  invoiceId: string;
  number: string;
  /** Balance before any early-pay discount. */
  balanceCents: number;
  /** What this invoice's share charges, before surcharge. */
  amountCents: number;
  earlyPayDiscountCents: number;
};

/**
 * Work out what each selected invoice contributes to one checkout. Every
 * amount comes from the invoice rows; the request only names invoices.
 *
 * Each invoice pays its whole outstanding balance (an invoice with an
 * installment plan pays its remaining balance, which settles every
 * installment). An early-pay discount still inside its window is applied
 * exactly as the single-invoice checkout applies it.
 */
export function planShares(
  invoices: ShareInput[],
  now: Date,
): { shares: PlannedShare[]; currencyCode: string } {
  if (invoices.length === 0) {
    throw new MultiInvoicePaymentError("NOTHING_DUE", "Select at least one invoice to pay.");
  }
  if (invoices.length > MAX_MULTI_INVOICES) {
    throw new MultiInvoicePaymentError(
      "TOO_MANY",
      `You can pay up to ${MAX_MULTI_INVOICES} invoices at once.`,
    );
  }

  const currencies = new Set(invoices.map((i) => i.currencyCode.toUpperCase()));
  if (currencies.size > 1) {
    throw new MultiInvoicePaymentError(
      "MIXED_CURRENCY",
      "Select invoices in one currency at a time.",
    );
  }

  const shares = invoices.map((inv): PlannedShare => {
    if (
      !(MULTI_PAYABLE_STATUSES as readonly string[]).includes(inv.status) ||
      !(MULTI_PAYABLE_TYPES as readonly string[]).includes(inv.type)
    ) {
      throw new MultiInvoicePaymentError(
        "NOT_PAYABLE",
        `Invoice #${inv.number} can't be paid online.`,
      );
    }
    if (inv.bankPaymentProcessingAt) {
      throw new MultiInvoicePaymentError(
        "PAYMENT_IN_PROGRESS",
        `A bank payment for invoice #${inv.number} is still clearing.`,
      );
    }
    const balanceCents = outstandingCents(inv);
    if (balanceCents <= 0) {
      throw new MultiInvoicePaymentError(
        "NOTHING_DUE",
        `Invoice #${inv.number} has nothing left to pay.`,
      );
    }

    const offer = resolveEarlyPayOffer({
      percent: inv.earlyPayDiscountPercent,
      days: inv.earlyPayDiscountDays,
      invoiceDate: inv.invoiceDate,
      status: inv.status,
      total: fromCents(balanceCents),
      paidSoFar: 0,
      hasInstallments: inv.hasUnpaidInstallments,
      redeemedAt: inv.earlyPayDiscountRedeemedAt,
      now,
    });
    const earlyPayDiscountCents = offer ? toCents(offer.discountAmount) : 0;

    return {
      invoiceId: inv.id,
      number: inv.number,
      balanceCents,
      amountCents: balanceCents - earlyPayDiscountCents,
      earlyPayDiscountCents,
    };
  });

  return { shares, currencyCode: [...currencies][0] };
}

/**
 * Split one surcharge across the shares so the per-invoice surcharges add up
 * to exactly the surcharge on the total (largest-remainder rounding). The
 * total surcharge is rounded once, on the sum, which is what one Stripe line
 * would have charged.
 */
export function splitSurcharge(amountsCents: number[], surchargePercent: number): number[] {
  const base = amountsCents.reduce((s, a) => s + a, 0);
  if (!(surchargePercent > 0) || base <= 0) return amountsCents.map(() => 0);
  const totalSurcharge = Math.round((base * surchargePercent) / 100);
  const exact = amountsCents.map((a) => (totalSurcharge * a) / base);
  const floors = exact.map(Math.floor);
  let left = totalSurcharge - floors.reduce((s, f) => s + f, 0);
  const order = exact
    .map((e, i) => ({ i, frac: e - Math.floor(e) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i] += 1;
    left -= 1;
  }
  return floors;
}

export type BookedShare = {
  /** Early-pay discount actually booked on the invoice. */
  discountCents: number;
  /** Amount recorded as the Payment row (0 = nothing recorded). */
  paymentCents: number;
  /** Part of the share the invoice could no longer take, which goes to client credit. */
  excessCents: number;
  /** Whether the invoice is fully paid after this share. */
  paidInFull: boolean;
};

/**
 * Decide how one share lands on its invoice at settlement time, against the
 * invoice as it is now (it may have changed while the checkout was open).
 *
 * - The discount is booked only if the invoice still offers it and hasn't
 *   redeemed one, capped at what is still owed.
 * - The payment never exceeds what is still owed; whatever the invoice can't
 *   take (another payment landed first, its total was lowered) is excess that
 *   becomes client credit rather than vanishing.
 * - When nothing is booked on the invoice, its surcharge is excess too: the
 *   client paid a fee for a payment that didn't apply.
 */
export function bookShare(opts: {
  shareCents: number;
  surchargeCents: number;
  plannedDiscountCents: number;
  outstandingCentsNow: number;
  discountStillAvailable: boolean;
}): BookedShare {
  let owed = Math.max(0, opts.outstandingCentsNow);
  const discountCents =
    opts.plannedDiscountCents > 0 && opts.discountStillAvailable
      ? Math.min(opts.plannedDiscountCents, owed)
      : 0;
  owed -= discountCents;
  const paymentCents = Math.min(opts.shareCents, owed);
  let excessCents = opts.shareCents - paymentCents;
  if (paymentCents === 0) excessCents += opts.surchargeCents;
  return {
    discountCents,
    paymentCents,
    excessCents,
    paidInFull: owed - paymentCents <= 0,
  };
}
