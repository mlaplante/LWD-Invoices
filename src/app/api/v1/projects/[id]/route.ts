import { NextRequest, NextResponse } from "next/server";
import { db } from "@/server/db";
import { announceProjectChange, updateProjectRow } from "@/server/services/project-write";
import { withV1Auth } from "../../auth";
import { errorResponse } from "../../errors";
import { jsonWithETag } from "../../etag";
import { projectUpdateSchema } from "../../schemas";
import { V1_PROJECT_SELECT, serializeProject } from "../../serializers";
import { notFound, patchRecord, readBody, refuseStale, withV1Write } from "../../write";

type Params = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  return withV1Auth(
    req,
    async ({ orgId, apiKey }) => {
      const { id } = await params;

      if (apiKey) {
        const project = await db.project.findFirst({
          where: { id, organizationId: orgId },
          select: V1_PROJECT_SELECT,
        });
        if (!project) throw notFound();
        return jsonWithETag(req, { data: serializeProject(project) });
      }

      const project = await db.project.findFirst({
        where: { id, organizationId: orgId },
        include: {
          client: { select: { id: true, name: true } },
          tasks: { orderBy: { createdAt: "asc" } },
        },
      });

      if (!project) return errorResponse(404, "not_found", "Not found");
      return jsonWithETag(req, { data: project });
    },
    { scope: "projects:read" },
  );
}

/** Name, description, due date, rate and hours. Completing or archiving a project stays with the screens. */
export async function PATCH(req: NextRequest, { params }: Params): Promise<NextResponse> {
  return withV1Write(req, "projects:write", async (ctx) => {
    const { id } = await params;
    const { body } = await readBody(req, projectUpdateSchema);
    const { orgId } = ctx;

    return patchRecord(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${id} AND "organizationId" = ${orgId} FOR UPDATE`;
      const current = await tx.project.findFirst({
        where: { id, organizationId: orgId },
        select: { updatedAt: true },
      });
      if (!current) throw notFound();
      refuseStale(current.updatedAt, body.updated_at);

      await updateProjectRow(tx, orgId, id, {
        name: body.name,
        description: body.description,
        dueDate: body.due_date,
        rate: body.rate,
        projectedHours: body.projected_hours,
      });
      const project = await tx.project.findUniqueOrThrow({
        where: { id, organizationId: orgId },
        select: V1_PROJECT_SELECT,
      });
      return {
        data: serializeProject(project),
        announce: () =>
          announceProjectChange({ action: "UPDATED", project, organizationId: orgId, actor: ctx.actor }),
      };
    });
  });
}
