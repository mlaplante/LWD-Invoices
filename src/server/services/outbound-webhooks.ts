import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma";
import {
  WEBHOOK_TEST_EVENT,
  isWebhookEventName,
  webhookObjectFor,
  type WebhookEventName,
} from "@/lib/webhook-events";
import { decryptString } from "./encryption";
import { postWebhook, signWebhookBody, type WebhookHttpResult } from "./webhook-http";
import type { Resolver } from "./webhook-url-guard";
import {
  WEBHOOK_CLIENT_SELECT,
  WEBHOOK_INVOICE_SELECT,
  sampleWebhookData,
  serializeClientForWebhook,
  serializeInvoiceForWebhook,
} from "./webhook-payloads";

/**
 * Outbound webhooks: fan-out and delivery.
 *
 *   emitWebhookEvent()      called by routers/services after a change; cheap
 *                           no-op when the org has no active webhook.
 *   fanOutWebhookEvent()    (Inngest) builds the payload once, creates one
 *                           delivery row per subscribed webhook.
 *   attemptWebhookDelivery()(Inngest, retried) signs and POSTs one delivery.
 *
 * Everything that reaches the network is built here from an allowlist
 * (webhook-payloads.ts) and sent through the SSRF guard (webhook-http.ts).
 */

type Db = PrismaClient | Prisma.TransactionClient;

export const WEBHOOK_EVENT_TRIGGER = "webhooks/event";
export const WEBHOOK_DELIVER_TRIGGER = "webhooks/deliver";

/** Retries after the first attempt; Inngest spaces them with backoff. */
export const WEBHOOK_MAX_RETRIES = 7;
export const DELIVERY_LOG_LIMIT = 50;

export interface WebhookEventInput {
  organizationId: string;
  event: WebhookEventName;
  objectId: string;
  /** Supabase id of the person who made the change; null for system changes. */
  userId?: string | null;
  /**
   * Snapshot for events whose record no longer exists (deletes). When
   * omitted, fan-out loads the record fresh by id.
   */
  data?: Record<string, unknown> | null;
  occurredAt?: string;
  /**
   * Stable id for the event. Fan-out derives it from the triggering Inngest
   * event, so a retried fan-out reuses it and receivers can dedupe.
   */
  eventId?: string;
}

export interface WebhookPayload {
  id: string;
  name: string;
  object: string;
  object_id: string;
  user_id: string | null;
  created_at: string;
  data: Record<string, unknown> | null;
}

type InngestSender = {
  send: (payload: { name: string; data: Record<string, unknown> } | { name: string; data: Record<string, unknown> }[]) => Promise<unknown>;
};

async function getInngest(): Promise<InngestSender> {
  const { inngest } = await import("@/inngest/client");
  return inngest as unknown as InngestSender;
}

/**
 * Queue a webhook event. Never throws: a webhook problem must not fail the
 * change that caused it.
 */
export async function emitWebhookEvent(
  db: Db,
  input: WebhookEventInput,
  sender?: InngestSender,
): Promise<void> {
  try {
    const active = await db.outboundWebhook.count({
      where: { organizationId: input.organizationId, isActive: true, events: { has: input.event } },
    });
    if (active === 0) return;
    const client = sender ?? (await getInngest());
    await client.send({
      name: WEBHOOK_EVENT_TRIGGER,
      data: {
        ...input,
        userId: input.userId ?? null,
        data: input.data ?? null,
        occurredAt: input.occurredAt ?? new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error("[webhooks] failed to queue event", input.event, err);
  }
}

/** Maps the app's existing invoice lifecycle events onto webhook events. */
export const INVOICE_LIFECYCLE_EVENTS: Record<string, WebhookEventName> = {
  "invoice/sent": "invoice.sent",
  "invoice/viewed": "invoice.viewed",
  "invoice/payment.received": "payment.received",
};

/**
 * True when the person a webhook acts for is still an active OWNER or ADMIN
 * of the org. A webhook keeps sending only while they could still see what
 * it sends; an offboarded admin's endpoint goes quiet.
 */
export async function webhookActorIsAuthorized(
  db: Db,
  actingUserId: string,
  organizationId: string,
): Promise<boolean> {
  const user = await db.user.findFirst({
    where: { supabaseId: actingUserId, isActive: true },
    select: { memberships: { where: { organizationId }, select: { role: true } } },
  });
  const role = user?.memberships[0]?.role;
  return role === "OWNER" || role === "ADMIN";
}

async function loadEventData(
  db: Db,
  organizationId: string,
  event: WebhookEventName,
  objectId: string,
): Promise<Record<string, unknown> | null> {
  if (webhookObjectFor(event) === "invoice") {
    const inv = await db.invoice.findFirst({
      where: { id: objectId, organizationId },
      select: WEBHOOK_INVOICE_SELECT,
    });
    return inv ? serializeInvoiceForWebhook(inv) : null;
  }
  const client = await db.client.findFirst({
    where: { id: objectId, organizationId },
    select: WEBHOOK_CLIENT_SELECT,
  });
  return client ? serializeClientForWebhook(client) : null;
}

export function buildWebhookPayload(args: {
  eventId?: string;
  name: string;
  object: string;
  objectId: string;
  userId: string | null;
  occurredAt: string;
  data: Record<string, unknown> | null;
}): WebhookPayload {
  return {
    id: args.eventId ?? `evt_${randomUUID().replace(/-/g, "")}`,
    name: args.name,
    object: args.object,
    object_id: args.objectId,
    user_id: args.userId,
    created_at: args.occurredAt,
    data: args.data,
  };
}

/**
 * Creates one PENDING delivery per active webhook subscribed to the event
 * and returns them for the caller to dispatch.
 */
export async function fanOutWebhookEvent(db: Db, input: WebhookEventInput): Promise<DeliveryRef[]> {
  if (!isWebhookEventName(input.event)) return [];

  const webhooks = await db.outboundWebhook.findMany({
    where: { organizationId: input.organizationId, isActive: true, events: { has: input.event } },
    select: { id: true, actingUserId: true },
  });
  if (webhooks.length === 0) return [];

  const authorized: string[] = [];
  const checked = new Map<string, boolean>();
  for (const w of webhooks) {
    let ok = checked.get(w.actingUserId);
    if (ok === undefined) {
      ok = await webhookActorIsAuthorized(db, w.actingUserId, input.organizationId);
      checked.set(w.actingUserId, ok);
    }
    if (ok) authorized.push(w.id);
  }
  if (authorized.length === 0) return [];

  const isDelete = input.event.endsWith(".deleted");
  const data = isDelete
    ? (input.data ?? null)
    : await loadEventData(db, input.organizationId, input.event, input.objectId);
  // The record vanished between the change and fan-out (e.g. created then
  // deleted); its own delete event covers it.
  if (!isDelete && data === null) return [];

  const payload = buildWebhookPayload({
    eventId: input.eventId,
    name: input.event,
    object: webhookObjectFor(input.event),
    objectId: input.objectId,
    userId: input.userId ?? null,
    occurredAt: input.occurredAt ?? new Date().toISOString(),
    data,
  });

  const refs: DeliveryRef[] = [];
  for (const webhookId of authorized) {
    const row = await db.outboundWebhookDelivery.create({
      data: {
        webhookId,
        organizationId: input.organizationId,
        eventId: payload.id,
        eventName: payload.name,
        payload: payload as unknown as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    refs.push({ id: row.id, webhookId });
  }
  return refs;
}

export type DeliveryRef = { id: string; webhookId: string };

/** Inngest events that deliver the given rows (webhookId keys concurrency). */
export function deliveryEvents(refs: DeliveryRef[]) {
  return refs.map((r) => ({ name: WEBHOOK_DELIVER_TRIGGER, data: { deliveryId: r.id, webhookId: r.webhookId } }));
}

export async function dispatchDeliveries(refs: DeliveryRef[], sender?: InngestSender): Promise<void> {
  if (refs.length === 0) return;
  const client = sender ?? (await getInngest());
  await client.send(deliveryEvents(refs));
}

/** Deliveries older than this are deleted by the daily cleanup. */
export const DELIVERY_RETENTION_DAYS = 30;

export async function pruneOldDeliveries(db: Db, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - DELIVERY_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const res = await db.outboundWebhookDelivery.deleteMany({
    where: { createdAt: { lt: cutoff }, status: { not: "PENDING" } },
  });
  return res.count;
}

export interface AttemptOptions {
  /** When true, a failed attempt marks the delivery FAILED (no more retries). */
  finalAttempt: boolean;
  resolver?: Resolver;
  now?: () => Date;
}

/**
 * Signs and POSTs one delivery, recording the outcome on its row.
 * Returns true when it succeeded or needs no more attempts.
 */
export async function attemptWebhookDelivery(
  db: Db,
  deliveryId: string,
  opts: AttemptOptions,
): Promise<{ done: boolean; result: WebhookHttpResult | null }> {
  const delivery = await db.outboundWebhookDelivery.findUnique({
    where: { id: deliveryId },
    select: {
      id: true,
      status: true,
      payload: true,
      eventId: true,
      eventName: true,
      organizationId: true,
      webhook: {
        select: { url: true, secretEncrypted: true, isActive: true, organizationId: true, actingUserId: true },
      },
    },
  });
  if (!delivery || delivery.status !== "PENDING") return { done: true, result: null };

  const now = opts.now ?? (() => new Date());
  const stop = async (error: string) => {
    await db.outboundWebhookDelivery.update({
      where: { id: delivery.id },
      data: { status: "FAILED", error, lastAttemptAt: now() },
    });
    return { done: true, result: null };
  };

  // Defence in depth: the delivery must belong to its webhook's org.
  if (delivery.webhook.organizationId !== delivery.organizationId) {
    return stop("Delivery does not match its webhook.");
  }
  if (!delivery.webhook.isActive) return stop("The webhook is turned off.");
  if (
    delivery.eventName !== WEBHOOK_TEST_EVENT &&
    !(await webhookActorIsAuthorized(db, delivery.webhook.actingUserId, delivery.organizationId))
  ) {
    return stop("The person this webhook acts for is no longer an owner or admin. Save the webhook again to resume.");
  }

  let secret: string;
  try {
    secret = decryptString(delivery.webhook.secretEncrypted);
  } catch {
    return stop("The signing secret could not be read. Roll the secret to fix it.");
  }

  const body = JSON.stringify(delivery.payload);
  const timestamp = Math.floor(now().getTime() / 1000);
  const result = await postWebhook({
    url: delivery.webhook.url,
    body,
    resolver: opts.resolver,
    headers: {
      "LWD-Signature": signWebhookBody(secret, body, timestamp),
      "LWD-Event": delivery.eventName,
      "LWD-Event-Id": delivery.eventId,
      "LWD-Delivery": delivery.id,
    },
  });

  const status = result.ok ? "SUCCEEDED" : opts.finalAttempt ? "FAILED" : "PENDING";
  await db.outboundWebhookDelivery.update({
    where: { id: delivery.id },
    data: {
      status,
      attempts: { increment: 1 },
      lastAttemptAt: now(),
      responseStatus: result.status,
      responseBody: result.body,
      error: result.error,
      deliveredAt: result.ok ? now() : null,
    },
  });
  return { done: result.ok || opts.finalAttempt, result };
}

/** Creates a test delivery for one webhook (not subscribable; always allowed). */
export async function createTestDelivery(
  db: Db,
  webhook: { id: string; organizationId: string },
  userId: string,
): Promise<string> {
  const payload = buildWebhookPayload({
    name: WEBHOOK_TEST_EVENT,
    object: "webhook",
    objectId: webhook.id,
    userId,
    occurredAt: new Date().toISOString(),
    data: sampleWebhookData(),
  });
  const row = await db.outboundWebhookDelivery.create({
    data: {
      webhookId: webhook.id,
      organizationId: webhook.organizationId,
      eventId: payload.id,
      eventName: payload.name,
      payload: payload as unknown as Prisma.InputJsonValue,
    },
    select: { id: true },
  });
  return row.id;
}
