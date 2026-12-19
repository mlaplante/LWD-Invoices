import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, requireRole } from "../trpc";
import { logAudit } from "../services/audit";
import { encryptString } from "../services/encryption";
import { generateWebhookSecret } from "../services/webhook-http";
import {
  BlockedAddressError,
  MAX_WEBHOOK_URL_LENGTH,
  checkWebhookUrl,
  resolvePublicAddresses,
} from "../services/webhook-url-guard";
import {
  DELIVERY_LOG_LIMIT,
  attemptWebhookDelivery,
  createTestDelivery,
  dispatchDeliveries,
} from "../services/outbound-webhooks";
import { MAX_WEBHOOKS_PER_ORG, normalizeWebhookEvents } from "@/lib/webhook-events";
import type { Prisma } from "@/generated/prisma";
import { createRateLimiter } from "@/lib/rate-limit";

// Test sends and redeliveries make outbound requests on demand; cap them per
// org so the buttons can't be used to hammer a URL.
const manualSendLimiter = createRateLimiter({ limit: 20, windowMs: 60_000 });

function assertManualSendAllowed(orgId: string) {
  if (manualSendLimiter.isLimited(`webhook-manual:${orgId}`)) {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many test sends. Try again in a minute." });
  }
}

/**
 * Settings → Webhooks. Owners and admins only: a webhook sends invoice and
 * client data to a URL of their choosing. Every query is scoped by
 * ctx.orgId, and secrets never leave the server except in the create /
 * rollSecret responses, once.
 */

const PUBLIC_SELECT = {
  id: true,
  url: true,
  description: true,
  events: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.OutboundWebhookSelect;

const urlInput = z.string().trim().min(1).max(MAX_WEBHOOK_URL_LENGTH);
const eventsInput = z.array(z.string().trim().max(64)).min(1).max(50);
const descriptionInput = z.string().trim().max(200).optional();

async function validateUrl(raw: string): Promise<string> {
  const checked = checkWebhookUrl(raw);
  if (!checked.ok) throw new TRPCError({ code: "BAD_REQUEST", message: checked.error });
  try {
    await resolvePublicAddresses(checked.url.hostname);
  } catch (err) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: err instanceof BlockedAddressError ? err.message : "The URL could not be checked.",
    });
  }
  return checked.url.toString();
}

function validateEvents(raw: string[]): string[] {
  const { events, unknown } = normalizeWebhookEvents(raw);
  if (unknown.length > 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `Unknown events: ${unknown.slice(0, 5).join(", ")}` });
  }
  if (events.length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Choose at least one event." });
  }
  return events;
}

const admin = requireRole("OWNER", "ADMIN");

export const webhooksRouter = router({
  list: admin.query(async ({ ctx }) => {
    const webhooks = await ctx.db.outboundWebhook.findMany({
      where: { organizationId: ctx.orgId },
      select: {
        ...PUBLIC_SELECT,
        deliveries: {
          select: { status: true, createdAt: true },
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
      orderBy: { createdAt: "asc" },
    });
    return webhooks.map(({ deliveries, ...w }) => ({ ...w, lastDelivery: deliveries[0] ?? null }));
  }),

  create: admin
    .input(z.object({ url: urlInput, events: eventsInput, description: descriptionInput }))
    .mutation(async ({ ctx, input }) => {
      const count = await ctx.db.outboundWebhook.count({ where: { organizationId: ctx.orgId } });
      if (count >= MAX_WEBHOOKS_PER_ORG) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `You can have up to ${MAX_WEBHOOKS_PER_ORG} webhooks.`,
        });
      }
      const url = await validateUrl(input.url);
      const events = validateEvents(input.events);
      const secret = generateWebhookSecret();
      const created = await ctx.db.outboundWebhook.create({
        data: {
          url,
          events,
          description: input.description || null,
          secretEncrypted: encryptString(secret),
          actingUserId: ctx.userId,
          organizationId: ctx.orgId,
        },
        select: PUBLIC_SELECT,
      });
      await logAudit({
        action: "CREATED",
        entityType: "OutboundWebhook",
        entityId: created.id,
        entityLabel: new URL(url).host,
        userId: ctx.userId,
        organizationId: ctx.orgId,
      }).catch(() => {});
      // The plaintext secret is returned this once and never again.
      return { webhook: created, secret };
    }),

  update: admin
    .input(
      z.object({
        id: z.string(),
        url: urlInput.optional(),
        events: eventsInput.optional(),
        description: descriptionInput,
        isActive: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.db.outboundWebhook.findFirst({
        where: { id: input.id, organizationId: ctx.orgId },
        select: { id: true },
      });
      if (!existing) throw new TRPCError({ code: "NOT_FOUND" });

      const data: Prisma.OutboundWebhookUpdateInput = {
        // Saving makes the webhook act for the person who saved it.
        actingUserId: ctx.userId,
      };
      if (input.url !== undefined) data.url = await validateUrl(input.url);
      if (input.events !== undefined) data.events = validateEvents(input.events);
      if (input.description !== undefined) data.description = input.description || null;
      if (input.isActive !== undefined) data.isActive = input.isActive;

      const updated = await ctx.db.outboundWebhook.update({
        where: { id: existing.id, organizationId: ctx.orgId },
        data,
        select: PUBLIC_SELECT,
      });
      await logAudit({
        action: "UPDATED",
        entityType: "OutboundWebhook",
        entityId: updated.id,
        entityLabel: new URL(updated.url).host,
        userId: ctx.userId,
        organizationId: ctx.orgId,
      }).catch(() => {});
      return updated;
    }),

  delete: admin.input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
    const existing = await ctx.db.outboundWebhook.findFirst({
      where: { id: input.id, organizationId: ctx.orgId },
      select: { id: true, url: true },
    });
    if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
    await ctx.db.outboundWebhook.delete({ where: { id: existing.id, organizationId: ctx.orgId } });
    await logAudit({
      action: "DELETED",
      entityType: "OutboundWebhook",
      entityId: existing.id,
      entityLabel: new URL(existing.url).host,
      userId: ctx.userId,
      organizationId: ctx.orgId,
    }).catch(() => {});
    return { id: existing.id };
  }),

  rollSecret: admin.input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
    const existing = await ctx.db.outboundWebhook.findFirst({
      where: { id: input.id, organizationId: ctx.orgId },
      select: { id: true, url: true },
    });
    if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
    const secret = generateWebhookSecret();
    await ctx.db.outboundWebhook.update({
      where: { id: existing.id, organizationId: ctx.orgId },
      data: { secretEncrypted: encryptString(secret), actingUserId: ctx.userId },
    });
    await logAudit({
      action: "UPDATED",
      entityType: "OutboundWebhook",
      entityId: existing.id,
      entityLabel: `${new URL(existing.url).host} signing secret rolled`,
      userId: ctx.userId,
      organizationId: ctx.orgId,
    }).catch(() => {});
    return { secret };
  }),

  /** Sends a `webhook.test` event now and reports what the URL answered. */
  sendTest: admin.input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
    const webhook = await ctx.db.outboundWebhook.findFirst({
      where: { id: input.id, organizationId: ctx.orgId },
      select: { id: true, organizationId: true, isActive: true },
    });
    if (!webhook) throw new TRPCError({ code: "NOT_FOUND" });
    if (!webhook.isActive) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Turn the webhook on to send a test." });
    }
    assertManualSendAllowed(ctx.orgId);
    const deliveryId = await createTestDelivery(ctx.db, webhook, ctx.userId);
    const { result } = await attemptWebhookDelivery(ctx.db, deliveryId, { finalAttempt: true });
    return {
      ok: result?.ok ?? false,
      status: result?.status ?? null,
      error: result?.error ?? null,
    };
  }),

  deliveries: admin.input(z.object({ webhookId: z.string() })).query(async ({ ctx, input }) => {
    const webhook = await ctx.db.outboundWebhook.findFirst({
      where: { id: input.webhookId, organizationId: ctx.orgId },
      select: { id: true },
    });
    if (!webhook) throw new TRPCError({ code: "NOT_FOUND" });
    return ctx.db.outboundWebhookDelivery.findMany({
      where: { webhookId: webhook.id, organizationId: ctx.orgId },
      select: {
        id: true,
        eventId: true,
        eventName: true,
        status: true,
        attempts: true,
        responseStatus: true,
        responseBody: true,
        error: true,
        payload: true,
        lastAttemptAt: true,
        deliveredAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
      take: DELIVERY_LOG_LIMIT,
    });
  }),

  /** Sends a past delivery's event again, with the same event id and body. */
  redeliver: admin.input(z.object({ deliveryId: z.string() })).mutation(async ({ ctx, input }) => {
    const original = await ctx.db.outboundWebhookDelivery.findFirst({
      where: { id: input.deliveryId, organizationId: ctx.orgId },
      select: {
        webhookId: true,
        eventId: true,
        eventName: true,
        payload: true,
        webhook: { select: { isActive: true, organizationId: true } },
      },
    });
    if (!original || original.webhook.organizationId !== ctx.orgId) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    if (!original.webhook.isActive) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Turn the webhook on to redeliver." });
    }
    assertManualSendAllowed(ctx.orgId);
    const copy = await ctx.db.outboundWebhookDelivery.create({
      data: {
        webhookId: original.webhookId,
        organizationId: ctx.orgId,
        eventId: original.eventId,
        eventName: original.eventName,
        payload: original.payload as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    await dispatchDeliveries([{ id: copy.id, webhookId: original.webhookId }]);
    return { id: copy.id };
  }),
});
