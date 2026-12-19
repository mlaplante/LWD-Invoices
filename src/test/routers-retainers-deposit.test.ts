import { describe, it, expect, beforeEach, vi } from "vitest";
import { retainersRouter } from "@/server/routers/retainers";
import { createMockContext } from "./mocks/trpc-context";

describe("retainers.deposit", () => {
  let ctx: any;
  let caller: any;

  beforeEach(() => {
    ctx = createMockContext();
    caller = retainersRouter.createCaller(ctx);
  });

  it("rejects a clientId belonging to another tenant (cross-org IDOR)", async () => {
    // Retainer.clientId is globally unique, so without the assertInOrg
    // check a caller could upsert a retainer keyed to another org's client.
    ctx.db.client.findFirst.mockResolvedValue(null); // assertInOrg → NOT_FOUND
    await expect(
      caller.deposit({ clientId: "client_other_org", amount: 100 }),
    ).rejects.toThrow(/not found/i);
  });
});

// A drawdown is capped at, and marks PAID against, what the invoice still owes
// after payments, client credit and credit notes, not just payments.
describe("retainers.applyToInvoice", () => {
  let ctx: any;
  let caller: any;

  beforeEach(() => {
    ctx = createMockContext();
    ctx.db.retainer.findUnique = vi.fn().mockResolvedValue({ id: "ret_1", balance: 500 });
    ctx.db.retainer.update = vi.fn().mockResolvedValue({});
    ctx.db.retainerTransaction = { create: vi.fn().mockResolvedValue({}) };
    ctx.db.invoice.findFirst.mockResolvedValue({
      id: "inv_1",
      number: "INV-1",
      total: 100,
      creditApplied: 30,
      retainerApplied: 0,
      payments: [{ amount: 20, method: "stripe" }],
      creditNotesReceived: [{ amount: 10 }],
    });
    ctx.db.invoice.update.mockResolvedValue({});
    caller = retainersRouter.createCaller(ctx);
  });

  it("marks the invoice PAID when the drawdown clears the real balance", async () => {
    const res = await caller.applyToInvoice({ clientId: "client_1", invoiceId: "inv_1", amount: 40 });
    expect(res.invoiceMarkedPaid).toBe(true);
    expect(ctx.db.invoice.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PAID", retainerApplied: { increment: 40 } }) }),
    );
  });

  it("refuses a drawdown larger than what is still owed", async () => {
    await expect(
      caller.applyToInvoice({ clientId: "client_1", invoiceId: "inv_1", amount: 50 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(ctx.db.retainer.update).not.toHaveBeenCalled();
  });
});
