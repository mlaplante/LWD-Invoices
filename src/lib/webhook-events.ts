/**
 * Outbound webhook event catalog (Settings → Webhooks).
 *
 * Plain data shared by the server (fan-out, router validation) and the
 * settings UI. Event names are `<object>.<action>`; adding an event here makes
 * it subscribable, but nothing sends it until a caller emits it through
 * `emitWebhookEvent` (src/server/services/outbound-webhooks.ts).
 */

export const WEBHOOK_EVENTS = [
  {
    name: "invoice.created",
    object: "invoice",
    label: "Invoice created",
    description: "A new invoice or estimate is saved.",
  },
  {
    name: "invoice.sent",
    object: "invoice",
    label: "Invoice sent",
    description: "An invoice is emailed to the client.",
  },
  {
    name: "invoice.viewed",
    object: "invoice",
    label: "Invoice viewed",
    description: "The client opens the invoice in the portal.",
  },
  {
    name: "payment.received",
    object: "invoice",
    label: "Payment received",
    description: "A payment is recorded against an invoice, online or by hand.",
  },
  {
    name: "client.created",
    object: "client",
    label: "Client created",
    description: "A new client is added.",
  },
  {
    name: "client.updated",
    object: "client",
    label: "Client updated",
    description: "A client's details change, including after a merge.",
  },
  {
    name: "client.deleted",
    object: "client",
    label: "Client deleted",
    description: "A client is deleted, or merged into another client.",
  },
] as const;

export type WebhookEventName = (typeof WEBHOOK_EVENTS)[number]["name"];
export type WebhookObject = (typeof WEBHOOK_EVENTS)[number]["object"];

export const WEBHOOK_EVENT_NAMES: readonly WebhookEventName[] = WEBHOOK_EVENTS.map(
  (e) => e.name,
);

/** Sent by "Send test". Not subscribable: every webhook gets it when asked. */
export const WEBHOOK_TEST_EVENT = "webhook.test";

/** Cap on endpoints per organization. */
export const MAX_WEBHOOKS_PER_ORG = 10;

export function isWebhookEventName(name: string): name is WebhookEventName {
  return (WEBHOOK_EVENT_NAMES as readonly string[]).includes(name);
}

export function webhookObjectFor(name: WebhookEventName): WebhookObject {
  const found = WEBHOOK_EVENTS.find((e) => e.name === name);
  // The type guarantees a match; the fallback only satisfies the compiler.
  return found ? found.object : "invoice";
}

/**
 * Normalises a subscription list: "*" means every event; unknown names are
 * returned separately so the caller can reject them. Output is deduplicated
 * and in catalog order.
 */
export function normalizeWebhookEvents(input: readonly string[]): {
  events: WebhookEventName[];
  unknown: string[];
} {
  const wanted = new Set<string>();
  const unknown: string[] = [];
  for (const raw of input) {
    const name = String(raw).trim();
    if (!name) continue;
    if (name === "*") {
      for (const e of WEBHOOK_EVENT_NAMES) wanted.add(e);
    } else if (isWebhookEventName(name)) {
      wanted.add(name);
    } else {
      unknown.push(name);
    }
  }
  return {
    events: WEBHOOK_EVENT_NAMES.filter((e) => wanted.has(e)),
    unknown,
  };
}
