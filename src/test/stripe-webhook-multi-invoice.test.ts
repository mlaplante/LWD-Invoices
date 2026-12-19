import { vi, describe, it, expect, beforeEach } from "vitest";

vi.mock("@/server/db", () => ({
  db: {
    gatewaySetting: { findUnique: vi.fn() },
    invoice: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([]), update: vi.fn() },
    client: { update: vi.fn().mockResolvedValue({}) },
    payment: { findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([]), create: vi.fn().mockResolvedValue({}) },
    refund: { aggregate: vi.fn(), upsert: vi.fn() },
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
vi.mock("@/server/services/notifications", () => ({ notifyOrgAdmins: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/server/services/stripe", () => ({ constructStripeEvent: vi.fn(), getStripeClient: vi.fn(() => ({})) }));
vi.mock("@/server/services/save-stripe-card", () => ({ saveStripeCard: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/server/services/payment-receipt-email", () => ({ sendPaymentReceiptEmail: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/server/services/stripe-tax-transaction", () => ({
  promoteStripeTaxCalculation: vi.fn().mockResolvedValue({ transactionId: null }),
}));
vi.mock("@/inngest/client", () => ({ inngest: { send: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("@/server/services/multi-invoice-payment-settlement", () => ({
  applyMultiInvoiceCheckoutEvent: vi.fn(),
  multiInvoicePaymentInvoices: vi.fn().mockResolvedValue([]),
}));

import { POST } from "@/app/api/webhooks/stripe/route";
import { db } from "@/server/db";
import { constructStripeEvent } from "@/server/services/stripe";
import { applyMultiInvoiceCheckoutEvent } from "@/server/services/multi-invoice-payment-settlement";
import { sendPaymentReceiptEmail } from "@/server/services/payment-receipt-email";
import { notifyOrgAdmins } from "@/server/services/notifications";

const META = { orgId: "org1", clientId: "client-1", multiInvoicePaymentId: "mip-1" };

function makeReq(meta: Record<string, string> = META) {
  return new Request("http://localhost/api/webhooks/stripe", {
    method: "POST",
    body: JSON.stringify({ data: { object: { metadata: meta } } }),
    headers: { "content-type": "application/json", "stripe-signature": "sig" },
  });
}

// The route remembers processed event ids in memory, so each event needs its own.
let seq = 0;
function event(type: string, object: Record<string, unknown>) {
  seq += 1;
  return { id: `evt_multi_${seq}`, type, data: { object } } as never;
}

describe("Stripe webhook — multi-invoice checkouts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.gatewaySetting.findUnique).mockResolvedValue({ isEnabled: true, configJson: "enc" } as never);
  });

  it("hands the session to the multi-invoice settlement, not the single-invoice path", async () => {
    vi.mocked(constructStripeEvent).mockReturnValue(
      event("checkout.session.completed", { id: "cs_1", metadata: META, amount_total: 15000, payment_status: "paid" }),
    );
    vi.mocked(applyMultiInvoiceCheckoutEvent).mockResolvedValue({
      kind: "settled",
      clientId: "client-1",
      paymentIntentId: "pi_1",
      chargedCents: 15000,
      excessCents: 0,
      invoices: [
        { invoiceId: "inv-a", number: "A", paymentCents: 10000, paidInFull: true },
        { invoiceId: "inv-b", number: "B", paymentCents: 5000, paidInFull: true },
      ],
    });

    const res = await POST(makeReq() as never);
    expect(res.status).toBe(200);
    expect(applyMultiInvoiceCheckoutEvent).toHaveBeenCalledWith(db, expect.objectContaining({ orgId: "org1" }));
    expect(db.invoice.findUnique).not.toHaveBeenCalled();
    expect(sendPaymentReceiptEmail).toHaveBeenCalledTimes(2);
    expect(notifyOrgAdmins).not.toHaveBeenCalled();
    expect(db.webhookDelivery.create).toHaveBeenCalled();
  });

  it("tells admins when part of a payment went to client credit", async () => {
    vi.mocked(constructStripeEvent).mockReturnValue(
      event("checkout.session.completed", { id: "cs_1", metadata: META, amount_total: 15000, payment_status: "paid" }),
    );
    vi.mocked(applyMultiInvoiceCheckoutEvent).mockResolvedValue({
      kind: "settled",
      clientId: "client-1",
      paymentIntentId: "pi_1",
      chargedCents: 15000,
      excessCents: 5000,
      invoices: [{ invoiceId: "inv-a", number: "A", paymentCents: 10000, paidInFull: true }],
    });
    await POST(makeReq() as never);
    expect(notifyOrgAdmins).toHaveBeenCalledWith("org1", expect.objectContaining({ link: "/clients/client-1" }));
  });

  it("books nothing and alerts admins on a mismatched session", async () => {
    vi.mocked(constructStripeEvent).mockReturnValue(
      event("checkout.session.completed", { id: "cs_x", metadata: META, amount_total: 1, payment_status: "paid" }),
    );
    vi.mocked(applyMultiInvoiceCheckoutEvent).mockResolvedValue({ kind: "mismatch", reason: "charged total" });
    const res = await POST(makeReq() as never);
    expect(res.status).toBe(200);
    expect(sendPaymentReceiptEmail).not.toHaveBeenCalled();
    expect(notifyOrgAdmins).toHaveBeenCalledTimes(1);
  });

  it("does not ack a settlement that threw, so Stripe retries", async () => {
    vi.mocked(constructStripeEvent).mockReturnValue(
      event("checkout.session.completed", { id: "cs_1", metadata: META, amount_total: 15000, payment_status: "paid" }),
    );
    vi.mocked(applyMultiInvoiceCheckoutEvent).mockRejectedValue(new Error("db down"));
    await expect(POST(makeReq() as never)).rejects.toThrow("db down");
    expect(db.webhookDelivery.create).not.toHaveBeenCalled();
  });

  it("records a single-invoice payment that lands after the invoice was already paid", async () => {
    vi.mocked(constructStripeEvent).mockReturnValue(
      event("checkout.session.completed", {
        id: "cs_single",
        metadata: { orgId: "org1", invoiceId: "inv-a" },
        amount_total: 10000,
        payment_status: "paid",
        payment_intent: "pi_single",
      }),
    );
    vi.mocked(db.invoice.findUnique).mockResolvedValue({
      id: "inv-a",
      number: "A",
      status: "PAID",
      total: { toNumber: () => 100 },
      partialPayments: [],
      payments: [],
    } as never);
    vi.mocked(db.payment.findFirst).mockResolvedValue(null);

    const res = await POST(makeReq({ orgId: "org1", invoiceId: "inv-a" }) as never);
    expect(res.status).toBe(200);
    expect(db.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: 100, transactionId: "pi_single", invoiceId: "inv-a" }),
    });
    expect(notifyOrgAdmins).toHaveBeenCalledWith("org1", expect.objectContaining({ title: "Invoice #A was paid twice" }));
  });

  it("does nothing more for an already-recorded single-invoice retry", async () => {
    vi.mocked(constructStripeEvent).mockReturnValue(
      event("checkout.session.completed", {
        id: "cs_single",
        metadata: { orgId: "org1", invoiceId: "inv-a" },
        amount_total: 10000,
        payment_status: "paid",
        payment_intent: "pi_single",
      }),
    );
    vi.mocked(db.invoice.findUnique).mockResolvedValue({
      id: "inv-a", number: "A", status: "PAID", total: { toNumber: () => 100 }, partialPayments: [], payments: [],
    } as never);
    vi.mocked(db.payment.findFirst).mockResolvedValue({ id: "pay-1" } as never);
    await POST(makeReq({ orgId: "org1", invoiceId: "inv-a" }) as never);
    expect(db.payment.create).not.toHaveBeenCalled();
  });

  it("flips every invoice on a fully refunded shared charge back to SENT", async () => {
    vi.mocked(constructStripeEvent).mockReturnValue(
      event("charge.refunded", { id: "ch_1", payment_intent: "pi_1", amount: 15000, amount_refunded: 15000, currency: "usd", metadata: { orgId: "org1" } }),
    );
    vi.mocked(db.payment.findMany).mockResolvedValue([
      { id: "pay-a", invoiceId: "inv-a", multiInvoicePaymentId: "mip-1", invoice: { number: "A", status: "PAID" } },
      { id: "pay-b", invoiceId: "inv-b", multiInvoicePaymentId: "mip-1", invoice: { number: "B", status: "PAID" } },
    ] as never);
    vi.mocked(db.refund.aggregate).mockResolvedValue({ _sum: { amount: null } } as never);

    const res = await POST(makeReq({ orgId: "org1" }) as never);
    expect(res.status).toBe(200);
    const flipped = vi.mocked(db.invoice.update).mock.calls.map((c) => [c[0].where.id, c[0].data.status]);
    expect(flipped).toEqual([
      ["inv-a", "SENT"],
      ["inv-b", "SENT"],
    ]);
    // Refunded in Stripe with no app refund rows: someone must attribute it.
    expect(notifyOrgAdmins).toHaveBeenCalledWith("org1", expect.objectContaining({ title: "A refund in Stripe needs recording" }));
  });
});
