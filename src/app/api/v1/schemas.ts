import { z } from "zod";
import { InvoiceType } from "@/generated/prisma";
import { MAX_TAGS_PER_CLIENT, MAX_TAG_LENGTH } from "@/server/services/client-csv";

/**
 * Request bodies of the write API. All strict: an unknown field is refused, so
 * a typo or a field the API doesn't take (credit, status, passphrase, …) is an
 * error instead of being quietly dropped.
 */

// Postgres can't store NUL in text.
const NO_NUL = /^[^\u0000]*$/;

const text = (max: number) => z.string().trim().max(max).regex(NO_NUL, "Contains a NUL character");
const requiredText = (max: number) => text(max).min(1);
const email = z.string().trim().max(254).pipe(z.email());
const id = z.string().min(1).max(100).regex(NO_NUL);

/** Money arrives as text, so no float rounds it on the way. */
const money = z
  .string()
  .regex(/^\d{1,9}(\.\d{1,2})?$/, 'Must be text with at most two decimals, like "1500.00"')
  .transform(Number);

const quantity = z
  .string()
  .regex(/^\d{1,6}(\.\d{1,2})?$/, 'Must be text with at most two decimals, like "1"')
  .transform(Number);

/** Saved as midnight UTC, as the invoice screens do. */
const day = z.iso.date().transform((s) => new Date(`${s}T00:00:00.000Z`));

const currency = z.string().regex(/^[A-Z]{3}$/, 'Must be a currency code like "USD"');

export const externalRefSource = z.string().regex(/^[a-z0-9_-]{1,40}$/);
export const externalRefId = z.string().regex(/^[\x21-\x7e]{1,200}$/);
const externalRef = z.strictObject({ source: externalRefSource, id: externalRefId });

const updatedAt = z.iso.datetime().transform((s) => new Date(s));

/** A PATCH must change something besides naming the version it saw. */
function changesSomething(body: object): boolean {
  return Object.keys(body).length > 1;
}
const NOTHING_TO_CHANGE = "Nothing to change";

const contactDetails = {
  phone: text(100).nullish(),
  address: text(500).nullish(),
  city: text(200).nullish(),
  state: text(200).nullish(),
  zip: text(40).nullish(),
  country: text(100).nullish(),
  // Same caps as the client form.
  cc_emails: z.array(email).max(10).optional(),
  tags: z.array(requiredText(MAX_TAG_LENGTH)).max(MAX_TAGS_PER_CLIENT).optional(),
};

export const clientCreateSchema = z.strictObject({
  name: requiredText(300),
  email: email.nullish(),
  ...contactDetails,
  external_ref: externalRef.optional(),
  allow_duplicate: z.boolean().default(false),
});

export const clientUpdateSchema = z
  .strictObject({
    updated_at: updatedAt,
    name: requiredText(300).optional(),
    email: email.nullish(),
    ...contactDetails,
  })
  .refine(changesSomething, NOTHING_TO_CHANGE);

export const projectCreateSchema = z.strictObject({
  client_id: id,
  name: requiredText(300),
  description: text(10_000).nullish(),
  currency: currency.optional(),
  due_date: day.nullish(),
  rate: money.default(0),
  projected_hours: quantity.default(0),
  is_flat_rate: z.boolean().default(false),
  template_id: id.optional(),
  external_ref: externalRef.optional(),
});

export const projectUpdateSchema = z
  .strictObject({
    updated_at: updatedAt,
    name: requiredText(300).optional(),
    description: text(10_000).nullish(),
    due_date: day.nullish(),
    rate: money.optional(),
    projected_hours: quantity.optional(),
  })
  .refine(changesSomething, NOTHING_TO_CHANGE);

const invoiceLine = z.strictObject({
  name: requiredText(500),
  description: text(5_000).nullish(),
  qty: quantity.refine((n) => n > 0, "Must be above 0").default(1),
  rate: money,
  tax_ids: z.array(id).max(10).default([]),
});

/** Keeps every total, tax included, inside the ten digits the columns hold. */
const MAX_LINES_TOTAL = 999_999_999.99;

const invoiceLines = z
  .array(invoiceLine)
  .min(1)
  .max(100)
  .refine((lines) => lines.reduce((sum, l) => sum + l.qty * l.rate, 0) <= MAX_LINES_TOTAL, "The total is too large");

/** The kinds of invoice the API may make and edit. Estimates and credit notes stay with the screens. */
export const API_INVOICE_TYPES = [
  InvoiceType.DETAILED,
  InvoiceType.SIMPLE,
  InvoiceType.DEPOSIT,
] as const;

export const invoiceCreateSchema = z.strictObject({
  type: z.enum(API_INVOICE_TYPES).default(InvoiceType.DETAILED),
  client_id: id,
  project_id: id.nullish(),
  currency: currency.optional(),
  date: day.optional(),
  due_date: day.nullish(),
  notes: text(10_000).nullish(),
  lines: invoiceLines,
  external_ref: externalRef.optional(),
});

export const invoiceUpdateSchema = z
  .strictObject({
    updated_at: updatedAt,
    date: day.optional(),
    due_date: day.nullish(),
    notes: text(10_000).nullish(),
    lines: invoiceLines.optional(),
  })
  .refine(changesSomething, NOTHING_TO_CHANGE);

export type ExternalRefInput = z.infer<typeof externalRef>;
export type InvoiceLineBody = z.infer<typeof invoiceLine>;
