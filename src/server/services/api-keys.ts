import type { PrismaClient } from "@/generated/prisma";
import { generateSecureToken, hashToken } from "@/lib/secure-token";

/**
 * Service keys for /api/v1: `lwd_` and 64 random hex characters. Only the
 * SHA-256 is stored. A plain hash is enough here (no salt, no slow hash)
 * because the key is 256 random bits, not a password someone chose.
 */

export const SERVICE_KEY_PREFIX = "lwd_";
const SERVICE_KEY_PATTERN = /^lwd_[0-9a-f]{64}$/;
/** `lwd_` and the first 6 characters: enough to tell keys apart in a list. */
const SHOWN_PREFIX_LENGTH = SERVICE_KEY_PREFIX.length + 6;
/** `lastUsedAt` is for people, so it's written at most this often per key. */
const LAST_USED_INTERVAL_MS = 5 * 60_000;

export function generateServiceKey(): { key: string; hash: string; prefix: string } {
  const key = SERVICE_KEY_PREFIX + generateSecureToken();
  return { key, hash: hashToken(key), prefix: key.slice(0, SHOWN_PREFIX_LENGTH) };
}

export function isServiceKeyToken(token: string): boolean {
  return token.startsWith(SERVICE_KEY_PREFIX);
}

export interface ServiceKey {
  id: string;
  name: string;
  scopes: string[];
  organizationId: string;
}

export type ServiceKeyResult =
  | { ok: true; key: ServiceKey }
  | { ok: false; reason: "invalid_token" | "key_revoked" | "key_expired" };

/** Looks a key up by its hash. The caller checks scopes and rate limits. */
export async function authenticateServiceKey(
  db: PrismaClient,
  token: string,
  now: Date = new Date(),
): Promise<ServiceKeyResult> {
  if (!SERVICE_KEY_PATTERN.test(token)) return { ok: false, reason: "invalid_token" };
  const row = await db.apiKey.findUnique({
    where: { hash: hashToken(token) },
    select: {
      id: true,
      name: true,
      scopes: true,
      organizationId: true,
      expiresAt: true,
      lastUsedAt: true,
      revokedAt: true,
    },
  });
  if (!row) return { ok: false, reason: "invalid_token" };
  if (row.revokedAt) return { ok: false, reason: "key_revoked" };
  if (row.expiresAt <= now) return { ok: false, reason: "key_expired" };

  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > LAST_USED_INTERVAL_MS) {
    try {
      await db.apiKey.update({ where: { id: row.id }, data: { lastUsedAt: now }, select: { id: true } });
    } catch (err) {
      console.error("[api-keys] could not record last use", err);
    }
  }
  return {
    ok: true,
    key: { id: row.id, name: row.name, scopes: row.scopes, organizationId: row.organizationId },
  };
}
