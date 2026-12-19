/**
 * The single-invoice Stripe webhook books a checkout or off-session charge
 * against what the client still owes — total less payments, client credit,
 * credit notes and retainer drawdowns — so a correctly priced (smaller) charge
 * settles the invoice instead of reading as an underpayment.
 */
import { vi, describe, it, expect, beforeEach } from "vitest";

vi.mock("@/server/db", () => ({
  db: {
    gatewaySetting: { findUnique: vi.fn() },
    invoice: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    payment: { findFirst: vi.fn() },
    client: { update: vi.fn() },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    webhookDelivery: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({}),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    $transaction: vi.fn(),
  },
}));

vi.mock("@/server/services/encryption", () => ({
  decryptJson: vi.fn(() => ({ webhookSecret: "whsec_test", secretKey: "sk_test" })),
}));

vi.mock("@/server/services/notifications", () => ({
  notifyOrgAdmins: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/server/services/payment-receipt-email", () => ({
  sendPaymentReceiptEmail: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/server/services/save-stripe-card", () => ({
  saveStripeCard: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/server/services/stripe", () => ({
  constructStripeEvent: vi.fn(),
  getStripeClient: vi.fn(() => ({})),
}));

import { POST } from "@/app/api/webhooks/stripe/route";
import { db } from "@/server/db";
import { constructStripeEvent } from "@/server/services/stripe";
import { notifyOrgAdmins } from "@/server/services/notifications";

const GATEWAY = { isEnabled: true, configJson: "enc" };
const d = (n: number) => ({ toNumber: () => n });

const mockTx = {
  payment: { create: vi.fn() },
  invoice: { update: vi.fn() },
  invoiceLine: { create: vi.fn() },
  partialPayment: { findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
};

function makeReq() {
  return new Request("http://localhost/api/webhooks/stripe", {
    method: "POST",
    body: JSON.stringify({ data: { object: { metadata: { orgId: "org1", invoiceId: "inv1" } } } }),
    headers: { "content-type": "application/json", "stripe-signature": "sig" },
  });
}

let eventSeq = 0;
function checkoutEvent(amountCents: number, metadata: Record<string, string> = {}) {
  return {
    id: `evt_out_${++eventSeq}`,
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test",
        payment_status: "paid",
        amount_total: amountCents,
        payment_intent: "pi_test",
        metadata: { orgId: "org1", invoiceId: "inv1", ...metadata },
      },
    },
  } as any;
}

function intentEvent(amountCents: number, metadata: Record<string, string> = {}) {
  return {
    id: `evt_out_${++eventSeq}`,
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: "pi_backstop",
        amount: amountCents,
        amount_received: amountCents,
        metadata: { orgId: "org1", invoiceId: "inv1", source: "charge_saved", ...metadata },
      },
    },
  } as any;
}

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: "inv1",
    number: "2026-0001",
    type: "DETAILED",
    clientId: "client1",
    status: "SENT",
    total: d(100),
    creditApplied: d(0),
    retainerApplied: d(0),
    creditNotesReceived: [],
    partialPayments: [],
    payments: [],
    earlyPayDiscountPercent: null,
    earlyPayDiscountDays: null,
    earlyPayDiscountRedeemedAt: null,
    ...overrides,
  };
}

function paymentData() {
  return mockTx.payment.create.mock.calls[0][0].data;
}
function invoiceUpdateData() {
  return mockTx.invoice.update.mock.calls[0][0].data;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockTx.payment.create.mockResolvedValue({});
  mockTx.invoice.update.mockResolvedValue({});
  mockTx.partialPayment.updateMany.mockResolvedValue({ count: 0 });
  vi.mocked(db.gatewaySetting.findUnique).mockResolvedValue(GATEWAY as any);
  vi.mocked(db.payment.findFirst).mockResolvedValue(null as any);
  vi.mocked(db.$transaction).mockImplementation((fn: any) => fn(mockTx));
});

describe("checkout.session.completed books against the outstanding balance", () => {
  it("settles an invoice with client credit applied when the client pays the remainder", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(invoice({ creditApplied: d(30) }) as any);
    vi.mocked(constructStripeEvent).mockReturnValue(checkoutEvent(7000));

    const res = await POST(makeReq() as any);
    expect(res.status).toBe(200);
    expect(paymentData()).toMatchObject({ amount: 70, surchargeAmount: 0 });
    expect(invoiceUpdateData()).toMatchObject({ status: "PAID" });
  });

  it("splits the surcharge from the payment on a retainer-reduced balance", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(invoice({ retainerApplied: d(40) }) as any);
    // 60 owed + 3% surcharge = 61.80
    vi.mocked(constructStripeEvent).mockReturnValue(checkoutEvent(6180));

    await POST(makeReq() as any);
    expect(paymentData().amount).toBe(60);
    expect(paymentData().surchargeAmount).toBeCloseTo(1.8, 2);
    expect(invoiceUpdateData()).toMatchObject({ status: "PAID" });
  });

  it("settles an invoice with a credit note applied", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(
      invoice({ creditNotesReceived: [{ amount: d(25) }], payments: [{ amount: d(15), method: "stripe" }] }) as any,
    );
    vi.mocked(constructStripeEvent).mockReturnValue(checkoutEvent(6000));

    await POST(makeReq() as any);
    expect(paymentData().amount).toBe(60);
    expect(invoiceUpdateData()).toMatchObject({ status: "PAID" });
  });

  it("still books a short charge as a partial payment", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(invoice({ creditApplied: d(30) }) as any);
    vi.mocked(constructStripeEvent).mockReturnValue(checkoutEvent(5000));

    await POST(makeReq() as any);
    expect(paymentData().amount).toBe(50);
    expect(invoiceUpdateData()).toMatchObject({ status: "PARTIALLY_PAID" });
  });

  it("books an early-pay discount on the outstanding balance, not the total", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(
      invoice({
        creditNotesReceived: [{ amount: d(20) }],
        earlyPayDiscountPercent: d(10),
        earlyPayDiscountDays: 10,
      }) as any,
    );
    // 80 owed, 10% off = 8 discount, 72 charged.
    vi.mocked(constructStripeEvent).mockReturnValue(
      checkoutEvent(7200, { earlyPayDiscountAmount: "8.00" }),
    );

    await POST(makeReq() as any);
    expect(paymentData()).toMatchObject({ amount: 72, surchargeAmount: 0 });
    expect(invoiceUpdateData()).toMatchObject({
      status: "PAID",
      total: { decrement: 8 },
      earlyPayDiscountAmount: 8,
    });
    expect(mockTx.invoiceLine.create).toHaveBeenCalled();
  });

  it("caps an installment at the balance and marks the invoice paid when it clears it", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(
      invoice({
        retainerApplied: d(30),
        payments: [{ amount: d(50), method: "stripe" }],
        partialPayments: [
          { id: "pp1", isPaid: true, isPercentage: false, amount: d(50) },
          { id: "pp2", isPaid: false, isPercentage: false, amount: d(50) },
          { id: "pp3", isPaid: false, isPercentage: false, amount: d(0.01) },
        ],
      }) as any,
    );
    mockTx.partialPayment.findMany.mockResolvedValue([
      { id: "pp1", isPaid: true },
      { id: "pp2", isPaid: true },
      { id: "pp3", isPaid: false },
    ]);
    // 20 owed, so the 50 installment was charged 20.
    vi.mocked(constructStripeEvent).mockReturnValue(checkoutEvent(2000, { partialPaymentId: "pp2" }));

    await POST(makeReq() as any);
    expect(paymentData()).toMatchObject({ amount: 20, surchargeAmount: 0 });
    expect(invoiceUpdateData()).toMatchObject({ status: "PAID" });
  });

  it("books the scheduled installment when nothing is owed any more", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(
      invoice({
        retainerApplied: d(100),
        partialPayments: [{ id: "pp1", isPaid: false, isPercentage: false, amount: d(50) }],
      }) as any,
    );
    mockTx.partialPayment.findMany.mockResolvedValue([{ id: "pp1", isPaid: true }]);
    vi.mocked(constructStripeEvent).mockReturnValue(checkoutEvent(5000, { partialPaymentId: "pp1" }));

    await POST(makeReq() as any);
    // The money is recorded as a payment the org can refund, not as surcharge.
    expect(paymentData()).toMatchObject({ amount: 50, surchargeAmount: 0 });
  });
});

describe("payment_intent.succeeded backstop books against the outstanding balance", () => {
  it("settles a credit-reduced invoice", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(invoice({ retainerApplied: d(40) }) as any);
    vi.mocked(constructStripeEvent).mockReturnValue(intentEvent(6000));

    const res = await POST(makeReq() as any);
    expect(res.status).toBe(200);
    expect(paymentData()).toMatchObject({ amount: 60, surchargeAmount: 0 });
    expect(invoiceUpdateData()).toMatchObject({ status: "PAID" });
  });

  it("caps an installment at the balance", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(
      invoice({
        creditApplied: d(70),
        partialPayments: [
          { id: "pp1", isPaid: false, isPercentage: true, amount: d(50) },
          { id: "pp2", isPaid: false, isPercentage: true, amount: d(50) },
        ],
      }) as any,
    );
    mockTx.partialPayment.findMany.mockResolvedValue([
      { id: "pp1", isPaid: true },
      { id: "pp2", isPaid: false },
    ]);
    vi.mocked(constructStripeEvent).mockReturnValue(intentEvent(3000, { partialPaymentId: "pp1" }));

    await POST(makeReq() as any);
    expect(paymentData()).toMatchObject({ amount: 30, surchargeAmount: 0 });
    expect(invoiceUpdateData()).toMatchObject({ status: "PAID" });
  });
});

// Charges made after this change carry the base they were priced on, so the
// webhook can tell the card surcharge from an overpayment when the invoice's
// balance changed while the client was paying.
describe("overpayment when the balance changed mid-payment", () => {
  it("books the whole base as payment, flags the extra and keeps the surcharge exact", async () => {
    // Priced at 100 + 3% = 103; 30 of credit was applied while checkout was open.
    vi.mocked(db.invoice.findUnique).mockResolvedValue(invoice({ creditApplied: d(30) }) as any);
    vi.mocked(constructStripeEvent).mockReturnValue(checkoutEvent(10300, { baseAmountCents: "10000" }));

    await POST(makeReq() as any);
    expect(paymentData().amount).toBe(100);
    expect(paymentData().surchargeAmount).toBeCloseTo(3, 2);
    expect(paymentData().notes).toMatch(/overpayment of 30\.00/);
    expect(invoiceUpdateData()).toMatchObject({ status: "PAID" });
    expect(notifyOrgAdmins).toHaveBeenCalledWith(
      "org1",
      expect.objectContaining({ title: "Invoice #2026-0001 was overpaid" }),
    );
  });

  it("sends no overpayment notice when the base matches the balance", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(invoice({ creditApplied: d(30) }) as any);
    vi.mocked(constructStripeEvent).mockReturnValue(checkoutEvent(7210, { baseAmountCents: "7000" }));

    await POST(makeReq() as any);
    expect(paymentData().amount).toBe(70);
    expect(paymentData().surchargeAmount).toBeCloseTo(2.1, 2);
    expect(paymentData().notes).toBeUndefined();
    expect(notifyOrgAdmins).not.toHaveBeenCalledWith(
      "org1",
      expect.objectContaining({ title: expect.stringContaining("overpaid") }),
    );
  });

  it("flags an installment paid after credit already cleared the invoice", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(
      invoice({
        retainerApplied: d(100),
        partialPayments: [{ id: "pp1", isPaid: false, isPercentage: false, amount: d(50) }],
      }) as any,
    );
    mockTx.partialPayment.findMany.mockResolvedValue([{ id: "pp1", isPaid: true }]);
    vi.mocked(constructStripeEvent).mockReturnValue(
      checkoutEvent(5000, { partialPaymentId: "pp1", baseAmountCents: "5000" }),
    );

    await POST(makeReq() as any);
    expect(paymentData()).toMatchObject({ amount: 50, surchargeAmount: 0 });
    expect(paymentData().notes).toMatch(/overpayment of 50\.00/);
  });

  it("keeps the surcharge exact on a short charge", async () => {
    // Base 60 priced, but the total was raised to 150 while checkout was open.
    vi.mocked(db.invoice.findUnique).mockResolvedValue(invoice({ total: d(150), retainerApplied: d(40) }) as any);
    vi.mocked(constructStripeEvent).mockReturnValue(checkoutEvent(6180, { baseAmountCents: "6000" }));

    await POST(makeReq() as any);
    expect(paymentData().amount).toBe(60);
    expect(paymentData().surchargeAmount).toBeCloseTo(1.8, 2);
    expect(invoiceUpdateData()).toMatchObject({ status: "PARTIALLY_PAID" });
  });

  it("the backstop flags an overpayment too", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(invoice({ retainerApplied: d(40) }) as any);
    vi.mocked(constructStripeEvent).mockReturnValue(intentEvent(10000, { baseAmountCents: "10000" }));

    await POST(makeReq() as any);
    expect(paymentData().amount).toBe(100);
    expect(paymentData().notes).toMatch(/overpayment of 40\.00/);
    expect(notifyOrgAdmins).toHaveBeenCalledWith(
      "org1",
      expect.objectContaining({ body: expect.stringContaining("40.00 of it is more than the invoice owed") }),
    );
  });

  it("ignores a malformed base and falls back to capping at the balance", async () => {
    vi.mocked(db.invoice.findUnique).mockResolvedValue(invoice({ creditApplied: d(30) }) as any);
    vi.mocked(constructStripeEvent).mockReturnValue(checkoutEvent(7000, { baseAmountCents: "-5" }));

    await POST(makeReq() as any);
    expect(paymentData()).toMatchObject({ amount: 70, surchargeAmount: 0 });
  });
});
