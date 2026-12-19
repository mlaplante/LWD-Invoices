/**
 * The /pay/[token] routes (hosted Stripe checkout and saved-card charge)
 * charge what the client still owes: total less payments, client credit,
 * credit notes and retainer drawdowns.
 */
import { vi, describe, it, expect, beforeEach } from "vitest";

vi.mock("@/server/db", () => ({
  db: {
    invoice: { findFirst: vi.fn(), findUnique: vi.fn() },
    gatewaySetting: { findFirst: vi.fn() },
    savedPaymentMethod: { findFirst: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ host: "localhost:3000" })),
  cookies: vi.fn(async () => ({ get: () => undefined })),
}));

vi.mock("@/server/services/encryption", () => ({
  decryptJson: vi.fn(() => ({ secretKey: "sk_test", webhookSecret: "whsec" })),
}));

const paymentIntentsCreate = vi.fn();
vi.mock("@/server/services/stripe", () => ({
  createCheckoutSession: vi.fn(async () => ({ url: "https://checkout.stripe.test/s", sessionId: "cs_1" })),
  getStripeClient: vi.fn(() => ({ paymentIntents: { create: paymentIntentsCreate } })),
}));

vi.mock("@/server/services/payment-receipt-email", () => ({
  sendPaymentReceiptEmail: vi.fn().mockResolvedValue(undefined),
}));

import { GET as startCheckout } from "@/app/api/pay/[token]/stripe/route";
import { POST as chargeSaved } from "@/app/api/pay/[token]/charge-saved/route";
import { db } from "@/server/db";
import { createCheckoutSession } from "@/server/services/stripe";
import { Decimal } from "@prisma/client-runtime-utils";

const d = (n: number) => new Decimal(n);

const GATEWAY = {
  surcharge: d(0),
  bankDebitSurcharge: d(0),
  configJson: "enc",
};

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: "inv1",
    number: "INV-1",
    status: "SENT",
    date: new Date(),
    total: d(1000),
    creditApplied: d(0),
    retainerApplied: d(0),
    creditNotesReceived: [],
    payments: [],
    partialPayments: [],
    earlyPayDiscountPercent: null,
    earlyPayDiscountDays: null,
    earlyPayDiscountRedeemedAt: null,
    currency: { code: "USD" },
    organizationId: "org1",
    clientId: "client1",
    client: { email: "c@example.com", name: "Client", stripeCustomerId: "cus_1", portalPassphraseHash: null },
    ...overrides,
  };
}

let tokenSeq = 0;
const nextToken = () => `tok-${++tokenSeq}`;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(db.gatewaySetting.findFirst).mockResolvedValue(GATEWAY as any);
});

describe("GET /api/pay/[token]/stripe", () => {
  async function start(inv: Record<string, unknown>, query = "") {
    const token = nextToken();
    vi.mocked(db.invoice.findFirst).mockResolvedValue({ ...invoice(inv), portalToken: token } as any);
    return startCheckout(new Request(`http://localhost:3000/api/pay/${token}/stripe${query}`), {
      params: Promise.resolve({ token }),
    });
  }
  const amountCharged = () => vi.mocked(createCheckoutSession).mock.calls[0][0].amountOverride;

  it("charges the balance after credit, credit notes and retainer drawdowns", async () => {
    const res = await start({
      payments: [{ amount: d(100), method: "stripe" }],
      creditApplied: d(150),
      retainerApplied: d(200),
      creditNotesReceived: [{ amount: d(50) }],
    });
    expect(res.status).toBe(303);
    expect(amountCharged()).toBe(500);
  });

  it("does not subtract the 'credit' payment twin of creditApplied twice", async () => {
    await start({ creditApplied: d(300), payments: [{ amount: d(300), method: "credit" }] });
    expect(amountCharged()).toBe(700);
  });

  it("caps an installment at the outstanding balance", async () => {
    await start(
      {
        retainerApplied: d(900),
        partialPayments: [{ id: "pp1", isPaid: false, isPercentage: true, amount: d(50) }],
      },
      "?partialPaymentId=pp1",
    );
    expect(amountCharged()).toBe(100);
  });

  it("sends the payer back to the pay page when credit already covers the invoice", async () => {
    const res = await start({ creditApplied: d(1000) });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(/\/pay\/tok-\d+$/);
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("takes the early-pay discount off the outstanding balance", async () => {
    await start({
      creditApplied: d(200),
      earlyPayDiscountPercent: d(5),
      earlyPayDiscountDays: 10,
    });
    expect(amountCharged()).toBe(760);
    expect(vi.mocked(createCheckoutSession).mock.calls[0][0].extraMetadata).toEqual({
      earlyPayDiscountAmount: "40.00",
    });
  });
});

describe("POST /api/pay/[token]/charge-saved", () => {
  const tx = {
    payment: { create: vi.fn(), findMany: vi.fn() },
    partialPayment: { update: vi.fn() },
    invoiceLine: { create: vi.fn() },
    invoice: { update: vi.fn() },
  };

  beforeEach(() => {
    vi.mocked(db.$transaction).mockImplementation((fn: any) => fn(tx));
    vi.mocked(db.savedPaymentMethod.findFirst).mockResolvedValue({ id: "spm1" } as any);
    paymentIntentsCreate.mockResolvedValue({ id: "pi_saved", status: "succeeded" });
  });

  async function charge(inv: Record<string, unknown>, form: Record<string, string> = {}) {
    const token = nextToken();
    vi.mocked(db.invoice.findUnique).mockResolvedValue({ ...invoice(inv), portalToken: token } as any);
    const body = new FormData();
    body.set("paymentMethodId", "pm_1");
    for (const [k, v] of Object.entries(form)) body.set(k, v);
    const req = new Request(`http://localhost:3000/api/pay/${token}/charge-saved`, { method: "POST", body });
    return chargeSaved(req as any, { params: Promise.resolve({ token }) });
  }

  it("charges the outstanding balance and marks the invoice paid", async () => {
    tx.payment.findMany.mockResolvedValue([
      { amount: d(100), method: "stripe" },
      { amount: d(600), method: "stripe" },
    ]);
    const res = await charge({
      payments: [{ amount: d(100), method: "stripe" }],
      creditApplied: d(200),
      creditNotesReceived: [{ amount: d(100) }],
    });

    expect(res.status).toBe(303);
    expect(paymentIntentsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 60000 }),
      expect.objectContaining({ idempotencyKey: expect.stringContaining(":60000") }),
    );
    expect(tx.payment.create).toHaveBeenCalledWith({ data: expect.objectContaining({ amount: 600 }) });
    expect(tx.invoice.update).toHaveBeenCalledWith({
      where: { id: "inv1" },
      data: expect.objectContaining({ status: "PAID" }),
    });
  });

  it("caps an installment at the outstanding balance", async () => {
    tx.payment.findMany.mockResolvedValue([{ amount: d(250), method: "stripe" }]);
    await charge(
      {
        retainerApplied: d(750),
        partialPayments: [{ id: "pp1", isPaid: false, isPercentage: false, amount: d(500) }],
      },
      { partialPaymentId: "pp1" },
    );
    expect(paymentIntentsCreate).toHaveBeenCalledWith(expect.objectContaining({ amount: 25000 }), expect.anything());
    expect(tx.invoice.update).toHaveBeenCalledWith({
      where: { id: "inv1" },
      data: expect.objectContaining({ status: "PAID" }),
    });
  });

  it("refuses to charge when nothing is owed", async () => {
    const res = await charge({ retainerApplied: d(1000) });
    expect(res.status).toBe(400);
    expect(paymentIntentsCreate).not.toHaveBeenCalled();
  });
});
