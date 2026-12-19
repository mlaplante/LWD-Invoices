import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "@/generated/prisma";

vi.mock("@/server/services/webhook-http", async (orig) => {
  const actual = await orig<typeof import("@/server/services/webhook-http")>();
  return { ...actual, postWebhook: vi.fn() };
});

import { postWebhook } from "@/server/services/webhook-http";
import { encryptString } from "@/server/services/encryption";
import { normalizeWebhookEvents, WEBHOOK_EVENT_NAMES } from "@/lib/webhook-events";
import {
  attemptWebhookDelivery,
  emitWebhookEvent,
  fanOutWebhookEvent,
  pruneOldDeliveries,
  webhookActorIsAuthorized,
} from "@/server/services/outbound-webhooks";
import { serializeInvoiceForWebhook, serializeClientForWebhook } from "@/server/services/webhook-payloads";

const D = (n: number) => new Prisma.Decimal(n);

function makeDb() {
  return {
    outboundWebhook: { count: vi.fn(), findMany: vi.fn() },
    outboundWebhookDelivery: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    user: { findFirst: vi.fn() },
    invoice: { findFirst: vi.fn() },
    client: { findFirst: vi.fn() },
  };
}

const invoiceRow = {
  id: "inv_1",
  number: "0042",
  type: "DETAILED",
  status: "PARTIALLY_PAID",
  date: new Date("2026-12-01T00:00:00Z"),
  dueDate: new Date("2026-12-31T00:00:00Z"),
  lastSent: null,
  lastViewed: null,
  subtotal: D(1000),
  discountTotal: D(0),
  taxTotal: D(0),
  total: D(1000),
  creditApplied: D(100),
  projectId: null,
  organizationId: "org_a",
  createdAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: new Date("2026-12-02T00:00:00Z"),
  currency: { code: "USD" },
  client: { id: "c_1", name: "Acme", email: "ap@acme.test" },
  payments: [{ amount: D(250), method: "STRIPE", paidAt: new Date("2026-12-05T00:00:00Z") }],
};

describe("normalizeWebhookEvents", () => {
  it("expands * and drops duplicates in catalog order", () => {
    expect(normalizeWebhookEvents(["*"]).events).toEqual(WEBHOOK_EVENT_NAMES);
    expect(normalizeWebhookEvents(["client.created", "invoice.sent", "client.created"]).events).toEqual([
      "invoice.sent",
      "client.created",
    ]);
  });

  it("reports unknown names", () => {
    expect(normalizeWebhookEvents(["invoice.sent", "bogus.event"]).unknown).toEqual(["bogus.event"]);
  });
});

describe("webhook payload allowlists", () => {
  it("computes paid and balance, and leaves secrets out of invoice data", () => {
    const data = serializeInvoiceForWebhook({
      ...invoiceRow,
      portalToken: "SECRET_PORTAL",
      signatureData: "SECRET_SIG",
    } as never);
    expect(data.amountPaid).toBe("250.00");
    expect(data.balanceDue).toBe("650.00");
    expect(data.latestPayment).toEqual({ amount: "250.00", method: "STRIPE", paidAt: "2026-12-05T00:00:00.000Z" });
    const text = JSON.stringify(data);
    expect(text).not.toContain("SECRET_PORTAL");
    expect(text).not.toContain("SECRET_SIG");
    expect(text).not.toContain("org_a");
  });

  it("counts credit notes and retainer drawdowns in the balance, and keeps them out of the payload", () => {
    const data = serializeInvoiceForWebhook({
      ...invoiceRow,
      retainerApplied: { toNumber: () => 100 },
      creditNotesReceived: [{ amount: { toNumber: () => 50 } }],
    } as never);
    expect(data.balanceDue).toBe("500.00");
    expect(JSON.stringify(data)).not.toContain("creditNotesReceived");
  });

  it("leaves portal, passphrase, Stripe and notes fields out of client data", () => {
    const data = serializeClientForWebhook({
      id: "c_1",
      name: "Acme",
      email: "ap@acme.test",
      phone: null,
      address: null,
      city: null,
      state: null,
      zip: null,
      country: null,
      tags: [],
      isArchived: false,
      organizationId: "org_a",
      createdAt: new Date(),
      updatedAt: new Date(),
      portalToken: "SECRET_PORTAL",
      portalPassphraseHash: "SECRET_HASH",
      stripeCustomerId: "cus_SECRET",
      notes: "SECRET_NOTES",
    } as never);
    const text = JSON.stringify(data);
    for (const s of ["SECRET_PORTAL", "SECRET_HASH", "cus_SECRET", "SECRET_NOTES", "org_a"]) {
      expect(text).not.toContain(s);
    }
  });
});

describe("emitWebhookEvent", () => {
  it("does nothing (no Inngest call) when the org has no subscribed webhook", async () => {
    const db = makeDb();
    db.outboundWebhook.count.mockResolvedValue(0);
    const sender = { send: vi.fn() };
    await emitWebhookEvent(db as never, { organizationId: "org_a", event: "client.created", objectId: "c_1" }, sender);
    expect(sender.send).not.toHaveBeenCalled();
    expect(db.outboundWebhook.count).toHaveBeenCalledWith({
      where: { organizationId: "org_a", isActive: true, events: { has: "client.created" } },
    });
  });

  it("queues the event when a webhook is subscribed", async () => {
    const db = makeDb();
    db.outboundWebhook.count.mockResolvedValue(1);
    const sender = { send: vi.fn().mockResolvedValue(undefined) };
    await emitWebhookEvent(db as never, { organizationId: "org_a", event: "client.created", objectId: "c_1", userId: "u_1" }, sender);
    expect(sender.send).toHaveBeenCalledWith(
      expect.objectContaining({ name: "webhooks/event", data: expect.objectContaining({ objectId: "c_1", userId: "u_1" }) }),
    );
  });

  it("never throws, even if the database or queue fails", async () => {
    const db = makeDb();
    db.outboundWebhook.count.mockRejectedValue(new Error("db down"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      emitWebhookEvent(db as never, { organizationId: "org_a", event: "client.created", objectId: "c_1" }),
    ).resolves.toBeUndefined();
    spy.mockRestore();
  });
});

describe("webhookActorIsAuthorized", () => {
  it.each([
    ["OWNER", true],
    ["ADMIN", true],
    ["ACCOUNTANT", false],
    ["VIEWER", false],
  ])("role %s → %s", async (role, expected) => {
    const db = makeDb();
    db.user.findFirst.mockResolvedValue({ memberships: [{ role }] });
    expect(await webhookActorIsAuthorized(db as never, "sb_1", "org_a")).toBe(expected);
  });

  it("is false for a removed or suspended user", async () => {
    const db = makeDb();
    db.user.findFirst.mockResolvedValue(null);
    expect(await webhookActorIsAuthorized(db as never, "sb_1", "org_a")).toBe(false);
    db.user.findFirst.mockResolvedValue({ memberships: [] });
    expect(await webhookActorIsAuthorized(db as never, "sb_1", "org_a")).toBe(false);
    expect(db.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { supabaseId: "sb_1", isActive: true } }),
    );
  });
});

describe("fanOutWebhookEvent", () => {
  let db: ReturnType<typeof makeDb>;
  beforeEach(() => {
    db = makeDb();
    db.outboundWebhookDelivery.create.mockImplementation(async ({ data }: { data: { webhookId: string } }) => ({
      id: `del_${data.webhookId}`,
    }));
  });

  it("creates one delivery per authorised webhook, with the same event id", async () => {
    db.outboundWebhook.findMany.mockResolvedValue([
      { id: "wh_1", actingUserId: "admin" },
      { id: "wh_2", actingUserId: "gone" },
      { id: "wh_3", actingUserId: "admin" },
    ]);
    db.user.findFirst.mockImplementation(async ({ where }: { where: { supabaseId: string } }) =>
      where.supabaseId === "admin" ? { memberships: [{ role: "ADMIN" }] } : null,
    );
    db.invoice.findFirst.mockResolvedValue(invoiceRow);

    const ids = await fanOutWebhookEvent(db as never, {
      organizationId: "org_a",
      event: "payment.received",
      objectId: "inv_1",
    });

    expect(ids).toEqual([
      { id: "del_wh_1", webhookId: "wh_1" },
      { id: "del_wh_3", webhookId: "wh_3" },
    ]);
    // Actor checked once per person, not per webhook.
    expect(db.user.findFirst).toHaveBeenCalledTimes(2);
    // Record loaded scoped to the org.
    expect(db.invoice.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "inv_1", organizationId: "org_a" } }),
    );
    const payloads = db.outboundWebhookDelivery.create.mock.calls.map((c) => c[0].data);
    expect(payloads[0].eventId).toMatch(/^evt_[0-9a-f]{32}$/);
    expect(payloads[0].eventId).toBe(payloads[1].eventId);
    expect(payloads[0].organizationId).toBe("org_a");
    expect(payloads[0].payload).toMatchObject({ name: "payment.received", object: "invoice", object_id: "inv_1" });
  });

  it("uses the given event id so a retried fan-out can be deduped", async () => {
    db.outboundWebhook.findMany.mockResolvedValue([{ id: "wh_1", actingUserId: "admin" }]);
    db.user.findFirst.mockResolvedValue({ memberships: [{ role: "OWNER" }] });
    db.invoice.findFirst.mockResolvedValue(invoiceRow);
    await fanOutWebhookEvent(db as never, {
      organizationId: "org_a",
      event: "invoice.sent",
      objectId: "inv_1",
      eventId: "evt_01JABC",
    });
    expect(db.outboundWebhookDelivery.create.mock.calls[0][0].data.eventId).toBe("evt_01JABC");
  });

  it("sends nothing when the record isn't in the org", async () => {
    db.outboundWebhook.findMany.mockResolvedValue([{ id: "wh_1", actingUserId: "admin" }]);
    db.user.findFirst.mockResolvedValue({ memberships: [{ role: "OWNER" }] });
    db.client.findFirst.mockResolvedValue(null);
    const ids = await fanOutWebhookEvent(db as never, { organizationId: "org_a", event: "client.updated", objectId: "c_other" });
    expect(ids).toEqual([]);
    expect(db.outboundWebhookDelivery.create).not.toHaveBeenCalled();
  });

  it("uses the snapshot for delete events", async () => {
    db.outboundWebhook.findMany.mockResolvedValue([{ id: "wh_1", actingUserId: "admin" }]);
    db.user.findFirst.mockResolvedValue({ memberships: [{ role: "OWNER" }] });
    await fanOutWebhookEvent(db as never, {
      organizationId: "org_a",
      event: "client.deleted",
      objectId: "c_1",
      data: { id: "c_1", name: "Acme" },
    });
    expect(db.client.findFirst).not.toHaveBeenCalled();
    expect(db.outboundWebhookDelivery.create.mock.calls[0][0].data.payload.data).toEqual({ id: "c_1", name: "Acme" });
  });

  it("ignores unknown event names", async () => {
    const ids = await fanOutWebhookEvent(db as never, {
      organizationId: "org_a",
      event: "evil.event" as never,
      objectId: "x",
    });
    expect(ids).toEqual([]);
    expect(db.outboundWebhook.findMany).not.toHaveBeenCalled();
  });
});

describe("pruneOldDeliveries", () => {
  it("deletes finished deliveries older than 30 days, never pending ones", async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 4 });
    const now = new Date("2026-12-31T00:00:00Z");
    const n = await pruneOldDeliveries({ outboundWebhookDelivery: { deleteMany } } as never, now);
    expect(n).toBe(4);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: new Date("2026-12-01T00:00:00Z") }, status: { not: "PENDING" } },
    });
  });
});

describe("attemptWebhookDelivery", () => {
  const secret = "whsec_testsecret";
  let db: ReturnType<typeof makeDb>;

  function delivery(overrides: Record<string, unknown> = {}, webhook: Record<string, unknown> = {}) {
    return {
      id: "del_1",
      status: "PENDING",
      payload: { id: "evt_1", name: "invoice.sent" },
      eventId: "evt_1",
      eventName: "invoice.sent",
      organizationId: "org_a",
      webhook: {
        url: "https://hooks.example.com/x",
        secretEncrypted: encryptString(secret),
        isActive: true,
        organizationId: "org_a",
        actingUserId: "admin",
        ...webhook,
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    db = makeDb();
    vi.mocked(postWebhook).mockReset();
    db.user.findFirst.mockResolvedValue({ memberships: [{ role: "OWNER" }] });
  });

  it("signs the exact body it sends and records success", async () => {
    db.outboundWebhookDelivery.findUnique.mockResolvedValue(delivery());
    vi.mocked(postWebhook).mockResolvedValue({ ok: true, status: 200, body: "ok", error: null });

    const out = await attemptWebhookDelivery(db as never, "del_1", {
      finalAttempt: false,
      now: () => new Date(1_700_000_000_000),
    });

    expect(out.done).toBe(true);
    const call = vi.mocked(postWebhook).mock.calls[0][0];
    expect(call.body).toBe(JSON.stringify({ id: "evt_1", name: "invoice.sent" }));
    const { signWebhookBody } = await vi.importActual<typeof import("@/server/services/webhook-http")>(
      "@/server/services/webhook-http",
    );
    expect(call.headers["LWD-Signature"]).toBe(signWebhookBody(secret, call.body, 1_700_000_000));
    expect(call.headers["LWD-Event-Id"]).toBe("evt_1");
    expect(JSON.stringify(call.headers)).not.toContain(secret);
    expect(db.outboundWebhookDelivery.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "SUCCEEDED", responseStatus: 200 }) }),
    );
  });

  it("stays PENDING for a retry, then FAILED on the final attempt", async () => {
    db.outboundWebhookDelivery.findUnique.mockResolvedValue(delivery());
    vi.mocked(postWebhook).mockResolvedValue({ ok: false, status: 500, body: null, error: "Answered 500" });

    const first = await attemptWebhookDelivery(db as never, "del_1", { finalAttempt: false });
    expect(first.done).toBe(false);
    expect(db.outboundWebhookDelivery.update.mock.calls[0][0].data.status).toBe("PENDING");

    const last = await attemptWebhookDelivery(db as never, "del_1", { finalAttempt: true });
    expect(last.done).toBe(true);
    expect(db.outboundWebhookDelivery.update.mock.calls[1][0].data.status).toBe("FAILED");
  });

  it("stops without sending when the webhook is off", async () => {
    db.outboundWebhookDelivery.findUnique.mockResolvedValue(delivery({}, { isActive: false }));
    const out = await attemptWebhookDelivery(db as never, "del_1", { finalAttempt: false });
    expect(out.done).toBe(true);
    expect(postWebhook).not.toHaveBeenCalled();
    expect(db.outboundWebhookDelivery.update.mock.calls[0][0].data.status).toBe("FAILED");
  });

  it("stops without sending when the delivery's org doesn't match its webhook", async () => {
    db.outboundWebhookDelivery.findUnique.mockResolvedValue(delivery({ organizationId: "org_b" }));
    await attemptWebhookDelivery(db as never, "del_1", { finalAttempt: false });
    expect(postWebhook).not.toHaveBeenCalled();
  });

  it("stops without sending when the acting admin lost access", async () => {
    db.outboundWebhookDelivery.findUnique.mockResolvedValue(delivery());
    db.user.findFirst.mockResolvedValue({ memberships: [{ role: "VIEWER" }] });
    await attemptWebhookDelivery(db as never, "del_1", { finalAttempt: false });
    expect(postWebhook).not.toHaveBeenCalled();
    expect(db.outboundWebhookDelivery.update.mock.calls[0][0].data.error).toMatch(/no longer an owner or admin/);
  });

  it("skips deliveries that already finished", async () => {
    db.outboundWebhookDelivery.findUnique.mockResolvedValue(delivery({ status: "SUCCEEDED" }));
    const out = await attemptWebhookDelivery(db as never, "del_1", { finalAttempt: false });
    expect(out.done).toBe(true);
    expect(postWebhook).not.toHaveBeenCalled();
    expect(db.outboundWebhookDelivery.update).not.toHaveBeenCalled();
  });
});
