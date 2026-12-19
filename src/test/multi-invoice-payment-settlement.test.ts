import { describe, it, expect, beforeEach, vi } from "vitest";
import { Decimal } from "@prisma/client-runtime-utils";
import { applyMultiInvoiceCheckoutEvent } from "@/server/services/multi-invoice-payment-settlement";

const NOW = new Date("2026-12-19T12:00:00Z");
const d = (n: number | string) => new Decimal(String(n));

type Inv = {
  id: string;
  clientId: string;
  currency: { code: string };
  number: string;
  type: string;
  status: string;
  total: Decimal;
  creditApplied: Decimal;
  retainerApplied: Decimal;
  earlyPayDiscountPercent: Decimal | null;
  earlyPayDiscountDays: number | null;
  earlyPayDiscountRedeemedAt: Date | null;
  payments: Array<{ amount: Decimal; method: string }>;
  creditNotesReceived: Array<{ amount: Decimal }>;
};

function makeInvoice(o: Partial<Inv> & { id: string }): Inv {
  return {
    number: o.id.toUpperCase(),
    clientId: "client-1",
    currency: { code: "USD" },
    type: "SIMPLE",
    status: "SENT",
    total: d(100),
    creditApplied: d(0),
    retainerApplied: d(0),
    earlyPayDiscountPercent: null,
    earlyPayDiscountDays: null,
    earlyPayDiscountRedeemedAt: null,
    payments: [],
    creditNotesReceived: [],
    ...o,
  };
}

function makeDb(opts: {
  record: Record<string, unknown> | null;
  invoices: Inv[];
  claimCount?: number;
}) {
  const invoices = new Map(opts.invoices.map((i) => [i.id, i]));
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    multiInvoicePayment: { updateMany: vi.fn().mockResolvedValue({ count: opts.claimCount ?? 1 }) },
    invoice: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; organizationId: string } }) =>
        where.organizationId === "org-1" ? invoices.get(where.id) ?? null : null,
      ),
      update: vi.fn().mockResolvedValue({}),
    },
    invoiceLine: { create: vi.fn().mockResolvedValue({}) },
    payment: { create: vi.fn().mockResolvedValue({}) },
    partialPayment: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    client: { update: vi.fn().mockResolvedValue({}) },
  };
  const db = {
    multiInvoicePayment: {
      findFirst: vi.fn().mockResolvedValue(opts.record),
      updateMany: vi.fn().mockResolvedValue({ count: opts.claimCount ?? 1 }),
    },
    invoice: { updateMany: vi.fn().mockResolvedValue({ count: 2 }) },
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  return { db, tx };
}

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: "mip-1",
    status: "PENDING",
    stripeSessionId: "cs_1",
    currencyCode: "USD",
    baseAmount: d(150),
    surchargeAmount: d(4.5),
    totalAmount: d(154.5),
    clientId: "client-1",
    organizationId: "org-1",
    allocations: [
      { invoiceId: "inv-a", amount: d(100), surchargeAmount: d(3), earlyPayDiscount: d(0) },
      { invoiceId: "inv-b", amount: d(50), surchargeAmount: d(1.5), earlyPayDiscount: d(0) },
    ],
    ...overrides,
  };
}

function session(overrides: Record<string, unknown> = {}) {
  return {
    id: "cs_1",
    amount_total: 15450,
    currency: "usd",
    payment_status: "paid",
    payment_intent: "pi_1",
    metadata: { orgId: "org-1", clientId: "client-1", multiInvoicePaymentId: "mip-1" },
    ...overrides,
  } as never;
}

const run = (db: unknown, eventType: string, s = session()) =>
  applyMultiInvoiceCheckoutEvent(db as never, { orgId: "org-1", eventType, session: s, now: NOW });

describe("applyMultiInvoiceCheckoutEvent", () => {
  let invoices: Inv[];
  beforeEach(() => {
    invoices = [
      makeInvoice({ id: "inv-a", total: d(100) }),
      makeInvoice({ id: "inv-b", total: d(80), status: "PARTIALLY_PAID", payments: [{ amount: d(30), method: "stripe" }] }),
    ];
  });

  it("records one payment per invoice, all on the same PaymentIntent", async () => {
    const { db, tx } = makeDb({ record: record(), invoices });
    const out = await run(db, "checkout.session.completed");

    expect(out).toMatchObject({ kind: "settled", paymentIntentId: "pi_1", excessCents: 0, chargedCents: 15450 });
    expect(tx.multiInvoicePayment.updateMany).toHaveBeenCalledWith({
      where: { id: "mip-1", status: { not: "PAID" } },
      data: { status: "PAID", paidAt: NOW, paymentIntentId: "pi_1" },
    });
    const created = tx.payment.create.mock.calls.map((c) => c[0].data);
    expect(created).toHaveLength(2);
    expect(created.map((p) => [p.invoiceId, Number(p.amount), Number(p.surchargeAmount), p.transactionId, p.multiInvoicePaymentId])).toEqual([
      ["inv-a", 100, 3, "pi_1", "mip-1"],
      ["inv-b", 50, 1.5, "pi_1", "mip-1"],
    ]);
    const statuses = tx.invoice.update.mock.calls.map((c) => [c[0].where.id, c[0].data.status]);
    expect(statuses).toEqual([
      ["inv-a", "PAID"],
      ["inv-b", "PAID"],
    ]);
    expect(tx.client.update).not.toHaveBeenCalled();
  });

  it("books nothing a second time when the event is retried", async () => {
    const { db, tx } = makeDb({ record: record({ status: "PAID" }), invoices, claimCount: 0 });
    const out = await run(db, "checkout.session.completed");
    expect(out).toEqual({ kind: "already_settled" });
    expect(tx.payment.create).not.toHaveBeenCalled();
    expect(tx.invoice.update).not.toHaveBeenCalled();
  });

  it("refuses a session that isn't the stored checkout", async () => {
    const { db } = makeDb({ record: record({ stripeSessionId: "cs_other" }), invoices });
    expect(await run(db, "checkout.session.completed")).toMatchObject({ kind: "mismatch" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a charged total that differs from what was priced", async () => {
    const { db } = makeDb({ record: record(), invoices });
    expect(await run(db, "checkout.session.completed", session({ amount_total: 100 }))).toMatchObject({ kind: "mismatch" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a different currency", async () => {
    const { db } = makeDb({ record: record(), invoices });
    expect(await run(db, "checkout.session.completed", session({ currency: "eur" }))).toMatchObject({ kind: "mismatch" });
  });

  it("refuses metadata naming another client", async () => {
    const { db } = makeDb({ record: record(), invoices });
    const s = session({ metadata: { orgId: "org-1", clientId: "client-2", multiInvoicePaymentId: "mip-1" } });
    expect(await run(db, "checkout.session.completed", s)).toMatchObject({ kind: "mismatch" });
  });

  it("only looks up the record inside the verified org", async () => {
    const { db } = makeDb({ record: null, invoices });
    expect(await run(db, "checkout.session.completed")).toMatchObject({ kind: "mismatch" });
    expect(db.multiInvoicePayment.findFirst).toHaveBeenCalledWith({
      where: { id: "mip-1", organizationId: "org-1" },
      include: { allocations: true },
    });
  });

  it("marks a bank debit as clearing and waits", async () => {
    const { db } = makeDb({ record: record(), invoices });
    const out = await run(db, "checkout.session.completed", session({ payment_status: "unpaid" }));
    expect(out).toEqual({ kind: "processing", invoiceIds: ["inv-a", "inv-b"] });
    expect(db.multiInvoicePayment.updateMany).toHaveBeenCalledWith({
      where: { id: "mip-1", status: "PENDING" },
      data: { status: "PROCESSING", paymentIntentId: "pi_1" },
    });
    expect(db.invoice.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["inv-a", "inv-b"] }, organizationId: "org-1" },
      data: { bankPaymentProcessingAt: NOW },
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("records a bank debit when it settles", async () => {
    const { db, tx } = makeDb({ record: record({ status: "PROCESSING" }), invoices });
    const out = await run(db, "checkout.session.async_payment_succeeded");
    expect(out.kind).toBe("settled");
    expect(tx.payment.create).toHaveBeenCalledTimes(2);
  });

  it("clears the clearing marker when a bank debit fails", async () => {
    const { db } = makeDb({ record: record({ status: "PROCESSING" }), invoices });
    const out = await run(db, "checkout.session.async_payment_failed", session({ payment_status: "unpaid" }));
    expect(out).toEqual({ kind: "failed", invoiceIds: ["inv-a", "inv-b"] });
    expect(db.multiInvoicePayment.updateMany).toHaveBeenCalledWith({
      where: { id: "mip-1", status: { in: ["PENDING", "PROCESSING"] } },
      data: { status: "FAILED" },
    });
    expect(db.invoice.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["inv-a", "inv-b"] }, organizationId: "org-1" },
      data: { bankPaymentProcessingAt: null },
    });
  });

  it("marks an expired checkout", async () => {
    const { db } = makeDb({ record: record(), invoices });
    expect(await run(db, "checkout.session.expired", session({ payment_status: "unpaid" }))).toEqual({ kind: "expired" });
  });

  it("turns a share the invoice can no longer take into client credit", async () => {
    // inv-b was paid in full by another payment while the client checked out.
    invoices[1] = makeInvoice({ id: "inv-b", total: d(80), status: "PAID", payments: [{ amount: d(80), method: "stripe" }] });
    const { db, tx } = makeDb({ record: record(), invoices });
    const out = await run(db, "checkout.session.completed");
    expect(out).toMatchObject({ kind: "settled", excessCents: 5150 });
    expect(tx.payment.create).toHaveBeenCalledTimes(1);
    expect(tx.client.update).toHaveBeenCalledWith({
      where: { id: "client-1" },
      data: { creditBalance: { increment: 51.5 } },
    });
  });

  it("locks the invoices in id order before reading balances", async () => {
    const { db, tx } = makeDb({ record: record(), invoices });
    await run(db, "checkout.session.completed");
    const [strings, ...values] = tx.$queryRaw.mock.calls[0];
    expect(strings.join("?")).toContain("FOR UPDATE");
    expect(JSON.stringify(values)).toContain("inv-a");
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.invoice.findFirst.mock.invocationCallOrder[0]);
  });

  it("doesn't book on an invoice that moved to another client or currency", async () => {
    invoices[0] = makeInvoice({ id: "inv-a", clientId: "client-2" });
    invoices[1] = makeInvoice({ id: "inv-b", total: d(50), currency: { code: "EUR" } });
    const { db, tx } = makeDb({ record: record(), invoices });
    const out = await run(db, "checkout.session.completed");
    expect(out).toMatchObject({ kind: "settled", excessCents: 15450 });
    expect(tx.payment.create).not.toHaveBeenCalled();
    expect(tx.client.update).toHaveBeenCalledWith({
      where: { id: "client-1" },
      data: { creditBalance: { increment: 154.5 } },
    });
  });

  it("doesn't force a rejected invoice to paid", async () => {
    invoices[0] = makeInvoice({ id: "inv-a", status: "REJECTED" });
    const { db, tx } = makeDb({ record: record(), invoices });
    const out = await run(db, "checkout.session.completed");
    expect(out).toMatchObject({ kind: "settled", excessCents: 10300 });
    expect(tx.invoice.update.mock.calls.map((c) => c[0].where.id)).toEqual(["inv-b"]);
  });

  it("credits the share of an invoice deleted since checkout", async () => {
    const { db, tx } = makeDb({
      record: record({
        allocations: [{ invoiceId: "inv-a", amount: d(100), surchargeAmount: d(3), earlyPayDiscount: d(0) }],
      }),
      invoices,
    });
    const out = await run(db, "checkout.session.completed");
    expect(out).toMatchObject({ kind: "settled", excessCents: 5150 });
    expect(tx.client.update).toHaveBeenCalledWith({
      where: { id: "client-1" },
      data: { creditBalance: { increment: 51.5 } },
    });
  });

  it("books an early-pay discount line and shrinks the invoice total", async () => {
    invoices = [makeInvoice({ id: "inv-a", total: d(200), earlyPayDiscountPercent: d(2), earlyPayDiscountDays: 30 })];
    const { db, tx } = makeDb({
      record: record({
        baseAmount: d(196),
        surchargeAmount: d(0),
        totalAmount: d(196),
        allocations: [{ invoiceId: "inv-a", amount: d(196), surchargeAmount: d(0), earlyPayDiscount: d(4) }],
      }),
      invoices,
    });
    const out = await run(db, "checkout.session.completed", session({ amount_total: 19600 }));
    expect(out).toMatchObject({ kind: "settled", excessCents: 0 });
    expect(tx.invoiceLine.create.mock.calls[0][0].data).toMatchObject({ lineType: "FIXED_DISCOUNT", rate: 4, total: -4 });
    expect(Number(tx.payment.create.mock.calls[0][0].data.amount)).toBe(196);
    expect(tx.invoice.update.mock.calls[0][0].data).toMatchObject({
      status: "PAID",
      total: { decrement: 4 },
      earlyPayDiscountRedeemedAt: NOW,
    });
  });

  it("credits a deposit invoice's total to the client once it's paid", async () => {
    invoices = [makeInvoice({ id: "inv-a", type: "DEPOSIT", total: d(100) })];
    const { db, tx } = makeDb({
      record: record({
        baseAmount: d(100),
        surchargeAmount: d(0),
        totalAmount: d(100),
        allocations: [{ invoiceId: "inv-a", amount: d(100), surchargeAmount: d(0), earlyPayDiscount: d(0) }],
      }),
      invoices,
    });
    await run(db, "checkout.session.completed", session({ amount_total: 10000 }));
    expect(tx.client.update).toHaveBeenCalledWith({
      where: { id: "client-1" },
      data: { creditBalance: { increment: 100 } },
    });
  });

  it("marks remaining installments paid when the balance is cleared", async () => {
    const { db, tx } = makeDb({ record: record(), invoices });
    await run(db, "checkout.session.completed");
    expect(tx.partialPayment.updateMany).toHaveBeenCalledWith({
      where: { invoiceId: "inv-a", isPaid: false },
      data: { isPaid: true, paidAt: NOW, paymentMethod: "stripe", transactionId: "pi_1" },
    });
  });
});
