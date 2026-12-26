import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { ExternalRefType, ProjectStatus, type Prisma } from "@/generated/prisma";
import { announceProjectChange, insertProject } from "@/server/services/project-write";
import { withV1Auth, paginationParams } from "../auth";
import { ApiError, errorResponse, toErrorResponse } from "../errors";
import { jsonWithETag } from "../etag";
import { externalRefFilter } from "../lookup";
import { resolveCurrency } from "../references";
import { projectCreateSchema } from "../schemas";
import { V1_PROJECT_SELECT, serializeProject } from "../serializers";
import { createOnce, linkExternalRef, readBody, withV1Write } from "../write";

export async function GET(req: NextRequest) {
  return withV1Auth(
    req,
    async ({ orgId, apiKey }) => {
      const { skip, take, page } = paginationParams(req);
      const statusParam = req.nextUrl.searchParams.get("status");
      const status =
        statusParam && Object.values(ProjectStatus).includes(statusParam as ProjectStatus)
          ? (statusParam as ProjectStatus)
          : null;
      if (statusParam && !status) return errorResponse(400, "invalid_request", "Invalid status value");

      let where: Prisma.ProjectWhereInput;
      try {
        where = {
          organizationId: orgId,
          ...(status ? { status } : {}),
          ...externalRefFilter(req, orgId),
        };
      } catch (err) {
        return toErrorResponse(err);
      }
      const paging = { where, skip, take, orderBy: { createdAt: "desc" } } as const;

      if (apiKey) {
        const projects = await db.project.findMany({ ...paging, select: V1_PROJECT_SELECT });
        return jsonWithETag(req, { data: projects.map(serializeProject), page });
      }
      const projects = await db.project.findMany({
        ...paging,
        include: { client: { select: { id: true, name: true } } },
      });
      return jsonWithETag(req, { data: projects, page });
    },
    { scope: "projects:read" },
  );
}

export async function POST(req: NextRequest) {
  return withV1Write(req, "projects:write", async (ctx) => {
    const { body, raw } = await readBody(req, projectCreateSchema);
    const { orgId } = ctx;

    return createOnce(req, ctx, raw, {
      externalRef: body.external_ref && { type: ExternalRefType.PROJECT, ref: body.external_ref },
      prepare: async () => {
        const [client, currencyId, template] = await Promise.all([
          db.client.findFirst({ where: { id: body.client_id, organizationId: orgId }, select: { id: true } }),
          resolveCurrency(db, orgId, body.currency),
          body.template_id
            ? db.projectTemplate.findFirst({
                where: { id: body.template_id, organizationId: orgId },
                select: { id: true },
              })
            : undefined,
        ]);
        if (!client) throw new ApiError(404, "client_not_found", "Client not found");
        // The screens skip an unknown template; an app should hear about it.
        if (template === null) throw new ApiError(404, "template_not_found", "Project template not found");
        return { currencyId };
      },
      create: async (tx, { currencyId }) => {
        const created = await insertProject(
          tx,
          orgId,
          {
            name: body.name,
            description: body.description,
            clientId: body.client_id,
            currencyId,
            dueDate: body.due_date,
            rate: body.rate,
            projectedHours: body.projected_hours,
            isFlatRate: body.is_flat_rate,
          },
          body.template_id,
        );
        await linkExternalRef(tx, orgId, ExternalRefType.PROJECT, created.id, body.external_ref);
        const project = await tx.project.findUniqueOrThrow({
          where: { id: created.id, organizationId: orgId },
          select: V1_PROJECT_SELECT,
        });
        return {
          data: serializeProject(project),
          announce: () =>
            announceProjectChange({ action: "CREATED", project, organizationId: orgId, actor: ctx.actor }),
        };
      },
    });
  });
}
