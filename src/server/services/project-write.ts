import type { Prisma, PrismaClient } from "@/generated/prisma";
import { assertInOrg } from "../lib/get-for-org";
import { logAudit, type ChangeActor } from "./audit";

/**
 * Creating and updating projects, shared by the projects screens (tRPC) and
 * the write API (/api/v1/projects). Callers check permissions and validate
 * input.
 */

type Db = PrismaClient | Prisma.TransactionClient;

const fullProjectInclude = {
  client: { select: { id: true, name: true } },
  currency: { select: { id: true, symbol: true, symbolPosition: true, code: true } },
  milestones: { orderBy: { sortOrder: "asc" as const } },
  tasks: {
    include: {
      taskStatus: true,
      milestone: true,
      timer: true,
      children: {
        include: {
          taskStatus: true,
          milestone: true,
          timer: true,
        },
        orderBy: { sortOrder: "asc" as const },
      },
    },
    where: { parentId: null },
    orderBy: { sortOrder: "asc" as const },
  },
  _count: {
    select: {
      tasks: true,
      timeEntries: true,
      expenses: true,
    },
  },
} satisfies Prisma.ProjectInclude;

/** Caller-supplied foreign keys must belong to the caller's org. */
export async function assertProjectRefs(
  db: Db,
  organizationId: string,
  refs: { clientId?: string; currencyId?: string },
): Promise<void> {
  if (refs.clientId) {
    await assertInOrg(db.client, refs.clientId, organizationId, { entityName: "Client" });
  }
  if (refs.currencyId) {
    await assertInOrg(db.currency, refs.currencyId, organizationId, { entityName: "Currency" });
  }
}

/**
 * Create a project and, when a template is given, its tasks. Run inside a
 * transaction. An unknown template is skipped.
 */
export async function insertProject(
  tx: Prisma.TransactionClient,
  organizationId: string,
  data: Omit<Prisma.ProjectUncheckedCreateInput, "organizationId">,
  templateId?: string,
) {
  const created = await tx.project.create({
    data: { ...data, organizationId },
    include: fullProjectInclude,
  });

  if (templateId) {
    const template = await tx.projectTemplate.findUnique({
      where: { id: templateId, organizationId },
      include: { tasks: { orderBy: { sortOrder: "asc" } } },
    });

    if (template) {
      const sortOrderToId = new Map<number, string>();

      for (const templateTask of template.tasks) {
        const parentId =
          templateTask.parentSortOrder !== null && templateTask.parentSortOrder !== undefined
            ? (sortOrderToId.get(templateTask.parentSortOrder) ?? null)
            : null;

        const task = await tx.projectTask.create({
          data: {
            name: templateTask.name,
            notes: templateTask.notes,
            sortOrder: templateTask.sortOrder,
            projectedHours: templateTask.projectedHours,
            rate: templateTask.rate,
            parentId,
            projectId: created.id,
            organizationId,
          },
        });

        sortOrderToId.set(templateTask.sortOrder, task.id);
      }
    }
  }

  return created;
}

export function updateProjectRow(
  db: Db,
  organizationId: string,
  id: string,
  data: Prisma.ProjectUncheckedUpdateInput,
) {
  return db.project.update({ where: { id, organizationId }, data });
}

/** Audit entry for a saved project. Call after commit; never throws. */
export async function announceProjectChange(args: {
  action: "CREATED" | "UPDATED";
  project: { id: string; name: string };
  organizationId: string;
  actor: ChangeActor;
}): Promise<void> {
  await logAudit({
    action: args.action,
    entityType: "Project",
    entityId: args.project.id,
    entityLabel: args.project.name,
    organizationId: args.organizationId,
    ...args.actor,
  }).catch(() => {});
}
