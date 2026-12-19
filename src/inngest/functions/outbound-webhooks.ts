import { inngest } from "../client";
import { db } from "@/server/db";
import type { WebhookEventName } from "@/lib/webhook-events";
import {
  INVOICE_LIFECYCLE_EVENTS,
  WEBHOOK_DELIVER_TRIGGER,
  WEBHOOK_EVENT_TRIGGER,
  WEBHOOK_MAX_RETRIES,
  attemptWebhookDelivery,
  deliveryEvents,
  fanOutWebhookEvent,
  pruneOldDeliveries,
  type WebhookEventInput,
} from "@/server/services/outbound-webhooks";

/**
 * Outbound webhook fan-out.
 *
 * Listens to the explicit `webhooks/event` trigger (client changes, invoice
 * creation) and to the app's existing invoice lifecycle events, so sends,
 * portal views and payments reach webhooks from every path that already
 * fires them (manual, Stripe webhook, autopay, reconciliation, ...).
 */
export const fanOutOutboundWebhooks = inngest.createFunction(
  {
    id: "outbound-webhooks-fan-out",
    name: "Outbound Webhooks: Fan Out",
    triggers: [
      { event: WEBHOOK_EVENT_TRIGGER },
      { event: "invoice/sent" },
      { event: "invoice/viewed" },
      { event: "invoice/payment.received" },
    ],
  },
  async ({ event, step }) => {
    let input: WebhookEventInput | null = null;

    const lifecycle = INVOICE_LIFECYCLE_EVENTS[event.name];
    if (lifecycle) {
      const { invoiceId } = event.data as { invoiceId?: string };
      if (!invoiceId) return { delivered: 0, reason: "no_invoice" };
      const invoice = await db.invoice.findUnique({
        where: { id: invoiceId },
        select: { id: true, organizationId: true },
      });
      if (!invoice) return { delivered: 0, reason: "invoice_not_found" };
      input = {
        organizationId: invoice.organizationId,
        event: lifecycle,
        objectId: invoice.id,
        userId: null,
      };
    } else {
      const data = event.data as WebhookEventInput & { event: WebhookEventName };
      if (!data?.organizationId || !data.event || !data.objectId) {
        return { delivered: 0, reason: "bad_event" };
      }
      input = data;
    }

    // Derive the event id from the triggering event so a retried fan-out
    // reuses it: receivers dedupe on LWD-Event-Id.
    const eventId = event.id ? `evt_${event.id.replace(/[^A-Za-z0-9]/g, "")}` : undefined;
    const fanInput: WebhookEventInput = { ...input, eventId };
    const refs = await step.run("create-deliveries", () => fanOutWebhookEvent(db, fanInput));
    if (refs.length > 0) {
      await step.sendEvent("dispatch-deliveries", deliveryEvents(refs));
    }
    return { delivered: refs.length };
  },
);

/**
 * Delivers one webhook. A failed attempt throws so Inngest retries it with
 * backoff; the last attempt marks the delivery FAILED instead of throwing.
 */
export const deliverOutboundWebhook = inngest.createFunction(
  {
    id: "outbound-webhooks-deliver",
    name: "Outbound Webhooks: Deliver",
    retries: WEBHOOK_MAX_RETRIES,
    // At most a few requests at a time to any one endpoint, so a bulk send
    // doesn't hit a receiver with hundreds of parallel posts.
    concurrency: { key: "event.data.webhookId", limit: 3 },
    triggers: [{ event: WEBHOOK_DELIVER_TRIGGER }],
  },
  async ({ event, attempt }) => {
    const { deliveryId } = event.data as { deliveryId?: string };
    if (!deliveryId) return { status: "skipped" };

    const { done, result } = await attemptWebhookDelivery(db, deliveryId, {
      finalAttempt: attempt >= WEBHOOK_MAX_RETRIES,
    });
    if (!done) {
      throw new Error(`Webhook delivery ${deliveryId} failed: ${result?.error ?? "unknown"}`);
    }
    return { status: result?.ok ? "succeeded" : "finished" };
  },
);

/** Daily: delete finished deliveries older than the retention window. */
export const pruneOutboundWebhookDeliveries = inngest.createFunction(
  {
    id: "outbound-webhooks-prune",
    name: "Outbound Webhooks: Prune Delivery Log",
    triggers: [{ cron: "30 3 * * *" }], // daily 03:30 UTC
  },
  async () => {
    const deleted = await pruneOldDeliveries(db);
    return { deleted };
  },
);
