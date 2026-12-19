import { describe, it, expect, vi, beforeEach } from "vitest";
import { TRPCError } from "@trpc/server";

vi.mock("@/server/services/audit", () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));

// Network-free DNS: "public.example.com" is public, "rebind.example.com" is private.
vi.mock("@/server/services/webhook-url-guard", async (orig) => {
  const actual = await orig<typeof import("@/server/services/webhook-url-guard")>();
  return {
    ...actual,
    resolvePublicAddresses: vi.fn(async (host: string) =>
      actual.resolvePublicAddresses(host, async (h) =>
        h === "rebind.example.com" ? [{ address: "10.0.0.8", family: 4 }] : [{ address: "93.184.216.34", family: 4 }],
      ),
    ),
  };
});

vi.mock("@/server/services/outbound-webhooks", async (orig) => {
  const actual = await orig<typeof import("@/server/services/outbound-webhooks")>();
  return {
    ...actual,
    dispatchDeliveries: vi.fn().mockResolvedValue(undefined),
    attemptWebhookDelivery: vi.fn().mockResolvedValue({ done: true, result: { ok: true, status: 200, body: null, error: null } }),
  };
});

import { webhooksRouter } from "@/server/routers/webhooks";
import { decryptString } from "@/server/services/encryption";
import { dispatchDeliveries } from "@/server/services/outbound-webhooks";
import { createMockContext } from "./mocks/trpc-context";

describe("webhooks router", () => {
  let ctx: ReturnType<typeof createMockContext>;
  let caller: ReturnType<typeof webhooksRouter.createCaller>;

  beforeEach(() => {
    ctx = createMockContext();
    caller = webhooksRouter.createCaller(ctx as never);
  });

  describe("role gating", () => {
    it.each(["VIEWER", "ACCOUNTANT"] as const)("%s cannot list or create webhooks", async (role) => {
      const c = webhooksRouter.createCaller(createMockContext({ userRole: role }) as never);
      await expect(c.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        c.create({ url: "https://public.example.com/h", events: ["invoice.sent"] }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("create", () => {
    beforeEach(() => {
      ctx.db.outboundWebhook.count.mockResolvedValue(0);
      ctx.db.outboundWebhook.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "wh_1",
        url: data.url,
        description: data.description,
        events: data.events,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));
    });

    it("stores the secret encrypted, scoped to the org, and returns it once", async () => {
      const res = await caller.create({ url: "https://public.example.com/hook", events: ["invoice.sent", "*"] });
      const data = ctx.db.outboundWebhook.create.mock.calls[0][0].data;
      expect(data.organizationId).toBe("test-org-123");
      expect(data.actingUserId).toBe("test-user-456");
      expect(data.events).toHaveLength(7);
      expect(data.secretEncrypted).not.toContain(res.secret);
      expect(decryptString(data.secretEncrypted)).toBe(res.secret);
      expect(res.webhook).not.toHaveProperty("secretEncrypted");
      // The create select never asks for the secret.
      expect(ctx.db.outboundWebhook.create.mock.calls[0][0].select).not.toHaveProperty("secretEncrypted");
    });

    it.each([
      "http://public.example.com/hook",
      "https://localhost/hook",
      "https://169.254.169.254/latest/meta-data/",
      "https://public.example.com:8080/hook",
      "https://rebind.example.com/hook",
    ])("refuses %s", async (url) => {
      await expect(caller.create({ url, events: ["invoice.sent"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(ctx.db.outboundWebhook.create).not.toHaveBeenCalled();
    });

    it("refuses unknown events", async () => {
      await expect(
        caller.create({ url: "https://public.example.com/hook", events: ["invoice.sent", "everything.ever"] }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("caps webhooks per org", async () => {
      ctx.db.outboundWebhook.count.mockResolvedValue(10);
      await expect(
        caller.create({ url: "https://public.example.com/hook", events: ["invoice.sent"] }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
  });

  describe("tenant isolation", () => {
    it("update, delete, rollSecret, sendTest and deliveries 404 for another org's webhook", async () => {
      ctx.db.outboundWebhook.findFirst.mockResolvedValue(null);
      const calls = [
        () => caller.update({ id: "wh_other", isActive: false }),
        () => caller.delete({ id: "wh_other" }),
        () => caller.rollSecret({ id: "wh_other" }),
        () => caller.sendTest({ id: "wh_other" }),
        () => caller.deliveries({ webhookId: "wh_other" }),
      ];
      for (const call of calls) {
        await expect(call()).rejects.toBeInstanceOf(TRPCError);
      }
      for (const c of ctx.db.outboundWebhook.findFirst.mock.calls) {
        expect(c[0].where.organizationId).toBe("test-org-123");
      }
      expect(ctx.db.outboundWebhook.update).not.toHaveBeenCalled();
      expect(ctx.db.outboundWebhook.delete).not.toHaveBeenCalled();
    });

    it("redeliver 404s for another org's delivery", async () => {
      ctx.db.outboundWebhookDelivery.findFirst.mockResolvedValue(null);
      await expect(caller.redeliver({ deliveryId: "del_other" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(ctx.db.outboundWebhookDelivery.findFirst.mock.calls[0][0].where).toEqual({
        id: "del_other",
        organizationId: "test-org-123",
      });
      expect(dispatchDeliveries).not.toHaveBeenCalled();
    });

    it("deliveries are read scoped to both the webhook and the org", async () => {
      ctx.db.outboundWebhook.findFirst.mockResolvedValue({ id: "wh_1" });
      await caller.deliveries({ webhookId: "wh_1" });
      expect(ctx.db.outboundWebhookDelivery.findMany.mock.calls[0][0].where).toEqual({
        webhookId: "wh_1",
        organizationId: "test-org-123",
      });
    });
  });

  describe("update", () => {
    it("re-validates a changed URL and makes the webhook act for the saver", async () => {
      ctx.db.outboundWebhook.findFirst.mockResolvedValue({ id: "wh_1" });
      ctx.db.outboundWebhook.update.mockResolvedValue({ id: "wh_1", url: "https://public.example.com/new" });
      await caller.update({ id: "wh_1", url: "https://public.example.com/new" });
      const args = ctx.db.outboundWebhook.update.mock.calls[0][0];
      expect(args.where).toEqual({ id: "wh_1", organizationId: "test-org-123" });
      expect(args.data.actingUserId).toBe("test-user-456");
      await expect(caller.update({ id: "wh_1", url: "https://rebind.example.com/x" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    });
  });

  describe("manual sends", () => {
    it("rate-limits test sends per org", async () => {
      const ctx2 = createMockContext({ orgId: "org-rate-limit" });
      ctx2.db.outboundWebhook.findFirst.mockResolvedValue({ id: "wh_1", organizationId: "org-rate-limit", isActive: true });
      ctx2.db.outboundWebhookDelivery.create.mockResolvedValue({ id: "del_1" });
      const caller2 = webhooksRouter.createCaller(ctx2 as never);
      for (let i = 0; i < 20; i++) {
        await expect(caller2.sendTest({ id: "wh_1" })).resolves.toMatchObject({ ok: true });
      }
      await expect(caller2.sendTest({ id: "wh_1" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    });
  });

  describe("rollSecret", () => {
    it("returns a new secret and stores only its ciphertext", async () => {
      ctx.db.outboundWebhook.findFirst.mockResolvedValue({ id: "wh_1", url: "https://public.example.com/h" });
      const { secret } = await caller.rollSecret({ id: "wh_1" });
      const stored = ctx.db.outboundWebhook.update.mock.calls[0][0].data.secretEncrypted;
      expect(stored).not.toContain(secret);
      expect(decryptString(stored)).toBe(secret);
    });
  });
});
