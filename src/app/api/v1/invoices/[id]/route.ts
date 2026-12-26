import { NextRequest, NextResponse } from "next/server";
import { db } from "@/server/db";
import { InvoiceStatus, InvoiceType, type Prisma } from "@/generated/prisma";
import {
  announceInvoiceChange,
  loadTaxOrg,
  prepareInvoiceChange,
  updateInvoiceRow,
  type InvoiceChange,
} from "@/server/services/invoice-write";
import { withV1Auth } from "../../auth";
import { ApiError, errorResponse } from "../../errors";
import { jsonWithETag } from "../../etag";
import { invoiceLineFields } from "../../invoice-fields";
import { refuseUnknownTaxes } from "../../references";
import { API_INVOICE_TYPES, invoiceUpdateSchema } from "../../schemas";
import { V1_INVOICE_WITH_LINES_SELECT, serializeInvoiceWithLines } from "../../serializers";
import { notFound, patchRecord, readBody, refuseStale, withV1Write } from "../../write";

type Params = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  return withV1Auth(
    req,
    async ({ orgId, apiKey }) => {
      const { id } = await params;

      if (apiKey) {
        const invoice = await db.invoice.findFirst({
          where: { id, organizationId: orgId },
          select: V1_INVOICE_WITH_LINES_SELECT,
        });
        if (!invoice) throw notFound();
        return jsonWithETag(req, { data: serializeInvoiceWithLines(invoice) });
      }

      const invoice = await db.invoice.findFirst({
        where: { id, organizationId: orgId },
        include: {
          // Explicit select: the full Client row carries portalToken,
          // portalPassphraseHash, the reset-token hash, emailPreferencesToken
          // and stripeCustomerId — credentials that must never leave the server.
          client: {
            select: {
              id: true,
              name: true,
              email: true,
              phone: true,
              address: true,
              city: true,
              state: true,
              zip: true,
              country: true,
              taxId: true,
            },
          },
          currency: true,
          lines: { include: { taxes: { include: { tax: true } } } },
          payments: true,
          partialPayments: true,
        },
      });

      if (!invoice) return errorResponse(404, "not_found", "Not found");
      return jsonWithETag(req, { data: invoice });
    },
    { scope: "invoices:read" },
  );
}

const EDIT_CHECK_SELECT = {
  type: true,
  status: true,
  isArchived: true,
  scheduledSendAt: true,
  recurringInvoice: { select: { id: true } },
  discountType: true,
  discountAmount: true,
  discountDescription: true,
  updatedAt: true,
} satisfies Prisma.InvoiceSelect;

type EditCheckRow = Prisma.InvoiceGetPayload<{ select: typeof EDIT_CHECK_SELECT }>;

/**
 * Only a plain draft can be changed. A scheduled draft or a recurring template
 * goes to the client later without another look, so an app may not change what
 * a person already lined up.
 */
function refuseUneditable(invoice: EditCheckRow, seen: Date): void {
  if (invoice.status !== InvoiceStatus.DRAFT) {
    throw new ApiError(409, "not_a_draft", "Only a draft can be changed");
  }
  const apiType = (API_INVOICE_TYPES as readonly InvoiceType[]).includes(invoice.type);
  if (!apiType || invoice.isArchived || invoice.scheduledSendAt || invoice.recurringInvoice) {
    throw new ApiError(
      409,
      "draft_locked",
      "This draft is scheduled, recurring, archived, or not an invoice. Change it in LWD Invoices.",
    );
  }
  refuseStale(invoice.updatedAt, seen);
}

/** Replaces the lines, dates or notes of a draft. */
export async function PATCH(req: NextRequest, { params }: Params): Promise<NextResponse> {
  return withV1Write(req, "invoices:write", async (ctx) => {
    const { id } = await params;
    const { body } = await readBody(req, invoiceUpdateSchema);
    const { orgId } = ctx;
    const where = { id, organizationId: orgId };

    const invoice = await db.invoice.findFirst({ where, select: EDIT_CHECK_SELECT });
    if (!invoice) throw notFound();
    refuseUneditable(invoice, body.updated_at);
    if (body.lines) await refuseUnknownTaxes(db, orgId, body.lines);

    const change: InvoiceChange = {
      lines: body.lines && invoiceLineFields(body.lines),
      // Replacing lines saves the discount again, so carry over the one it has.
      discountType: invoice.discountType as InvoiceChange["discountType"],
      discountAmount: invoice.discountAmount.toNumber(),
      discountDescription: invoice.discountDescription,
      fields: { date: body.date, dueDate: body.due_date, notes: body.notes },
    };
    const resolved = await prepareInvoiceChange(db, await loadTaxOrg(db, orgId), id, change);

    return patchRecord(async (tx) => {
      // Checked again under a lock: it may have been sent or edited meanwhile.
      await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${id} AND "organizationId" = ${orgId} FOR UPDATE`;
      const current = await tx.invoice.findFirst({ where, select: EDIT_CHECK_SELECT });
      if (!current) throw notFound();
      refuseUneditable(current, body.updated_at);

      await updateInvoiceRow(tx, orgId, id, change, resolved);
      const saved = await tx.invoice.findUniqueOrThrow({ where, select: V1_INVOICE_WITH_LINES_SELECT });
      return {
        data: serializeInvoiceWithLines(saved),
        announce: () =>
          announceInvoiceChange(db, { action: "UPDATED", invoice: saved, organizationId: orgId, actor: ctx.actor }),
      };
    });
  });
}
