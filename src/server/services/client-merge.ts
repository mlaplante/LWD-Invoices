import { TRPCError } from "@trpc/server";
import type { Prisma } from "@/generated/prisma";
import { normalizeTags } from "./client-csv";

/**
 * Merge two clients of one organization: every record of the duplicate
 * moves to the client you keep, then the duplicate is deleted.
 *
 * Runs inside one interactive transaction (the caller's `tx`), so a failure
 * part-way leaves both clients exactly as they were.
 *
 * What moves: invoices and estimates (and with them recurring templates,
 * payments, credit notes), projects, hours retainers, tickets, check-ins,
 * disputes, inbound emails, the dollar retainer and its history, saved
 * payment methods where Stripe allows it, and email opt-outs.
 *
 * What the kept client keeps: its own name, portal link, passphrase, Stripe
 * customer, auto-charge and credit-hold settings. Contact details it lacks
 * are filled from the duplicate; credit balances add up; CC emails and tags
 * are combined.
 */

export const MAX_MERGED_CC_EMAILS = 10;

const MERGE_CLIENT_SELECT = {
  id: true,
  name: true,
  email: true,
  ccEmails: true,
  phone: true,
  address: true,
  city: true,
  state: true,
  zip: true,
  country: true,
  taxId: true,
  tags: true,
  notes: true,
  stripeCustomerId: true,
  creditBalance: true,
} satisfies Prisma.ClientSelect;

export type MergeClientRow = Prisma.ClientGetPayload<{ select: typeof MERGE_CLIENT_SELECT }>;

function blank(v: string | null | undefined): boolean {
  return v === null || v === undefined || v.trim() === "";
}

/**
 * The field changes to the kept client. Pure, so the rules can be tested
 * without a database.
 */
export function planMergedClientFields(keep: MergeClientRow, merge: MergeClientRow) {
  const data: {
    email?: string | null;
    phone?: string | null;
    taxId?: string | null;
    address?: string | null;
    city?: string | null;
    state?: string | null;
    zip?: string | null;
    country?: string | null;
    notes?: string | null;
    ccEmails: string[];
    tags: string[];
    stripeCustomerId?: string | null;
  } = { ccEmails: [], tags: [] };

  if (blank(keep.email) && !blank(merge.email)) data.email = merge.email;
  if (blank(keep.phone) && !blank(merge.phone)) data.phone = merge.phone;
  if (blank(keep.taxId) && !blank(merge.taxId)) data.taxId = merge.taxId;

  // Copy the address as one block, never field by field, so the kept client
  // can't end up with a city from one record and a street from the other.
  const addressFields = ["address", "city", "state", "zip", "country"] as const;
  if (addressFields.every((f) => blank(keep[f])) && addressFields.some((f) => !blank(merge[f]))) {
    for (const f of addressFields) data[f] = merge[f];
  }

  if (!blank(merge.notes)) {
    data.notes = blank(keep.notes)
      ? merge.notes
      : `${keep.notes}\n\n(Merged from ${merge.name}:)\n${merge.notes}`;
  }

  const primary = (data.email ?? keep.email ?? "").toLowerCase();
  const seen = new Set<string>(primary ? [primary] : []);
  for (const raw of [...keep.ccEmails, ...merge.ccEmails, ...(blank(merge.email) ? [] : [merge.email as string])]) {
    const addr = raw.trim();
    const key = addr.toLowerCase();
    if (!addr || seen.has(key)) continue;
    seen.add(key);
    data.ccEmails.push(addr);
    if (data.ccEmails.length >= MAX_MERGED_CC_EMAILS) break;
  }

  data.tags = normalizeTags([...keep.tags, ...merge.tags]);

  if (!keep.stripeCustomerId && merge.stripeCustomerId) {
    data.stripeCustomerId = merge.stripeCustomerId;
  }
  return data;
}

/**
 * Saved cards and bank accounts live on a Stripe customer. They can follow
 * the merge only when the kept client ends up on the same Stripe customer.
 */
export function savedMethodsCanMove(
  keep: Pick<MergeClientRow, "stripeCustomerId">,
  merge: Pick<MergeClientRow, "stripeCustomerId">,
): boolean {
  return !keep.stripeCustomerId || !merge.stripeCustomerId || keep.stripeCustomerId === merge.stripeCustomerId;
}

export interface MergeResult {
  keptClientId: string;
  mergedClientId: string;
  mergedClientName: string;
  moved: {
    invoices: number;
    projects: number;
    hoursRetainers: number;
    tickets: number;
    checkIns: number;
    disputes: number;
    inboundEmails: number;
    savedPaymentMethods: number;
  };
  /** Saved payment methods dropped because they belong to another Stripe customer. */
  savedPaymentMethodsRemoved: number;
  retainerMerged: boolean;
}

export async function mergeClients(
  tx: Prisma.TransactionClient,
  args: { organizationId: string; keepClientId: string; mergeClientId: string },
): Promise<MergeResult> {
  const { organizationId, keepClientId, mergeClientId } = args;
  if (keepClientId === mergeClientId) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Pick two different clients." });
  }

  const [keep, merge] = await Promise.all([
    tx.client.findFirst({ where: { id: keepClientId, organizationId }, select: MERGE_CLIENT_SELECT }),
    tx.client.findFirst({ where: { id: mergeClientId, organizationId }, select: MERGE_CLIENT_SELECT }),
  ]);
  if (!keep || !merge) throw new TRPCError({ code: "NOT_FOUND", message: "Client not found." });

  const scope = { clientId: merge.id, organizationId };
  const to = { clientId: keep.id };

  const [invoices, projects, hoursRetainers, tickets, checkIns, disputes, inboundEmails] = await Promise.all([
    tx.invoice.updateMany({ where: scope, data: to }),
    tx.project.updateMany({ where: scope, data: to }),
    tx.hoursRetainer.updateMany({ where: scope, data: to }),
    tx.ticket.updateMany({ where: scope, data: to }),
    tx.clientCheckIn.updateMany({ where: scope, data: to }),
    tx.dispute.updateMany({ where: scope, data: to }),
    tx.inboundEmail.updateMany({ where: scope, data: to }),
  ]);

  // Saved payment methods: move when Stripe allows, otherwise drop the
  // local record (the card stays on the duplicate's Stripe customer).
  let savedMoved = 0;
  let savedRemoved = 0;
  if (savedMethodsCanMove(keep, merge)) {
    savedMoved = (await tx.savedPaymentMethod.updateMany({ where: scope, data: to })).count;
  } else {
    savedRemoved = (await tx.savedPaymentMethod.deleteMany({ where: scope })).count;
  }

  // Dollar retainer: one per client. Move it, or fold its balance and
  // history into the kept client's.
  let retainerMerged = false;
  const [keepRetainer, mergeRetainer] = await Promise.all([
    tx.retainer.findFirst({ where: { clientId: keep.id, organizationId }, select: { id: true } }),
    tx.retainer.findFirst({ where: { clientId: merge.id, organizationId }, select: { id: true, balance: true } }),
  ]);
  if (mergeRetainer) {
    if (keepRetainer) {
      await tx.retainerTransaction.updateMany({
        where: { retainerId: mergeRetainer.id },
        data: { retainerId: keepRetainer.id },
      });
      await tx.retainer.update({
        where: { id: keepRetainer.id },
        data: { balance: { increment: mergeRetainer.balance } },
      });
      await tx.retainer.delete({ where: { id: mergeRetainer.id } });
    } else {
      await tx.retainer.update({ where: { id: mergeRetainer.id }, data: to });
    }
    retainerMerged = true;
  }

  // Email opt-outs: the stricter choice wins, so a client who unsubscribed
  // under either record stays unsubscribed.
  const [keepPrefs, mergePrefs] = await Promise.all([
    tx.clientEmailPreference.findMany({ where: { clientId: keep.id, organizationId }, select: { id: true, kind: true, enabled: true } }),
    tx.clientEmailPreference.findMany({ where: { clientId: merge.id, organizationId }, select: { id: true, kind: true, enabled: true } }),
  ]);
  for (const pref of mergePrefs) {
    const existing = keepPrefs.find((p) => p.kind === pref.kind);
    if (existing) {
      if (existing.enabled && !pref.enabled) {
        await tx.clientEmailPreference.update({ where: { id: existing.id }, data: { enabled: false } });
      }
      await tx.clientEmailPreference.delete({ where: { id: pref.id } });
    } else {
      await tx.clientEmailPreference.update({ where: { id: pref.id }, data: to });
    }
  }

  // The duplicate's portal sign-ins end with it.
  await tx.clientPortalSession.deleteMany({ where: { clientId: merge.id } });

  await tx.client.update({
    where: { id: keep.id, organizationId },
    data: {
      ...planMergedClientFields(keep, merge),
      creditBalance: { increment: merge.creditBalance },
    },
  });
  await tx.client.delete({ where: { id: merge.id, organizationId } });

  return {
    keptClientId: keep.id,
    mergedClientId: merge.id,
    mergedClientName: merge.name,
    moved: {
      invoices: invoices.count,
      projects: projects.count,
      hoursRetainers: hoursRetainers.count,
      tickets: tickets.count,
      checkIns: checkIns.count,
      disputes: disputes.count,
      inboundEmails: inboundEmails.count,
      savedPaymentMethods: savedMoved,
    },
    savedPaymentMethodsRemoved: savedRemoved,
    retainerMerged,
  };
}
