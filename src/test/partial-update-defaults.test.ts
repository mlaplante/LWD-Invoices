import { beforeEach, describe, expect, it } from "vitest";
import { invoicesRouter } from "@/server/routers/invoices";
import { projectsRouter } from "@/server/routers/projects";
import { createMockContext } from "./mocks/trpc-context";

// Changing one field must leave the others alone. Changing the reminder sequence
// on an invoice's page sends only that field, and used to empty the invoice.
describe("updating one field", () => {
  let ctx: ReturnType<typeof createMockContext>;
  beforeEach(() => {
    ctx = createMockContext();
    ctx.db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(ctx.db));
  });

  it("keeps an invoice's lines, type, date and totals", async () => {
    ctx.db.organization.findFirst.mockResolvedValue({ id: "test-org-123" });
    ctx.db.invoice.findUnique.mockResolvedValue({ status: "SENT" });
    ctx.db.tax.findMany.mockResolvedValue([]);
    ctx.db.invoice.update.mockResolvedValue({ id: "inv_1", number: "INV-1" });

    await invoicesRouter.createCaller(ctx).update({ id: "inv_1", reminderSequenceId: null });

    expect(ctx.db.invoiceLine.deleteMany).not.toHaveBeenCalled();
    expect(ctx.db.invoice.update.mock.calls[0][0].data).toEqual({ reminderSequenceId: null });
  });

  it("keeps a project's status, rate and hours", async () => {
    ctx.db.project.findUnique.mockResolvedValue({ id: "pr_1", status: "COMPLETED" });
    ctx.db.project.update.mockResolvedValue({ id: "pr_1", name: "New name", status: "COMPLETED" });

    await projectsRouter.createCaller(ctx).update({ id: "pr_1", name: "New name" });

    expect(ctx.db.project.update.mock.calls[0][0].data).toEqual({ name: "New name" });
  });
});
