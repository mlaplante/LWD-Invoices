import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { ExternalRefType, InvoiceStatus, type Prisma } from "@/generated/prisma";
import {
  announceInvoiceChange,
  insertDraftInvoice,
  prepareNewInvoice,
  type NewInvoiceFields,
} from "@/server/services/invoice-write";
import { withV1Auth, paginationParams } from "../auth";
import { ApiError, errorResponse, toErrorResponse } from "../errors";
import { jsonWithETag } from "../etag";
import { addDays, invoiceLineFields, todayIn } from "../invoice-fields";
import { externalRefFilter } from "../lookup";
import { refuseUnknownTaxes, resolveCurrency } from "../references";
import { invoiceCreateSchema } from "../schemas";
import {
  V1_INVOICE_SELECT,
  V1_INVOICE_WITH_LINES_SELECT,
  serializeInvoice,
  serializeInvoiceWithLines,
} from "../serializers";
import { createOnce, linkExternalRef, readBody, withV1Write } from "../write";

export async function GET(req: NextRequest) {
  return withV1Auth(
    req,
    async ({ orgId, apiKey }) => {
      const { skip, take, page } = paginationParams(req);
      const statusParam = req.nextUrl.searchParams.get("status");
      const status =
        statusParam && Object.values(InvoiceStatus).includes(statusParam as InvoiceStatus)
          ? (statusParam as InvoiceStatus)
          : null;
      if (statusParam && !status) return errorResponse(400, "invalid_request", "Invalid status value");

      let where: Prisma.InvoiceWhereInput;
      try {
        const byRef = externalRefFilter(req, orgId);
        where = {
          organizationId: orgId,
          ...(status ? { status } : {}),
          // Finding one invoice by its reference includes an archived one.
          ...(byRef ?? { isArchived: false }),
        };
      } catch (err) {
        return toErrorResponse(err);
      }
      const paging = { where, skip, take, orderBy: { createdAt: "desc" } } as const;

      if (apiKey) {
        const invoices = await db.invoice.findMany({ ...paging, select: V1_INVOICE_SELECT });
        return jsonWithETag(req, { data: invoices.map(serializeInvoice), page });
      }
      const invoices = await db.invoice.findMany({
        ...paging,
        include: { client: { select: { id: true, name: true, email: true } }, currency: true },
      });
      return jsonWithETag(req, { data: invoices, page });
    },
    { scope: "invoices:read" },
  );
}

/** Always makes a DRAFT. The schema has no status, credit or payment field to say otherwise. */
export async function POST(req: NextRequest) {
  return withV1Write(req, "invoices:write", async (ctx) => {
    const { body, raw } = await readBody(req, invoiceCreateSchema);
    const { orgId } = ctx;

    return createOnce(req, ctx, raw, {
      externalRef: body.external_ref && { type: ExternalRefType.INVOICE, ref: body.external_ref },
      prepare: async () => {
        const [client, project, org] = await Promise.all([
          db.client.findFirst({
            where: { id: body.client_id, organizationId: orgId },
            select: { id: true, defaultPaymentTermsDays: true },
          }),
          body.project_id
            ? db.project.findFirst({
                where: { id: body.project_id, organizationId: orgId },
                select: { id: true, clientId: true, currencyId: true },
              })
            : undefined,
          db.organization.findUniqueOrThrow({
            where: { id: orgId },
            select: { timeZone: true, defaultPaymentTermsDays: true },
          }),
        ]);
        if (!client) throw new ApiError(404, "client_not_found", "Client not found");
        if (project === null) throw new ApiError(404, "project_not_found", "Project not found");
        if (project && project.clientId !== client.id) {
          throw new ApiError(400, "project_client_mismatch", "The project belongs to another client");
        }
        await refuseUnknownTaxes(db, orgId, body.lines);

        const date = body.date ?? todayIn(org.timeZone);
        const termsDays = client.defaultPaymentTermsDays ?? org.defaultPaymentTermsDays;
        const input: NewInvoiceFields = {
          type: body.type,
          clientId: client.id,
          projectId: project?.id ?? null,
          currencyId:
            project && !body.currency ? project.currencyId : await resolveCurrency(db, orgId, body.currency),
          exchangeRate: 1,
          date,
          // Left out means the client's terms, as on screen; null means none.
          dueDate: body.due_date === undefined ? addDays(date, termsDays) : (body.due_date ?? undefined),
          notes: body.notes ?? undefined,
          lines: invoiceLineFields(body.lines),
        };
        return { input, prepared: await prepareNewInvoice(db, orgId, input) };
      },
      create: async (tx, { input, prepared }) => {
        const created = await insertDraftInvoice(tx, orgId, input, prepared);
        await linkExternalRef(tx, orgId, ExternalRefType.INVOICE, created.id, body.external_ref);
        const invoice = await tx.invoice.findUniqueOrThrow({
          where: { id: created.id, organizationId: orgId },
          select: V1_INVOICE_WITH_LINES_SELECT,
        });
        return {
          data: serializeInvoiceWithLines(invoice),
          announce: () =>
            announceInvoiceChange(db, { action: "CREATED", invoice, organizationId: orgId, actor: ctx.actor }),
        };
      },
    });
  });
}
