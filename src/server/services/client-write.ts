import type { Prisma, PrismaClient } from "@/generated/prisma";
import { generatePortalToken } from "@/lib/portal-session";
import { logAudit, type ChangeActor } from "./audit";
import { emitWebhookEvent } from "./outbound-webhooks";

/**
 * Creating and updating clients, shared by the clients screens (tRPC) and the
 * write API (/api/v1/clients), so both save, audit and announce a change the
 * same way. Callers check permissions and validate input.
 */

type Db = PrismaClient | Prisma.TransactionClient;

export type ClientCreateFields = Omit<
  Prisma.ClientUncheckedCreateInput,
  "organizationId" | "portalToken" | "emailPreferencesToken"
>;

export function insertClient(db: Db, organizationId: string, data: ClientCreateFields) {
  return db.client.create({
    data: {
      ...data,
      organizationId,
      // Override schema's @default(cuid()) with crypto-strong randomness.
      portalToken: generatePortalToken(),
      emailPreferencesToken: generatePortalToken(),
    },
  });
}

export function updateClientRow(
  db: Db,
  organizationId: string,
  id: string,
  data: Prisma.ClientUncheckedUpdateInput,
) {
  return db.client.update({ where: { id, organizationId }, data });
}

/** Audit entry and outbound webhook for a saved client. Call after commit. */
export async function announceClientChange(
  db: Db,
  args: {
    action: "CREATED" | "UPDATED";
    client: { id: string; name: string };
    organizationId: string;
    actor: ChangeActor;
  },
): Promise<void> {
  const { action, client, organizationId, actor } = args;
  await logAudit({
    action,
    entityType: "Client",
    entityId: client.id,
    entityLabel: client.name,
    organizationId,
    ...actor,
  });
  await emitWebhookEvent(db, {
    organizationId,
    event: action === "CREATED" ? "client.created" : "client.updated",
    objectId: client.id,
    userId: actor.userId,
  });
}

/**
 * Ids of the org's clients with this email address, archived ones included,
 * oldest first. Raw SQL because Prisma's case-insensitive match is ILIKE,
 * where the `_` in an address matches any character.
 */
export async function findClientIdsByEmail(
  db: Db,
  organizationId: string,
  email: string,
): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Client"
    WHERE "organizationId" = ${organizationId} AND lower(btrim(email)) = lower(${email.trim()})
    ORDER BY "createdAt", id
    LIMIT 100`;
  return rows.map((r) => r.id);
}

/**
 * Makes other transactions that add a client with this address wait for this
 * one, so two at the same moment can't both find the address free.
 */
export async function lockClientEmail(
  tx: Prisma.TransactionClient,
  organizationId: string,
  email: string,
): Promise<void> {
  const name = `client-email:${organizationId}:${email.trim().toLowerCase()}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
}
