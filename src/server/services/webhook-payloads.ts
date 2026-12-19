import type { Prisma } from "@/generated/prisma";
import { invoiceOutstanding } from "./invoice-outstanding";

/**
 * What a webhook's `data` holds for each object type.
 *
 * Allowlists, never spreads: a webhook sends data to a third party (Zapier,
 * Make, ...), so only fields an integration plausibly needs go out. Left out
 * on purpose: portal tokens (they grant document access), passphrase hashes,
 * Stripe ids, signature data, internal notes, tax ids and credit settings.
 */

export const WEBHOOK_INVOICE_SELECT = {
  id: true,
  number: true,
  type: true,
  status: true,
  date: true,
  dueDate: true,
  lastSent: true,
  lastViewed: true,
  subtotal: true,
  discountTotal: true,
  taxTotal: true,
  total: true,
  creditApplied: true,
  retainerApplied: true,
  creditNotesReceived: { select: { amount: true } },
  projectId: true,
  organizationId: true,
  createdAt: true,
  updatedAt: true,
  currency: { select: { code: true } },
  client: { select: { id: true, name: true, email: true } },
  payments: {
    select: { amount: true, method: true, paidAt: true },
    orderBy: { paidAt: "desc" },
  },
} satisfies Prisma.InvoiceSelect;

export type WebhookInvoiceRow = Prisma.InvoiceGetPayload<{ select: typeof WEBHOOK_INVOICE_SELECT }>;

export const WEBHOOK_CLIENT_SELECT = {
  id: true,
  name: true,
  email: true,
  phone: true,
  address: true,
  city: true,
  state: true,
  zip: true,
  country: true,
  tags: true,
  isArchived: true,
  organizationId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ClientSelect;

export type WebhookClientRow = Prisma.ClientGetPayload<{ select: typeof WEBHOOK_CLIENT_SELECT }>;

type DecimalLike = { toNumber(): number };

function money(value: DecimalLike | number): string {
  const n = typeof value === "number" ? value : value.toNumber();
  return n.toFixed(2);
}

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

export function serializeInvoiceForWebhook(inv: WebhookInvoiceRow) {
  const paid = inv.payments.reduce((sum, p) => sum + p.amount.toNumber(), 0);
  // Same balance the pay paths charge: credit notes and retainer drawdowns
  // count, and the "credit" payment twin of creditApplied isn't counted twice.
  const balance = invoiceOutstanding(inv);
  const latest = inv.payments[0];
  return {
    id: inv.id,
    number: inv.number,
    type: inv.type,
    status: inv.status,
    date: iso(inv.date),
    dueDate: iso(inv.dueDate),
    currency: inv.currency.code,
    subtotal: money(inv.subtotal),
    discountTotal: money(inv.discountTotal),
    taxTotal: money(inv.taxTotal),
    total: money(inv.total),
    creditApplied: money(inv.creditApplied),
    amountPaid: money(paid),
    balanceDue: money(balance),
    lastSentAt: iso(inv.lastSent),
    lastViewedAt: iso(inv.lastViewed),
    latestPayment: latest
      ? { amount: money(latest.amount), method: latest.method, paidAt: iso(latest.paidAt) }
      : null,
    client: { id: inv.client.id, name: inv.client.name, email: inv.client.email },
    projectId: inv.projectId,
    createdAt: iso(inv.createdAt),
    updatedAt: iso(inv.updatedAt),
  };
}

export function serializeClientForWebhook(c: WebhookClientRow) {
  return {
    id: c.id,
    name: c.name,
    email: c.email,
    phone: c.phone,
    address: c.address,
    city: c.city,
    state: c.state,
    zip: c.zip,
    country: c.country,
    tags: c.tags,
    isArchived: c.isArchived,
    createdAt: iso(c.createdAt),
    updatedAt: iso(c.updatedAt),
  };
}

/** Sample `data` for the test event: fictional, so no real record leaves. */
export function sampleWebhookData() {
  return {
    message: "This is a test event from LWD Invoices. Your webhook is set up correctly.",
  };
}
