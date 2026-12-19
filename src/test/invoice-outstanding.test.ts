import { describe, it, expect } from "vitest";
import {
  cappedInstallmentAmount,
  invoiceCovered,
  invoiceOutstanding,
  invoiceOutstandingCents,
  readBaseAmountCents,
  splitCapturedAmount,
} from "@/server/services/invoice-outstanding";
import { outstandingCents } from "@/server/services/multi-invoice-payment-math";

const d = (n: number) => ({ toNumber: () => n });

describe("invoiceOutstanding", () => {
  it("is total less payments when nothing else is applied", () => {
    expect(invoiceOutstanding({ total: d(500), payments: [{ amount: d(120), method: "stripe" }] })).toBe(380);
  });

  it("subtracts client credit, credit notes and retainer drawdowns", () => {
    expect(
      invoiceOutstanding({
        total: d(1000),
        payments: [{ amount: d(100), method: "manual" }],
        creditApplied: d(150),
        retainerApplied: d(200),
        creditNotesReceived: [{ amount: d(50) }, { amount: d(25.5) }],
      }),
    ).toBe(474.5);
  });

  it("does not count the 'credit' payment twin of creditApplied twice", () => {
    // invoices.create writes both when credit covers the whole invoice.
    expect(
      invoiceOutstanding({
        total: d(80),
        payments: [{ amount: d(80), method: "credit" }],
        creditApplied: d(80),
      }),
    ).toBe(0);
  });

  it("never goes below zero", () => {
    expect(
      invoiceOutstanding({ total: d(100), payments: [{ amount: d(90), method: "stripe" }], retainerApplied: d(50) }),
    ).toBe(0);
  });

  it("works in whole cents, so float noise never leaves a stray cent", () => {
    expect(
      invoiceOutstandingCents({
        total: 0.3,
        payments: [{ amount: 0.1, method: "stripe" }, { amount: 0.2, method: "stripe" }],
      }),
    ).toBe(0);
  });

  it("agrees with the multi-invoice checkout's outstandingCents", () => {
    const inv = {
      total: 1234.56,
      payments: [{ amount: 100.01, method: "stripe" }, { amount: 40, method: "credit" }],
      creditApplied: 40,
      retainerApplied: 12.34,
      creditNotes: [7.5, 2.5],
    };
    expect(
      invoiceOutstandingCents({
        total: inv.total,
        payments: inv.payments,
        creditApplied: inv.creditApplied,
        retainerApplied: inv.retainerApplied,
        creditNotesReceived: inv.creditNotes.map((amount) => ({ amount })),
      }),
    ).toBe(
      outstandingCents({
        total: inv.total,
        payments: inv.payments,
        creditApplied: inv.creditApplied,
        retainerApplied: inv.retainerApplied,
        creditNotesApplied: 10,
      }),
    );
  });

  it("treats missing optional fields as zero", () => {
    expect(invoiceOutstanding({ total: d(42), payments: [], creditApplied: null, creditNotesReceived: null })).toBe(42);
  });
});

describe("invoiceCovered", () => {
  it("is everything already covering the invoice", () => {
    expect(
      invoiceCovered({
        total: d(1000),
        payments: [{ amount: d(100), method: "stripe" }],
        creditApplied: d(150),
        creditNotesReceived: [{ amount: d(50) }],
      }),
    ).toBe(300);
  });
});

describe("cappedInstallmentAmount", () => {
  it("leaves an installment below the balance alone", () => {
    expect(cappedInstallmentAmount(250, 600)).toBe(250);
  });

  it("caps an installment at what is still owed", () => {
    expect(cappedInstallmentAmount(500, 200)).toBe(200);
  });

  it("is zero when nothing is owed", () => {
    expect(cappedInstallmentAmount(500, 0)).toBe(0);
  });

  it("rounds to cents", () => {
    expect(cappedInstallmentAmount(333.333333, 1000)).toBe(333.33);
  });
});

describe("rounding", () => {
  it("rounds the sum once, so three thirds of an invoice leave nothing owed", () => {
    const third = 33.3333333333;
    expect(
      invoiceOutstandingCents({
        total: 100,
        payments: [third, third, third].map((amount) => ({ amount, method: "stripe" })),
      }),
    ).toBe(0);
  });
});

describe("splitCapturedAmount", () => {
  it("uses the priced base to separate surcharge from payment", () => {
    expect(splitCapturedAmount({ capturedCents: 10300, owedCents: 10000, pricedBaseCents: 10000 })).toEqual({
      paymentCents: 10000, surchargeCents: 300, overpaymentCents: 0, shortCents: 0,
    });
  });

  it("reports an overpayment when the base exceeds what is owed now", () => {
    expect(splitCapturedAmount({ capturedCents: 10300, owedCents: 7000, pricedBaseCents: 10000 })).toMatchObject({
      paymentCents: 10000, surchargeCents: 300, overpaymentCents: 3000,
    });
  });

  it("caps at what is owed when no base was recorded", () => {
    expect(splitCapturedAmount({ capturedCents: 10300, owedCents: 7000, pricedBaseCents: null })).toEqual({
      paymentCents: 7000, surchargeCents: 3300, overpaymentCents: 0, shortCents: 0,
    });
  });

  it("books everything as payment when nothing was owed and no base was recorded", () => {
    expect(splitCapturedAmount({ capturedCents: 5000, owedCents: 0, pricedBaseCents: null })).toMatchObject({
      paymentCents: 5000, surchargeCents: 0, overpaymentCents: 5000,
    });
  });

  it("never books more than was captured", () => {
    expect(splitCapturedAmount({ capturedCents: 4000, owedCents: 7000, pricedBaseCents: 7000 })).toEqual({
      paymentCents: 4000, surchargeCents: 0, overpaymentCents: 0, shortCents: 3000,
    });
  });
});

describe("readBaseAmountCents", () => {
  it("reads a positive integer and rejects anything else", () => {
    expect(readBaseAmountCents({ baseAmountCents: "12345" })).toBe(12345);
    for (const bad of ["", "-5", "12.5", "1e3", "abc", "0"]) {
      expect(readBaseAmountCents({ baseAmountCents: bad })).toBeNull();
    }
    expect(readBaseAmountCents(undefined)).toBeNull();
  });
});
