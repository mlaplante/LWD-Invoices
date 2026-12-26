import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { ExternalRefType, type Prisma } from "@/generated/prisma";
import {
  announceClientChange,
  findClientIdsByEmail,
  insertClient,
  lockClientEmail,
} from "@/server/services/client-write";
import { normalizeTags } from "@/server/services/client-csv";
import { withV1Auth, paginationParams } from "../auth";
import { ApiError, toErrorResponse } from "../errors";
import { jsonWithETag } from "../etag";
import { emailFilter, externalRefFilter } from "../lookup";
import { clientCreateSchema } from "../schemas";
import { V1_CLIENT_SELECT, serializeClient } from "../serializers";
import { createOnce, linkExternalRef, readBody, withV1Write } from "../write";

const PERSONAL_SELECT = {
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
  notes: true,
  isArchived: true,
  createdAt: true,
  updatedAt: true,
  organizationId: true,
} satisfies Prisma.ClientSelect;

/** Clients to list, or null for "none can match". Finding one by email or reference includes archived clients. */
async function listFilter(req: NextRequest, orgId: string): Promise<Prisma.ClientWhereInput> {
  const byRef = externalRefFilter(req, orgId);
  const email = emailFilter(req);
  if (byRef && email) {
    throw new ApiError(400, "invalid_request", "Look up by email or by external_id, not both");
  }
  if (byRef) return { organizationId: orgId, ...byRef };
  if (email) return { organizationId: orgId, id: { in: await findClientIdsByEmail(db, orgId, email) } };
  return { organizationId: orgId, isArchived: false };
}

export async function GET(req: NextRequest) {
  return withV1Auth(
    req,
    async ({ orgId, apiKey }) => {
      const { skip, take, page } = paginationParams(req);
      let where: Prisma.ClientWhereInput;
      try {
        where = await listFilter(req, orgId);
      } catch (err) {
        return toErrorResponse(err);
      }
      const paging = { where, skip, take, orderBy: { name: "asc" } } as const;

      if (apiKey) {
        const clients = await db.client.findMany({ ...paging, select: V1_CLIENT_SELECT });
        return jsonWithETag(req, { data: clients.map(serializeClient), page });
      }
      const clients = await db.client.findMany({ ...paging, select: PERSONAL_SELECT });
      return jsonWithETag(req, { data: clients, page });
    },
    { scope: "clients:read" },
  );
}

export async function POST(req: NextRequest) {
  return withV1Write(req, "clients:write", async (ctx) => {
    const { body, raw } = await readBody(req, clientCreateSchema);
    const { orgId } = ctx;

    return createOnce(req, ctx, raw, {
      externalRef: body.external_ref && { type: ExternalRefType.CLIENT, ref: body.external_ref },
      prepare: async () => undefined,
      create: async (tx) => {
        if (body.email && !body.allow_duplicate) {
          await lockClientEmail(tx, orgId, body.email);
          const ids = await findClientIdsByEmail(tx, orgId, body.email);
          if (ids.length > 0) {
            const matches = await tx.client.findMany({
              where: { id: { in: ids }, organizationId: orgId },
              select: V1_CLIENT_SELECT,
              orderBy: { createdAt: "asc" },
            });
            throw new ApiError(409, "duplicate_email", "A client with this email is already on file", {
              matches: matches.map(serializeClient),
            });
          }
        }
        const created = await insertClient(tx, orgId, {
          name: body.name,
          email: body.email,
          ccEmails: body.cc_emails,
          phone: body.phone,
          address: body.address,
          city: body.city,
          state: body.state,
          zip: body.zip,
          country: body.country,
          tags: body.tags && normalizeTags(body.tags),
        });
        await linkExternalRef(tx, orgId, ExternalRefType.CLIENT, created.id, body.external_ref);
        const client = await tx.client.findUniqueOrThrow({
          where: { id: created.id, organizationId: orgId },
          select: V1_CLIENT_SELECT,
        });
        return {
          data: serializeClient(client),
          announce: () =>
            announceClientChange(db, { action: "CREATED", client, organizationId: orgId, actor: ctx.actor }),
        };
      },
    });
  });
}
