import type { Prisma } from "@/generated/prisma";
import {
  WEBHOOK_CLIENT_SELECT,
  WEBHOOK_INVOICE_SELECT,
  serializeInvoiceForWebhook,
} from "@/server/services/webhook-payloads";

/**
 * What a service key gets back. Allowlists, never spreads: like webhooks,
 * these answers go to another app. Left out on purpose: portal links and
 * tokens, passphrase and key hashes, tax ids, client notes, credit settings,
 * Stripe ids and signature data. (Personal tokens keep the older answers.)
 */

const externalRefs = {
  select: { source: true, externalId: true },
  orderBy: [{ createdAt: "asc" }, { id: "asc" }],
} satisfies Prisma.Client$externalRefsArgs;

export const V1_CLIENT_SELECT = {
  ...WEBHOOK_CLIENT_SELECT,
  ccEmails: true,
  externalRefs,
} satisfies Prisma.ClientSelect;

export const V1_PROJECT_SELECT = {
  id: true,
  name: true,
  description: true,
  status: true,
  clientId: true,
  currency: { select: { code: true } },
  dueDate: true,
  rate: true,
  projectedHours: true,
  isFlatRate: true,
  createdAt: true,
  updatedAt: true,
  externalRefs,
} satisfies Prisma.ProjectSelect;

export const V1_INVOICE_SELECT = {
  ...WEBHOOK_INVOICE_SELECT,
  notes: true,
  isArchived: true,
  externalRefs,
} satisfies Prisma.InvoiceSelect;

export const V1_INVOICE_WITH_LINES_SELECT = {
  ...V1_INVOICE_SELECT,
  lines: {
    select: {
      id: true,
      name: true,
      description: true,
      qty: true,
      rate: true,
      subtotal: true,
      taxTotal: true,
      total: true,
      taxes: { select: { taxId: true } },
    },
    orderBy: { sort: "asc" },
  },
} satisfies Prisma.InvoiceSelect;

type ClientRow = Prisma.ClientGetPayload<{ select: typeof V1_CLIENT_SELECT }>;
type ProjectRow = Prisma.ProjectGetPayload<{ select: typeof V1_PROJECT_SELECT }>;
type InvoiceRow = Prisma.InvoiceGetPayload<{ select: typeof V1_INVOICE_SELECT }>;
type InvoiceWithLinesRow = Prisma.InvoiceGetPayload<{ select: typeof V1_INVOICE_WITH_LINES_SELECT }>;

function day(value: Date | null): string | null {
  return value ? value.toISOString().slice(0, 10) : null;
}

/** Two decimals, or more where a screen saved a finer rate. */
function decimalText(value: Prisma.Decimal): string {
  return value.decimalPlaces() > 2 ? value.toFixed() : value.toFixed(2);
}

function refs(rows: { source: string; externalId: string }[]) {
  const all = rows.map((r) => ({ source: r.source, id: r.externalId }));
  return { external_ref: all[0] ?? null, external_refs: all };
}

export function serializeClient(c: ClientRow) {
  return {
    id: c.id,
    name: c.name,
    email: c.email,
    cc_emails: c.ccEmails,
    phone: c.phone,
    address: c.address,
    city: c.city,
    state: c.state,
    zip: c.zip,
    country: c.country,
    tags: c.tags,
    is_archived: c.isArchived,
    ...refs(c.externalRefs),
    created_at: c.createdAt.toISOString(),
    updated_at: c.updatedAt.toISOString(),
  };
}

export function serializeProject(p: ProjectRow) {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    status: p.status,
    client_id: p.clientId,
    currency: p.currency.code,
    due_date: day(p.dueDate),
    rate: decimalText(p.rate),
    projected_hours: String(p.projectedHours),
    is_flat_rate: p.isFlatRate,
    ...refs(p.externalRefs),
    created_at: p.createdAt.toISOString(),
    updated_at: p.updatedAt.toISOString(),
  };
}

export function serializeInvoice(inv: InvoiceRow) {
  // Amounts come from the webhook serializer, so both report the same balance.
  const amounts = serializeInvoiceForWebhook(inv);
  return {
    id: inv.id,
    number: inv.number,
    type: inv.type,
    status: inv.status,
    client_id: inv.client.id,
    project_id: inv.projectId,
    currency: inv.currency.code,
    date: day(inv.date),
    due_date: day(inv.dueDate),
    notes: inv.notes,
    subtotal: amounts.subtotal,
    discount_total: amounts.discountTotal,
    tax_total: amounts.taxTotal,
    total: amounts.total,
    amount_paid: amounts.amountPaid,
    balance_due: amounts.balanceDue,
    sent_at: amounts.lastSentAt,
    is_archived: inv.isArchived,
    ...refs(inv.externalRefs),
    created_at: inv.createdAt.toISOString(),
    updated_at: inv.updatedAt.toISOString(),
  };
}

export function serializeInvoiceWithLines(inv: InvoiceWithLinesRow) {
  return {
    ...serializeInvoice(inv),
    lines: inv.lines.map((l) => ({
      id: l.id,
      name: l.name,
      description: l.description,
      qty: l.qty.toFixed(),
      rate: decimalText(l.rate),
      subtotal: l.subtotal.toFixed(2),
      tax_total: l.taxTotal.toFixed(2),
      total: l.total.toFixed(2),
      tax_ids: l.taxes.map((t) => t.taxId),
    })),
  };
}
