import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, requireRole } from "../trpc";
import { logAudit } from "../services/audit";
import { generateServiceKey } from "../services/api-keys";
import {
  API_KEY_EXPIRY_MONTHS,
  API_SCOPE_NAMES,
  DEFAULT_API_KEY_EXPIRY_MONTHS,
  MAX_ACTIVE_API_KEYS_PER_ORG,
} from "@/lib/api-scopes";
import type { Prisma } from "@/generated/prisma";

/**
 * Settings → API keys. Owners only: a service key acts for the organization
 * with nobody signed in. Every query is scoped by ctx.orgId. The key leaves
 * the server once, in the create response; its hash never does.
 */

const PUBLIC_SELECT = {
  id: true,
  name: true,
  prefix: true,
  scopes: true,
  expiresAt: true,
  lastUsedAt: true,
  revokedAt: true,
  createdAt: true,
} satisfies Prisma.ApiKeySelect;

const owner = requireRole("OWNER");

function monthsFrom(now: Date, months: number): Date {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

export const apiKeysRouter = router({
  list: owner.query(({ ctx }) =>
    ctx.db.apiKey.findMany({
      where: { organizationId: ctx.orgId },
      select: PUBLIC_SELECT,
      orderBy: { createdAt: "desc" },
    }),
  ),

  create: owner
    .input(
      z.object({
        name: z.string().trim().min(1).max(60),
        scopes: z.array(z.enum(API_SCOPE_NAMES)).min(1),
        expiresInMonths: z
          .literal([...API_KEY_EXPIRY_MONTHS])
          .default(DEFAULT_API_KEY_EXPIRY_MONTHS),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const active = await ctx.db.apiKey.count({
        where: { organizationId: ctx.orgId, revokedAt: null, expiresAt: { gt: now } },
      });
      if (active >= MAX_ACTIVE_API_KEYS_PER_ORG) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `You can have up to ${MAX_ACTIVE_API_KEYS_PER_ORG} active API keys. Revoke one first.`,
        });
      }
      const { key, hash, prefix } = generateServiceKey();
      const created = await ctx.db.apiKey.create({
        data: {
          name: input.name,
          prefix,
          hash,
          scopes: API_SCOPE_NAMES.filter((s) => input.scopes.includes(s)),
          createdById: ctx.userId,
          expiresAt: monthsFrom(now, input.expiresInMonths),
          organizationId: ctx.orgId,
        },
        select: PUBLIC_SELECT,
      });
      await logAudit({
        action: "CREATED",
        entityType: "ApiKey",
        entityId: created.id,
        entityLabel: `${created.name} (${created.prefix}…)`,
        diff: { scopes: created.scopes, expiresAt: created.expiresAt.toISOString() },
        userId: ctx.userId,
        organizationId: ctx.orgId,
      }).catch(() => {});
      // The key itself is returned this once and never again.
      return { apiKey: created, key };
    }),

  /** Stops a key at once, for good. The row stays, so the list shows it. */
  revoke: owner.input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
    const existing = await ctx.db.apiKey.findFirst({
      where: { id: input.id, organizationId: ctx.orgId },
      select: { id: true, name: true, prefix: true, revokedAt: true },
    });
    if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
    if (existing.revokedAt) return { id: existing.id };
    await ctx.db.apiKey.update({
      where: { id: existing.id, organizationId: ctx.orgId },
      data: { revokedAt: new Date() },
      select: { id: true },
    });
    await logAudit({
      action: "UPDATED",
      entityType: "ApiKey",
      entityId: existing.id,
      entityLabel: `${existing.name} (${existing.prefix}…) revoked`,
      userId: ctx.userId,
      organizationId: ctx.orgId,
    }).catch(() => {});
    return { id: existing.id };
  }),
});
