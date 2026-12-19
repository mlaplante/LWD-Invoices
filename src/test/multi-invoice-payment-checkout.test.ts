import { describe, it, expect, beforeEach, vi } from "vitest";
import { Decimal } from "@prisma/client-runtime-utils";

vi.mock("@/server/services/encryption", () => ({
  decryptJson: vi.fn(() => ({ secretKey: "sk_test", achDebitEnabled: true, sepaDebitEnabled: false })),
}));

import { createMultiInvoiceCheckout } from "@/server/services/multi-invoice-payment";
import { MultiInvoicePaymentError } from "@/server/services/multi-invoice-payment-math";

const NOW = new Date("2026-12-19T12:00:00Z");
const d = (n: number | string) => new Decimal(String(n));

function invoiceRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    number: id.toUpperCase(),
    status: "SENT",
    type: "SIMPLE",
    date: new Date("2026-12-01T00:00:00Z"),
    total: d(100),
    creditApplied: d(0),
    retainerApplied: d(0),
    bankPaymentProcessingAt: null,
    earlyPayDiscountPercent: null,
    earlyPayDiscountDays: null,
    earlyPayDiscountRedeemedAt: null,
    isArchived: false,
    currency: { code: "USD", symbol: "$", symbolPosition: "before" },
    payments: [],
    creditNotesReceived: [],
    partialPayments: [],
    ...overrides,
  };
}

function makeStripe() {
  return {
    customers: { create: vi.fn().mockResolvedValue({ id: "cus_new" }) },
    checkout: {
      sessions: {
        create: vi.fn().mockResolvedValue({ id: "cs_new", url: "https://checkout.stripe.test/cs_new" }),
        retrieve: vi.fn(),
        expire: vi.fn().mockResolvedValue({}),
      },
    },
  };
}

function makeDb(rows: ReturnType<typeof invoiceRow>[], priors: unknown[] = []) {
  return {
    client: {
      findFirst: vi.fn().mockResolvedValue({ id: "client-1", email: "c@example.com", name: "Client", stripeCustomerId: "cus_1" }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    invoice: { findMany: vi.fn().mockResolvedValue(rows) },
    gatewaySetting: {
      findFirst: vi.fn().mockResolvedValue({ configJson: "enc", surcharge: d(3), bankDebitSurcharge: d(1) }),
    },
    multiInvoicePayment: {
      findMany: vi.fn().mockResolvedValue(priors),
      create: vi.fn().mockResolvedValue({ id: "mip-1" }),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
}

async function start(db: ReturnType<typeof makeDb>, stripe: ReturnType<typeof makeStripe>, overrides: Record<string, unknown> = {}) {
  return createMultiInvoiceCheckout({
    db: db as never,
    clientId: "client-1",
    organizationId: "org-1",
    clientToken: "client-token",
    invoiceIds: ["a", "b"],
    paymentMethod: "card",
    appUrl: "https://invoices.example.com",
    now: NOW,
    stripeClient: stripe as never,
    ...overrides,
  });
}

async function errorCode(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    return err instanceof MultiInvoicePaymentError ? err.code : String(err);
  }
  return undefined;
}

describe("createMultiInvoiceCheckout", () => {
  let stripe: ReturnType<typeof makeStripe>;
  beforeEach(() => {
    stripe = makeStripe();
  });

  it("scopes the invoice lookup to the session's client and organization", async () => {
    const db = makeDb([invoiceRow("a"), invoiceRow("b")]);
    await start(db, stripe);
    expect(db.invoice.findMany.mock.calls[0][0].where).toEqual({
      id: { in: ["a", "b"] },
      clientId: "client-1",
      organizationId: "org-1",
      isArchived: false,
      status: { not: "DRAFT" },
    });
  });

  it("refuses when any id isn't one of the client's invoices", async () => {
    // The lookup is scoped to the client, so another client's id simply doesn't come back.
    const db = makeDb([invoiceRow("a")]);
    expect(await errorCode(start(db, stripe))).toBe("NOT_FOUND");
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(db.multiInvoicePayment.create).not.toHaveBeenCalled();
  });

  it("refuses the same invoice twice", async () => {
    const db = makeDb([invoiceRow("a")]);
    expect(await errorCode(start(db, stripe, { invoiceIds: ["a", "a"] }))).toBe("DUPLICATE");
  });

  it("stores server-computed shares and charges their sum plus the split surcharge", async () => {
    const db = makeDb([
      invoiceRow("a", { total: d(100) }),
      invoiceRow("b", { total: d(250), status: "PARTIALLY_PAID", payments: [{ amount: d(50), method: "stripe" }] }),
    ]);
    const res = await start(db, stripe);
    expect(res).toEqual({ url: "https://checkout.stripe.test/cs_new", multiInvoicePaymentId: "mip-1" });

    const data = db.multiInvoicePayment.create.mock.calls[0][0].data;
    expect(Number(data.baseAmount)).toBe(300);
    expect(Number(data.surchargeAmount)).toBe(9);
    expect(Number(data.totalAmount)).toBe(309);
    expect(data.allocations.create.map((a: { invoiceId: string; amount: Decimal; surchargeAmount: Decimal }) => [a.invoiceId, Number(a.amount), Number(a.surchargeAmount)])).toEqual([
      ["a", 100, 3],
      ["b", 200, 6],
    ]);

    const params = stripe.checkout.sessions.create.mock.calls[0][0];
    expect(params.line_items.map((l: { price_data: { unit_amount: number } }) => l.price_data.unit_amount)).toEqual([10300, 20600]);
    expect(params.metadata).toEqual({ orgId: "org-1", clientId: "client-1", multiInvoicePaymentId: "mip-1" });
    expect(params.payment_intent_data.metadata).toMatchObject({ multiInvoicePaymentId: "mip-1", source: "portal_multi" });
    expect(params.payment_intent_data.metadata.invoiceId).toBeUndefined();
    expect(params.customer).toBe("cus_1");
    expect(params.success_url).toBe("https://invoices.example.com/portal/dashboard/client-token?payment=success");
    expect(stripe.checkout.sessions.create.mock.calls[0][1]).toEqual({ idempotencyKey: "multi-invoice-session-mip-1" });
    expect(db.multiInvoicePayment.update).toHaveBeenCalledWith({ where: { id: "mip-1" }, data: { stripeSessionId: "cs_new" } });
  });

  it("uses the bank-debit surcharge and payment type for a bank payment", async () => {
    const db = makeDb([invoiceRow("a"), invoiceRow("b")]);
    await start(db, stripe, { paymentMethod: "bank_debit" });
    const params = stripe.checkout.sessions.create.mock.calls[0][0];
    expect(params.allowed_payment_method_types).toEqual(["us_bank_account"]);
    expect(Number(db.multiInvoicePayment.create.mock.calls[0][0].data.surchargeAmount)).toBe(2);
  });

  it("refuses bank debit when the currency doesn't offer it", async () => {
    const eur = { code: "EUR", symbol: "€", symbolPosition: "before" };
    const db = makeDb([invoiceRow("a", { currency: eur }), invoiceRow("b", { currency: eur })]);
    expect(await errorCode(start(db, stripe, { paymentMethod: "bank_debit" }))).toBe("METHOD_UNAVAILABLE");
  });

  it("expires an earlier open checkout for the same invoices before starting a new one", async () => {
    const db = makeDb([invoiceRow("a"), invoiceRow("b")], [{ id: "mip-old", status: "PENDING", stripeSessionId: "cs_old" }]);
    stripe.checkout.sessions.retrieve.mockResolvedValue({ id: "cs_old", status: "open" });
    await start(db, stripe);
    expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_old");
    expect(db.multiInvoicePayment.updateMany).toHaveBeenCalledWith({
      where: { id: "mip-old", status: "PENDING" },
      data: { status: "EXPIRED" },
    });
    expect(stripe.checkout.sessions.create).toHaveBeenCalled();
  });

  it("refuses while an earlier checkout for these invoices was just paid", async () => {
    const db = makeDb([invoiceRow("a"), invoiceRow("b")], [{ id: "mip-old", status: "PENDING", stripeSessionId: "cs_old" }]);
    stripe.checkout.sessions.retrieve.mockResolvedValue({ id: "cs_old", status: "complete" });
    expect(await errorCode(start(db, stripe))).toBe("PAYMENT_JUST_MADE");
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("refuses while a bank payment for these invoices is clearing", async () => {
    const db = makeDb([invoiceRow("a"), invoiceRow("b")], [{ id: "mip-old", status: "PROCESSING", stripeSessionId: "cs_old" }]);
    expect(await errorCode(start(db, stripe))).toBe("PAYMENT_IN_PROGRESS");
  });

  it("creates a Stripe customer once and keeps it on the client", async () => {
    const db = makeDb([invoiceRow("a"), invoiceRow("b")]);
    db.client.findFirst.mockResolvedValue({ id: "client-1", email: "c@example.com", name: "Client", stripeCustomerId: null });
    await start(db, stripe);
    expect(stripe.customers.create).toHaveBeenCalledTimes(1);
    expect(db.client.updateMany).toHaveBeenCalledWith({
      where: { id: "client-1", organizationId: "org-1", stripeCustomerId: null },
      data: { stripeCustomerId: "cus_new" },
    });
    expect(stripe.checkout.sessions.create.mock.calls[0][0].customer).toBe("cus_new");
  });

  it("refuses when Stripe isn't set up", async () => {
    const db = makeDb([invoiceRow("a"), invoiceRow("b")]);
    db.gatewaySetting.findFirst.mockResolvedValue(null);
    expect(await errorCode(start(db, stripe))).toBe("GATEWAY_UNAVAILABLE");
  });

  it("expires its own record when Stripe refuses the session", async () => {
    const db = makeDb([invoiceRow("a"), invoiceRow("b")]);
    stripe.checkout.sessions.create.mockRejectedValue(new Error("stripe down"));
    await expect(start(db, stripe)).rejects.toThrow("stripe down");
    expect(db.multiInvoicePayment.updateMany).toHaveBeenCalledWith({
      where: { id: "mip-1", status: "PENDING" },
      data: { status: "EXPIRED" },
    });
  });
});
