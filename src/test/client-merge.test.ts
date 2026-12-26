import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "@/generated/prisma";

vi.mock("@/server/services/audit", () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/server/services/outbound-webhooks", async (orig) => {
  const actual = await orig<typeof import("@/server/services/outbound-webhooks")>();
  return { ...actual, emitWebhookEvent: vi.fn().mockResolvedValue(undefined) };
});

import {
  mergeClients,
  planMergedClientFields,
  savedMethodsCanMove,
  type MergeClientRow,
} from "@/server/services/client-merge";
import { clientsRouter } from "@/server/routers/clients";
import { emitWebhookEvent } from "@/server/services/outbound-webhooks";
import { createMockContext } from "./mocks/trpc-context";

const D = (n: number) => new Prisma.Decimal(n);

function client(overrides: Partial<MergeClientRow> = {}): MergeClientRow {
  return {
    id: "keep",
    name: "Acme Inc",
    email: null,
    ccEmails: [],
    phone: null,
    address: null,
    city: null,
    state: null,
    zip: null,
    country: null,
    taxId: null,
    tags: [],
    notes: null,
    stripeCustomerId: null,
    creditBalance: D(0),
    autoChargeEnabled: false,
    portalPassphraseHash: null,
    emailBouncedAt: null,
    emailComplainedAt: null,
    ...overrides,
  };
}

describe("planMergedClientFields", () => {
  it("fills only the contact details the kept client lacks", () => {
    const plan = planMergedClientFields(
      client({ email: "billing@acme.test", phone: null }),
      client({ id: "dup", email: "old@acme.test", phone: "555-0100", taxId: "12-3456789" }),
    );
    expect(plan.email).toBeUndefined();
    expect(plan.phone).toBe("555-0100");
    expect(plan.taxId).toBe("12-3456789");
  });

  it("copies the address as a block, never field by field", () => {
    const partial = planMergedClientFields(
      client({ city: "Tampa" }),
      client({ id: "dup", address: "1 Main St", city: "Orlando", state: "FL", zip: "32801" }),
    );
    expect(partial.address).toBeUndefined();
    expect(partial.city).toBeUndefined();

    const empty = planMergedClientFields(
      client(),
      client({ id: "dup", address: "1 Main St", city: "Orlando", state: "FL", zip: "32801" }),
    );
    expect(empty).toMatchObject({ address: "1 Main St", city: "Orlando", state: "FL", zip: "32801" });
  });

  it("combines CC emails (adding the duplicate's address), dedupes and caps at 10", () => {
    const plan = planMergedClientFields(
      client({ email: "a@x.test", ccEmails: ["cc1@x.test", "A@X.test"] }),
      client({
        id: "dup",
        email: "dup@x.test",
        ccEmails: ["CC1@x.test", ...Array.from({ length: 12 }, (_, i) => `m${i}@x.test`)],
      }),
    );
    expect(plan.ccEmails[0]).toBe("cc1@x.test");
    expect(plan.ccEmails).not.toContain("A@X.test"); // same as primary
    expect(plan.ccEmails.filter((e) => e.toLowerCase() === "cc1@x.test")).toHaveLength(1);
    expect(plan.ccEmails).toHaveLength(10);
  });

  it("merges tags and appends notes with attribution", () => {
    const plan = planMergedClientFields(
      client({ tags: ["retainer"], notes: "Net 30" }),
      client({ id: "dup", name: "ACME", tags: ["Retainer", "agency"], notes: "Prefers email" }),
    );
    expect(plan.tags).toEqual(["retainer", "agency"]);
    expect(plan.notes).toBe("Net 30\n\n(Merged from ACME:)\nPrefers email");
  });

  it("adopts the duplicate's Stripe customer only when the kept client has none", () => {
    expect(planMergedClientFields(client(), client({ id: "dup", stripeCustomerId: "cus_b" })).stripeCustomerId).toBe("cus_b");
    expect(
      planMergedClientFields(client({ stripeCustomerId: "cus_a" }), client({ id: "dup", stripeCustomerId: "cus_b" }))
        .stripeCustomerId,
    ).toBeUndefined();
  });
});

describe("merge safety rules", () => {
  it("turns auto-charge off when the two records disagree, and leaves it alone when they agree", () => {
    expect(planMergedClientFields(client({ autoChargeEnabled: true }), client({ id: "dup" })).autoChargeEnabled).toBe(false);
    expect(planMergedClientFields(client(), client({ id: "dup", autoChargeEnabled: true })).autoChargeEnabled).toBe(false);
    expect(
      planMergedClientFields(client({ autoChargeEnabled: true }), client({ id: "dup", autoChargeEnabled: true })).autoChargeEnabled,
    ).toBeUndefined();
  });

  it("carries the duplicate's passphrase over only when the kept client has none", () => {
    expect(planMergedClientFields(client(), client({ id: "dup", portalPassphraseHash: "$2a$12$dup" })).portalPassphraseHash).toBe(
      "$2a$12$dup",
    );
    expect(
      planMergedClientFields(client({ portalPassphraseHash: "$2a$12$keep" }), client({ id: "dup", portalPassphraseHash: "$2a$12$dup" }))
        .portalPassphraseHash,
    ).toBeUndefined();
  });

  it("doesn't CC a bounced or complained address, and carries suppression with a copied primary email", () => {
    const bounced = new Date("2026-11-01T00:00:00Z");
    const cc = planMergedClientFields(
      client({ email: "keep@x.test" }),
      client({ id: "dup", email: "dup@x.test", emailBouncedAt: bounced }),
    );
    expect(cc.ccEmails).not.toContain("dup@x.test");

    const primary = planMergedClientFields(client(), client({ id: "dup", email: "dup@x.test", emailComplainedAt: bounced }));
    expect(primary.email).toBe("dup@x.test");
    expect(primary.emailComplainedAt).toEqual(bounced);
  });
});

describe("savedMethodsCanMove", () => {
  it("only when both clients end up on the same Stripe customer", () => {
    expect(savedMethodsCanMove({ stripeCustomerId: null }, { stripeCustomerId: "cus_b" })).toBe(true);
    expect(savedMethodsCanMove({ stripeCustomerId: "cus_a" }, { stripeCustomerId: null })).toBe(true);
    expect(savedMethodsCanMove({ stripeCustomerId: "cus_a" }, { stripeCustomerId: "cus_a" })).toBe(true);
    expect(savedMethodsCanMove({ stripeCustomerId: "cus_a" }, { stripeCustomerId: "cus_b" })).toBe(false);
  });
});

function makeTx() {
  const count = (n: number) => vi.fn().mockResolvedValue({ count: n });
  return {
    client: { findFirst: vi.fn(), update: vi.fn(), delete: vi.fn() },
    invoice: { updateMany: count(3) },
    project: { updateMany: count(1) },
    hoursRetainer: { updateMany: count(0) },
    ticket: { updateMany: count(0) },
    clientCheckIn: { updateMany: count(0) },
    dispute: { updateMany: count(0) },
    inboundEmail: { updateMany: count(2) },
    savedPaymentMethod: { updateMany: count(1), deleteMany: count(1), count: vi.fn().mockResolvedValue(0) },
    $queryRaw: vi.fn().mockResolvedValue([]),
    comment: { updateMany: count(0) },
    externalRef: { updateMany: count(0) },
    retainer: { findFirst: vi.fn().mockResolvedValue(null), update: vi.fn(), delete: vi.fn() },
    retainerTransaction: { updateMany: count(0) },
    clientEmailPreference: { findMany: vi.fn().mockResolvedValue([]), update: vi.fn(), delete: vi.fn() },
    clientPortalSession: { deleteMany: count(0) },
  };
}

describe("mergeClients", () => {
  let tx: ReturnType<typeof makeTx>;
  const keep = client({ id: "keep", name: "Acme Inc" });
  const dup = client({ id: "dup", name: "ACME", creditBalance: D(40) });

  beforeEach(() => {
    tx = makeTx();
    tx.client.findFirst.mockImplementation(async ({ where }: { where: { id: string; organizationId: string } }) =>
      where.organizationId !== "org_a" ? null : where.id === "keep" ? keep : where.id === "dup" ? dup : null,
    );
  });

  it("refuses to merge a client into itself", async () => {
    await expect(
      mergeClients(tx as never, { organizationId: "org_a", keepClientId: "keep", mergeClientId: "keep" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("refuses a client from another org", async () => {
    await expect(
      mergeClients(tx as never, { organizationId: "org_a", keepClientId: "keep", mergeClientId: "other_org_client" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(tx.invoice.updateMany).not.toHaveBeenCalled();
    expect(tx.client.delete).not.toHaveBeenCalled();
  });

  it("moves every related record, scoped to the org, then deletes the duplicate", async () => {
    const res = await mergeClients(tx as never, { organizationId: "org_a", keepClientId: "keep", mergeClientId: "dup" });

    for (const model of ["invoice", "project", "hoursRetainer", "ticket", "clientCheckIn", "dispute", "inboundEmail"] as const) {
      expect(tx[model].updateMany).toHaveBeenCalledWith({
        where: { clientId: "dup", organizationId: "org_a" },
        data: { clientId: "keep" },
      });
    }
    expect(tx.clientPortalSession.deleteMany).toHaveBeenCalledWith({ where: { clientId: "dup" } });
    expect(tx.comment.updateMany).toHaveBeenCalledWith({
      where: { authorClientId: "dup", organizationId: "org_a" },
      data: { authorClientId: "keep" },
    });
    expect(tx.client.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "keep", organizationId: "org_a" },
        data: expect.objectContaining({ creditBalance: { increment: D(40) } }),
      }),
    );
    expect(tx.client.delete).toHaveBeenCalledWith({ where: { id: "dup", organizationId: "org_a" } });
    expect(res.moved).toMatchObject({ invoices: 3, projects: 1, inboundEmails: 2, savedPaymentMethods: 1 });
  });

  it("moves the duplicate's external references before deleting it", async () => {
    await mergeClients(tx as never, { organizationId: "org_a", keepClientId: "keep", mergeClientId: "dup" });
    expect(tx.externalRef.updateMany).toHaveBeenCalledWith({
      where: { clientId: "dup", organizationId: "org_a" },
      data: { clientId: "keep" },
    });
    expect(tx.externalRef.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      tx.client.delete.mock.invocationCallOrder[0],
    );
  });

  it("locks both client rows before changing anything", async () => {
    await mergeClients(tx as never, { organizationId: "org_a", keepClientId: "keep", mergeClientId: "dup" });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const sql = (tx.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(sql).toContain("FOR UPDATE");
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.invoice.updateMany.mock.invocationCallOrder[0]);
  });

  it("moved cards don't become the default when the kept client already has one", async () => {
    tx.savedPaymentMethod.count.mockResolvedValue(1);
    await mergeClients(tx as never, { organizationId: "org_a", keepClientId: "keep", mergeClientId: "dup" });
    expect(tx.savedPaymentMethod.updateMany).toHaveBeenCalledWith({
      where: { clientId: "dup", organizationId: "org_a" },
      data: { clientId: "keep", isDefault: false },
    });
  });

  it("ends the kept client's portal sessions when it gains the duplicate's passphrase", async () => {
    tx.client.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === "keep" ? client({ id: "keep" }) : client({ id: "dup", portalPassphraseHash: "$2a$12$dup" }),
    );
    await mergeClients(tx as never, { organizationId: "org_a", keepClientId: "keep", mergeClientId: "dup" });
    expect(tx.clientPortalSession.deleteMany).toHaveBeenCalledWith({ where: { clientId: "keep" } });
  });

  it("drops saved methods that belong to a different Stripe customer", async () => {
    tx.client.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === "keep" ? client({ id: "keep", stripeCustomerId: "cus_a" }) : client({ id: "dup", stripeCustomerId: "cus_b" }),
    );
    const res = await mergeClients(tx as never, { organizationId: "org_a", keepClientId: "keep", mergeClientId: "dup" });
    expect(tx.savedPaymentMethod.updateMany).not.toHaveBeenCalled();
    expect(tx.savedPaymentMethod.deleteMany).toHaveBeenCalledWith({ where: { clientId: "dup", organizationId: "org_a" } });
    expect(res.savedPaymentMethodsRemoved).toBe(1);
  });

  it("folds the duplicate's retainer into the kept client's", async () => {
    tx.retainer.findFirst.mockImplementation(async ({ where }: { where: { clientId: string } }) =>
      where.clientId === "keep" ? { id: "ret_keep" } : { id: "ret_dup", balance: D(125) },
    );
    const res = await mergeClients(tx as never, { organizationId: "org_a", keepClientId: "keep", mergeClientId: "dup" });
    expect(tx.retainerTransaction.updateMany).toHaveBeenCalledWith({
      where: { retainerId: "ret_dup" },
      data: { retainerId: "ret_keep" },
    });
    expect(tx.retainer.update).toHaveBeenCalledWith({ where: { id: "ret_keep" }, data: { balance: { increment: D(125) } } });
    expect(tx.retainer.delete).toHaveBeenCalledWith({ where: { id: "ret_dup" } });
    expect(res.retainerMerged).toBe(true);
  });

  it("keeps an email opt-out from either record", async () => {
    tx.clientEmailPreference.findMany.mockImplementation(async ({ where }: { where: { clientId: string } }) =>
      where.clientId === "keep"
        ? [{ id: "p_keep", kind: "PAYMENT_REMINDERS", enabled: true }]
        : [
            { id: "p_dup", kind: "PAYMENT_REMINDERS", enabled: false },
            { id: "p_dup2", kind: "PROPOSAL_NUDGES", enabled: false },
          ],
    );
    await mergeClients(tx as never, { organizationId: "org_a", keepClientId: "keep", mergeClientId: "dup" });
    expect(tx.clientEmailPreference.update).toHaveBeenCalledWith({ where: { id: "p_keep" }, data: { enabled: false } });
    expect(tx.clientEmailPreference.delete).toHaveBeenCalledWith({ where: { id: "p_dup" } });
    expect(tx.clientEmailPreference.update).toHaveBeenCalledWith({ where: { id: "p_dup2" }, data: { clientId: "keep" } });
  });
});

describe("clients.merge procedure", () => {
  it("is limited to owners and admins", async () => {
    for (const role of ["VIEWER", "ACCOUNTANT"] as const) {
      const caller = clientsRouter.createCaller(createMockContext({ userRole: role }) as never);
      await expect(caller.merge({ keepId: "keep", mergeId: "dup" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(caller.mergePreview({ keepId: "keep", mergeId: "dup" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
  });

  it("runs in a transaction and emits client.updated and client.deleted", async () => {
    const ctx = createMockContext();
    const tx = makeTx();
    tx.client.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === "keep" ? client({ id: "keep" }) : client({ id: "dup", name: "ACME" }),
    );
    ctx.db.client.findFirst.mockResolvedValue({ id: "dup", name: "ACME", tags: [], createdAt: new Date(), updatedAt: new Date() });
    ctx.db.$transaction = vi.fn(async (fn: (t: unknown) => unknown) => fn(tx));
    const caller = clientsRouter.createCaller(ctx as never);

    const res = await caller.merge({ keepId: "keep", mergeId: "dup" });
    expect(res.mergedClientName).toBe("ACME");
    expect(ctx.db.$transaction).toHaveBeenCalledTimes(1);
    const events = vi.mocked(emitWebhookEvent).mock.calls.map((c) => c[1]);
    expect(events).toEqual([
      expect.objectContaining({ event: "client.updated", objectId: "keep", organizationId: "test-org-123" }),
      expect.objectContaining({
        event: "client.deleted",
        objectId: "dup",
        data: expect.objectContaining({ mergedIntoClientId: "keep" }),
      }),
    ]);
  });
});
