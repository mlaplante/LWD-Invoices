import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, protectedProcedure, requireRole } from "../trpc";
import { Prisma, ProjectStatus } from "@/generated/prisma";
import { idInput, paginationInput, partialForUpdate } from "../lib/schemas";
import { generateProjectCloseCheckIn } from "../services/check-in-generator";
import { logAudit } from "../services/audit";
import {
  announceProjectChange,
  assertProjectRefs,
  insertProject,
  updateProjectRow,
} from "../services/project-write";
import { calculateProjectHealthScore, calculateProjectHealthScores } from "../services/project-health-score";
import { buildProjectHealthInput, buildProjectHealthInputs } from "../services/project-health-data";

const projectWriteSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  clientId: z.string().min(1),
  currencyId: z.string().min(1),
  status: z.nativeEnum(ProjectStatus).default(ProjectStatus.ACTIVE),
  dueDate: z.coerce.date().optional(),
  rate: z.number().default(0),
  projectedHours: z.number().default(0),
  isFlatRate: z.boolean().default(false),
  isViewable: z.boolean().default(false),
  isTimesheetViewable: z.boolean().default(false),
});

export const projectsRouter = router({
  list: protectedProcedure
    .input(
      paginationInput.extend({
        status: z.nativeEnum(ProjectStatus).optional(),
        clientId: z.string().optional(),
        includeArchived: z.boolean().default(false),
      })
    )
    .query(async ({ ctx, input }) => {
      const where: Prisma.ProjectWhereInput = {
        organizationId: ctx.orgId,
        ...(input.status ? { status: input.status } : {}),
        ...(input.clientId ? { clientId: input.clientId } : {}),
        ...(!input.includeArchived ? { status: { not: ProjectStatus.ARCHIVED } } : {}),
      };

      const include = {
        client: { select: { id: true, name: true } },
        currency: { select: { id: true, code: true, symbol: true, symbolPosition: true } },
        _count: {
          select: { tasks: true, timeEntries: true, expenses: true },
        },
      };

      const [items, total] = await ctx.db.$transaction([
        ctx.db.project.findMany({
          where,
          include,
          orderBy: { createdAt: "desc" },
          skip: (input.page - 1) * input.pageSize,
          take: input.pageSize,
        }),
        ctx.db.project.count({ where }),
      ]);

      return { items, total };
    }),

  get: protectedProcedure
    .input(idInput)
    .query(async ({ ctx, input }) => {
      const [project, timeAgg, expenseAgg] = await Promise.all([
        ctx.db.project.findUnique({
          where: { id: input.id, organizationId: ctx.orgId },
          include: {
            client: { select: { id: true, name: true } },
            currency: { select: { id: true, symbol: true, symbolPosition: true, code: true } },
            milestones: { orderBy: { sortOrder: "asc" } },
            tasks: {
              include: {
                taskStatus: true,
                milestone: true,
                timer: true,
                _count: { select: { timeEntries: true, children: true } },
              },
              orderBy: { sortOrder: "asc" },
            },
            _count: { select: { tasks: true, timeEntries: true, expenses: true } },
          },
        }),
        ctx.db.timeEntry.aggregate({
          where: { projectId: input.id, organizationId: ctx.orgId },
          _sum: { minutes: true },
        }),
        ctx.db.expense.aggregate({
          where: { projectId: input.id, organizationId: ctx.orgId },
          _sum: { rate: true },
        }),
      ]);

      if (!project) throw new TRPCError({ code: "NOT_FOUND" });

      return {
        ...project,
        summary: {
          totalMinutes: timeAgg._sum.minutes?.toNumber() ?? 0,
          totalExpenses: expenseAgg._sum.rate?.toNumber() ?? 0,
        },
      };
    }),

  create: requireRole("OWNER", "ADMIN")
    .input(projectWriteSchema.extend({ templateId: z.string().optional() }))
    .mutation(async ({ ctx, input }) => {
      const { templateId, ...projectData } = input;
      await assertProjectRefs(ctx.db, ctx.orgId, input);

      const project = await ctx.db.$transaction((tx) =>
        insertProject(tx, ctx.orgId, projectData, templateId),
      );

      await announceProjectChange({
        action: "CREATED",
        project,
        organizationId: ctx.orgId,
        actor: { userId: ctx.userId },
      });

      return project;
    }),

  update: requireRole("OWNER", "ADMIN")
    .input(z.object({ id: z.string() }).merge(partialForUpdate(projectWriteSchema)))
    .mutation(async ({ ctx, input }) => {
      const { id, ...data } = input;
      const existing = await ctx.db.project.findUnique({
        where: { id, organizationId: ctx.orgId },
      });
      if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
      await assertProjectRefs(ctx.db, ctx.orgId, data);
      const updated = await updateProjectRow(ctx.db, ctx.orgId, id, data);
      await maybeQueueProjectClose(ctx.db, ctx.orgId, existing, updated);
      await announceProjectChange({
        action: "UPDATED",
        project: updated,
        organizationId: ctx.orgId,
        actor: { userId: ctx.userId },
      });
      return updated;
    }),

  archive: requireRole("OWNER", "ADMIN")
    .input(z.object({ id: z.string(), status: z.nativeEnum(ProjectStatus) }))
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.db.project.findUnique({
        where: { id: input.id, organizationId: ctx.orgId },
      });
      if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
      const updated = await ctx.db.project.update({
        where: { id: input.id, organizationId: ctx.orgId },
        data: { status: input.status },
      });
      await maybeQueueProjectClose(ctx.db, ctx.orgId, existing, updated);
      await logAudit({
        action: "STATUS_CHANGED",
        entityType: "Project",
        entityId: updated.id,
        entityLabel: updated.name,
        userId: ctx.userId ?? undefined,
        organizationId: ctx.orgId,
      }).catch(() => {});
      return updated;
    }),

  delete: requireRole("OWNER", "ADMIN")
    .input(idInput)
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.db.project.findUnique({
        where: { id: input.id, organizationId: ctx.orgId },
      });
      if (!existing) throw new TRPCError({ code: "NOT_FOUND" });

      // Guard: no billed time entries
      const billedEntries = await ctx.db.timeEntry.count({
        where: {
          projectId: input.id,
          organizationId: ctx.orgId,
          invoiceLineId: { not: null },
        },
      });
      if (billedEntries > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Cannot delete a project with billed time entries.",
        });
      }

      const deleted = await ctx.db.project.delete({ where: { id: input.id, organizationId: ctx.orgId } });
      await logAudit({
        action: "DELETED",
        entityType: "Project",
        entityId: input.id,
        entityLabel: existing.name,
        userId: ctx.userId ?? undefined,
        organizationId: ctx.orgId,
      }).catch(() => {});
      return deleted;
    }),

  healthScore: protectedProcedure
    .input(z.object({ projectId: z.string() }))
    .query(async ({ ctx, input }) => {
      const built = await buildProjectHealthInput(ctx.db, ctx.orgId, input.projectId, new Date());
      if (!built) return { score: null };
      return { score: calculateProjectHealthScore(built) };
    }),

  healthScores: protectedProcedure.query(async ({ ctx }) => {
    const now = new Date();
    const inputs = await buildProjectHealthInputs(ctx.db, ctx.orgId, now);
    return { generatedAt: now.toISOString(), scores: calculateProjectHealthScores(inputs) };
  }),
});

type ProjectLike = { id: string; clientId: string; status: ProjectStatus };

async function maybeQueueProjectClose(
  db: Prisma.TransactionClient | typeof import("../db").db,
  organizationId: string,
  before: ProjectLike,
  after: ProjectLike,
) {
  if (before.status === ProjectStatus.COMPLETED) return;
  if (after.status !== ProjectStatus.COMPLETED) return;

  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { retentionEnabled: true },
  });
  if (!org?.retentionEnabled) return;

  await generateProjectCloseCheckIn({
    organizationId,
    clientId: after.clientId,
    projectId: after.id,
  });
}
