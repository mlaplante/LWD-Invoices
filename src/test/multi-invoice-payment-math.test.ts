import { describe, it, expect } from "vitest";
import {
  MAX_MULTI_INVOICES,
  MultiInvoicePaymentError,
  bookShare,
  outstandingCents,
  planShares,
  splitSurcharge,
  type ShareInput,
} from "@/server/services/multi-invoice-payment-math";

const NOW = new Date("2026-12-19T12:00:00Z");

function inv(overrides: Partial<ShareInput> = {}): ShareInput {
  return {
    id: "inv-1",
    number: "1001",
    status: "SENT",
    type: "SIMPLE",
    currencyCode: "USD",
    total: 100,
    payments: [],
    creditApplied: 0,
    creditNotesApplied: 0,
    retainerApplied: 0,
    bankPaymentProcessingAt: null,
    hasUnpaidInstallments: false,
    invoiceDate: new Date("2026-12-01T00:00:00Z"),
    earlyPayDiscountPercent: null,
    earlyPayDiscountDays: null,
    earlyPayDiscountRedeemedAt: null,
    ...overrides,
  };
}

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof MultiInvoicePaymentError ? err.code : "OTHER";
  }
  return undefined;
}

describe("outstandingCents", () => {
  it("subtracts payments, client credit, credit notes and retainer drawdowns", () => {
    expect(
      outstandingCents({
        total: 1000,
        payments: [{ amount: 100.1, method: "stripe" }, { amount: 50, method: "bank_transfer" }],
        creditApplied: 25,
        creditNotesApplied: 10.5,
        retainerApplied: 200,
      }),
    ).toBe(61440);
  });

  it("does not count a 'credit' payment row twice with creditApplied", () => {
    expect(
      outstandingCents({
        total: 100,
        payments: [{ amount: 100, method: "credit" }],
        creditApplied: 100,
        creditNotesApplied: 0,
        retainerApplied: 0,
      }),
    ).toBe(0);
  });

  it("never goes negative on an overpaid invoice", () => {
    expect(
      outstandingCents({
        total: 100,
        payments: [{ amount: 150, method: "stripe" }],
        creditApplied: 0,
        creditNotesApplied: 0,
        retainerApplied: 0,
      }),
    ).toBe(0);
  });
});

describe("planShares", () => {
  it("prices each invoice at its outstanding balance", () => {
    const { shares, currencyCode } = planShares(
      [
        inv({ id: "a", number: "A", total: 100, payments: [{ amount: 40, method: "stripe" }], status: "PARTIALLY_PAID" }),
        inv({ id: "b", number: "B", total: 250.5, status: "OVERDUE" }),
      ],
      NOW,
    );
    expect(currencyCode).toBe("USD");
    expect(shares).toEqual([
      { invoiceId: "a", number: "A", balanceCents: 6000, amountCents: 6000, earlyPayDiscountCents: 0 },
      { invoiceId: "b", number: "B", balanceCents: 25050, amountCents: 25050, earlyPayDiscountCents: 0 },
    ]);
  });

  it("applies a live early-pay discount to the balance", () => {
    const { shares } = planShares(
      [inv({ total: 200, earlyPayDiscountPercent: 2, earlyPayDiscountDays: 30 })],
      NOW,
    );
    expect(shares[0]).toMatchObject({ balanceCents: 20000, earlyPayDiscountCents: 400, amountCents: 19600 });
  });

  it("skips the early-pay discount when it has expired or an installment plan exists", () => {
    const expired = planShares(
      [inv({ earlyPayDiscountPercent: 2, earlyPayDiscountDays: 5 })],
      NOW,
    );
    expect(expired.shares[0].earlyPayDiscountCents).toBe(0);
    const installments = planShares(
      [inv({ earlyPayDiscountPercent: 2, earlyPayDiscountDays: 30, hasUnpaidInstallments: true })],
      NOW,
    );
    expect(installments.shares[0].earlyPayDiscountCents).toBe(0);
  });

  it("refuses mixed currencies", () => {
    expect(code(() => planShares([inv({ id: "a" }), inv({ id: "b", currencyCode: "EUR" })], NOW))).toBe(
      "MIXED_CURRENCY",
    );
  });

  it("refuses drafts, paid invoices, estimates and credit notes", () => {
    expect(code(() => planShares([inv({ status: "DRAFT" })], NOW))).toBe("NOT_PAYABLE");
    expect(code(() => planShares([inv({ status: "PAID" })], NOW))).toBe("NOT_PAYABLE");
    expect(code(() => planShares([inv({ type: "ESTIMATE" })], NOW))).toBe("NOT_PAYABLE");
    expect(code(() => planShares([inv({ type: "CREDIT_NOTE" })], NOW))).toBe("NOT_PAYABLE");
  });

  it("accepts deposit invoices", () => {
    expect(planShares([inv({ type: "DEPOSIT" })], NOW).shares).toHaveLength(1);
  });

  it("refuses an invoice with nothing due or a bank payment clearing", () => {
    expect(code(() => planShares([inv({ retainerApplied: 100 })], NOW))).toBe("NOTHING_DUE");
    expect(code(() => planShares([inv({ bankPaymentProcessingAt: NOW })], NOW))).toBe("PAYMENT_IN_PROGRESS");
  });

  it("refuses an empty or oversized selection", () => {
    expect(code(() => planShares([], NOW))).toBe("NOTHING_DUE");
    const many = Array.from({ length: MAX_MULTI_INVOICES + 1 }, (_, i) => inv({ id: `i${i}` }));
    expect(code(() => planShares(many, NOW))).toBe("TOO_MANY");
  });
});

describe("splitSurcharge", () => {
  it("adds up exactly to the surcharge on the total", () => {
    const amounts = [3333, 3333, 3334, 1];
    const split = splitSurcharge(amounts, 2.9);
    expect(split.reduce((s, c) => s + c, 0)).toBe(Math.round((10001 * 2.9) / 100));
    expect(split.every((c) => c >= 0)).toBe(true);
  });

  it("is all zeros with no surcharge", () => {
    expect(splitSurcharge([100, 200], 0)).toEqual([0, 0]);
  });

  it("splits in proportion to each share", () => {
    expect(splitSurcharge([10000, 30000], 3)).toEqual([300, 900]);
  });
});

describe("bookShare", () => {
  it("books the whole share when the invoice still owes it", () => {
    expect(
      bookShare({ shareCents: 5000, surchargeCents: 150, plannedDiscountCents: 0, outstandingCentsNow: 5000, discountStillAvailable: false }),
    ).toEqual({ discountCents: 0, paymentCents: 5000, excessCents: 0, paidInFull: true });
  });

  it("books the discount, then the discounted share", () => {
    expect(
      bookShare({ shareCents: 9800, surchargeCents: 0, plannedDiscountCents: 200, outstandingCentsNow: 10000, discountStillAvailable: true }),
    ).toEqual({ discountCents: 200, paymentCents: 9800, excessCents: 0, paidInFull: true });
  });

  it("leaves the invoice part-paid when the discount is no longer available", () => {
    expect(
      bookShare({ shareCents: 9800, surchargeCents: 0, plannedDiscountCents: 200, outstandingCentsNow: 10000, discountStillAvailable: false }),
    ).toEqual({ discountCents: 0, paymentCents: 9800, excessCents: 0, paidInFull: false });
  });

  it("turns what the invoice can't take into excess", () => {
    expect(
      bookShare({ shareCents: 5000, surchargeCents: 100, plannedDiscountCents: 0, outstandingCentsNow: 2000, discountStillAvailable: false }),
    ).toEqual({ discountCents: 0, paymentCents: 2000, excessCents: 3000, paidInFull: true });
  });

  it("makes the share and its surcharge excess when the invoice was already paid", () => {
    expect(
      bookShare({ shareCents: 5000, surchargeCents: 100, plannedDiscountCents: 0, outstandingCentsNow: 0, discountStillAvailable: false }),
    ).toEqual({ discountCents: 0, paymentCents: 0, excessCents: 5100, paidInFull: true });
  });
});
