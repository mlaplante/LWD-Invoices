import {
  InvoiceStatus,
  InvoiceType,
  type LineType,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma";
import { TRPCError } from "@trpc/server";
import { generatePortalToken } from "@/lib/portal-session";
import { assertInOrg } from "../lib/get-for-org";
import { detailInvoiceInclude } from "../lib/invoice-includes";
import { getOrgTaxMap } from "../lib/tax-helpers";
import { logAudit, type ChangeActor } from "./audit";
import { generateInvoiceNumber } from "./invoice-numbering";
import {
  resolveInvoiceTax,
  type ResolvedInvoice,
  type ResolverLineInput,
} from "./invoice-tax-resolver";
import { emitWebhookEvent } from "./outbound-webhooks";

/**
 * Creating and editing invoices, shared by the invoice screens (tRPC) and the
 * write API (/api/v1/invoices), so totals, tax, numbering, audit entries and
 * webhooks can't drift apart.
 *
 * Both paths work in two steps. `prepare…` runs before the transaction: it
 * checks that the referenced records belong to the org and computes tax (Stripe
 * Tax may make an external call, which must not hold a transaction open).
 * `insert…`/`update…` then write inside the caller's transaction.
 *
 * What stays with the screens, on purpose: applying client credit (it can mark
 * an invoice PAID) and payment schedules.
 */

type Db = PrismaClient | Prisma.TransactionClient;

export interface InvoiceLineFields {
  sort: number;
  lineType: LineType;
  name: string;
  description?: string;
  qty: number;
  rate: number;
  period?: number;
  discount: number;
  discountIsPercentage: boolean;
  sourceTable?: string;
  sourceId?: string;
  taxIds: string[];
}

type DiscountType = "percentage" | "fixed" | null;

export interface NewInvoiceFields {
  type: InvoiceType;
  date: Date;
  dueDate?: Date;
  currencyId: string;
  exchangeRate: number;
  simpleAmount?: number;
  notes?: string;
  clientId: string;
  projectId?: string | null;
  lines: InvoiceLineFields[];
  reminderDaysOverride?: number[];
  reminderSequenceId?: string | null;
  discountType?: DiscountType;
  discountAmount?: number;
  discountDescription?: string;
}

const TAX_ORG_SELECT = {
  id: true,
  stripeTaxEnabled: true,
  addressLine1: true,
  addressLine2: true,
  city: true,
  state: true,
  postalCode: true,
  country: true,
} as const satisfies Prisma.OrganizationSelect;

export type TaxOrg = Prisma.OrganizationGetPayload<{ select: typeof TAX_ORG_SELECT }>;

export async function loadTaxOrg(db: Db, organizationId: string): Promise<TaxOrg> {
  const org = await db.organization.findFirst({
    where: { id: organizationId },
    select: TAX_ORG_SELECT,
  });
  if (!org) throw new TRPCError({ code: "NOT_FOUND" });
  return org;
}

export function toResolverLine(line: InvoiceLineFields): ResolverLineInput {
  return {
    reference: String(line.sort),
    qty: line.qty,
    rate: line.rate,
    period: line.period,
    lineType: line.lineType,
    discount: line.discount,
    discountIsPercentage: line.discountIsPercentage,
    taxIds: line.taxIds,
  };
}

function lineRows(lines: InvoiceLineFields[], resolved: ResolvedInvoice) {
  return lines.map((line, i) => {
    const r = resolved.lines[i];
    return {
      sort: line.sort,
      lineType: line.lineType,
      name: line.name,
      description: line.description,
      qty: line.qty,
      rate: line.rate,
      period: line.period,
      discount: line.discount,
      discountIsPercentage: line.discountIsPercentage,
      sourceTable: line.sourceTable,
      sourceId: line.sourceId,
      subtotal: r.subtotal,
      taxTotal: r.taxTotal,
      total: r.total,
      taxes: { create: r.legacyTaxBreakdown },
      stripeTaxBreakdown: { create: r.stripeTaxBreakdown },
    };
  });
}

function totalColumns(resolved: ResolvedInvoice) {
  return {
    subtotal: resolved.invoice.subtotal,
    discountTotal: resolved.invoice.discountTotal,
    taxTotal: resolved.invoice.taxTotal,
    total: resolved.invoice.total,
    stripeTaxCalculationId: resolved.invoice.stripeTaxCalculationId,
  };
}

/** Checks a new invoice's references and works out its tax and totals. */
export async function prepareNewInvoice(db: Db, organizationId: string, input: NewInvoiceFields) {
  const org = await db.organization.findFirst({
    where: { id: organizationId },
    select: {
      ...TAX_ORG_SELECT,
      earlyPayDiscountEnabled: true,
      earlyPayDiscountPercent: true,
      earlyPayDiscountDays: true,
    },
  });
  if (!org) throw new TRPCError({ code: "NOT_FOUND" });

  // Snapshot the org's early-pay offer onto payable invoice types so a
  // later settings change never rewrites terms already sent to a client.
  const earlyPaySnapshot =
    org.earlyPayDiscountEnabled &&
    org.earlyPayDiscountPercent.toNumber() > 0 &&
    (input.type === InvoiceType.SIMPLE || input.type === InvoiceType.DETAILED)
      ? {
          earlyPayDiscountPercent: org.earlyPayDiscountPercent,
          earlyPayDiscountDays: org.earlyPayDiscountDays,
        }
      : {};

  // The new invoice carries organizationId, but that does not verify the
  // referenced client is in this tenant. Check it before any client-scoped
  // read/write (tax resolution, credit-balance application).
  await assertInOrg(db.client, input.clientId, organizationId, { entityName: "Client" });
  if (input.projectId) {
    await assertInOrg(db.project, input.projectId, organizationId, { entityName: "Project" });
  }
  if (input.reminderSequenceId) {
    await assertInOrg(db.reminderSequence, input.reminderSequenceId, organizationId, { entityName: "Reminder sequence" });
  }

  const taxMap = await getOrgTaxMap(db as unknown as PrismaClient, organizationId);

  const resolved = await resolveInvoiceTax({
    db: db as unknown as PrismaClient,
    org,
    clientId: input.clientId,
    currencyId: input.currencyId,
    lines: input.lines.map(toResolverLine),
    discountType: input.discountType ?? null,
    discountAmount: input.discountAmount ?? 0,
    taxMap,
  });

  return { earlyPaySnapshot, resolved };
}

/** Claims the next number and saves the invoice, always as a DRAFT. */
export async function insertDraftInvoice(
  tx: Prisma.TransactionClient,
  organizationId: string,
  input: NewInvoiceFields,
  prepared: Awaited<ReturnType<typeof prepareNewInvoice>>,
) {
  const number = await generateInvoiceNumber(tx as unknown as PrismaClient, organizationId);

  return tx.invoice.create({
    data: {
      number,
      type: input.type,
      status: InvoiceStatus.DRAFT,
      date: input.date,
      dueDate: input.dueDate,
      currencyId: input.currencyId,
      exchangeRate: input.exchangeRate,
      simpleAmount: input.simpleAmount,
      notes: input.notes,
      clientId: input.clientId,
      projectId: input.projectId ?? null,
      organizationId,
      portalToken: generatePortalToken(),
      reminderDaysOverride: input.reminderDaysOverride ?? [],
      ...prepared.earlyPaySnapshot,
      discountType: input.discountType ?? null,
      discountAmount: input.discountAmount ?? 0,
      discountDescription: input.discountDescription ?? null,
      ...totalColumns(prepared.resolved),
      lines: { create: lineRows(input.lines, prepared.resolved) },
    },
    include: detailInvoiceInclude,
  });
}

export interface InvoiceChange {
  /** Replaces every line; totals are then recomputed. */
  lines?: InvoiceLineFields[];
  /** Saved only together with `lines`: leaving them out then clears the discount. */
  discountType?: DiscountType;
  discountAmount?: number;
  discountDescription?: string | null;
  /** Any other invoice columns to set. */
  fields: Prisma.InvoiceUncheckedUpdateInput & {
    clientId?: string;
    currencyId?: string;
    projectId?: string | null;
    reminderSequenceId?: string | null;
  };
}

/**
 * Checks a change's references and, when lines are replaced, works out the new
 * tax and totals (null otherwise). The caller has already checked that the
 * invoice belongs to the org and may be edited.
 */
export async function prepareInvoiceChange(
  db: Db,
  org: TaxOrg,
  id: string,
  change: InvoiceChange,
): Promise<ResolvedInvoice | null> {
  const { fields, lines } = change;
  // Re-pointing an invoice at a client from another tenant would leak that
  // client into tax resolution and the persisted row; verify ownership.
  if (fields.clientId !== undefined) {
    await assertInOrg(db.client, fields.clientId, org.id, { entityName: "Client" });
  }
  // Same for the other caller-supplied foreign keys create() validates.
  if (fields.projectId) {
    await assertInOrg(db.project, fields.projectId, org.id, { entityName: "Project" });
  }
  if (fields.reminderSequenceId) {
    await assertInOrg(db.reminderSequence, fields.reminderSequenceId, org.id, { entityName: "Reminder sequence" });
  }

  const taxMap = await getOrgTaxMap(db as unknown as PrismaClient, org.id);
  if (lines === undefined) return null;

  const currencyId = fields.currencyId
    ?? (await db.invoice.findUniqueOrThrow({
      where: { id, organizationId: org.id },
      select: { currencyId: true },
    })).currencyId;
  return resolveInvoiceTax({
    db: db as unknown as PrismaClient,
    org,
    clientId: fields.clientId
      ?? (await db.invoice.findUniqueOrThrow({
        where: { id, organizationId: org.id },
        select: { clientId: true },
      })).clientId,
    currencyId,
    lines: lines.map(toResolverLine),
    discountType: change.discountType ?? null,
    discountAmount: change.discountAmount ?? 0,
    taxMap,
  });
}

/** Saves a prepared change inside the caller's transaction. */
export async function updateInvoiceRow(
  tx: Prisma.TransactionClient,
  organizationId: string,
  id: string,
  change: InvoiceChange,
  resolved: ResolvedInvoice | null,
) {
  if (change.lines === undefined || !resolved) {
    return tx.invoice.update({
      where: { id, organizationId },
      data: change.fields,
      include: detailInvoiceInclude,
    });
  }

  await tx.invoiceLine.deleteMany({
    where: { invoiceId: id, invoice: { organizationId } },
  });
  return tx.invoice.update({
    where: { id, organizationId },
    data: {
      ...change.fields,
      discountType: change.discountType ?? null,
      discountAmount: change.discountAmount ?? 0,
      discountDescription: change.discountDescription ?? null,
      ...totalColumns(resolved),
      lines: { create: lineRows(change.lines, resolved) },
    },
    include: detailInvoiceInclude,
  });
}

/**
 * Audit entry for a saved invoice, and the outbound webhook for a new one.
 * Call after commit; never throws.
 */
export async function announceInvoiceChange(
  db: Db,
  args: {
    action: "CREATED" | "UPDATED";
    invoice: { id: string; number: string };
    organizationId: string;
    actor: ChangeActor;
  },
): Promise<void> {
  const { action, invoice, organizationId, actor } = args;
  await logAudit({
    action,
    entityType: "Invoice",
    entityId: invoice.id,
    entityLabel: invoice.number,
    organizationId,
    ...actor,
  }).catch(() => {}); // non-critical, don't fail the mutation

  if (action === "CREATED") {
    await emitWebhookEvent(db, {
      organizationId,
      event: "invoice.created",
      objectId: invoice.id,
      userId: actor.userId,
    });
  }
}
