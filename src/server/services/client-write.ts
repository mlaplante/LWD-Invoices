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
