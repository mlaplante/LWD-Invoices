/**
 * Service key scopes and expiry rules (Settings → API keys).
 *
 * Plain data shared by the server (auth, router validation) and the settings
 * UI. A scope only takes effect where a /api/v1 route asks for it.
 */

export const API_SCOPES = [
  { name: "clients:read", label: "Read clients", description: "Find clients and read their contact details." },
  { name: "clients:write", label: "Add and edit clients", description: "Contact details and tags only." },
  { name: "projects:read", label: "Read projects", description: "Find projects and read their details." },
  { name: "projects:write", label: "Add and edit projects", description: "Can't complete, archive or delete one." },
  { name: "invoices:read", label: "Read invoices", description: "Totals, status and what has been paid." },
  { name: "invoices:write", label: "Add and edit draft invoices", description: "Drafts only. Sending stays with you." },
] as const;

export type ApiScope = (typeof API_SCOPES)[number]["name"];

export const API_SCOPE_NAMES: readonly ApiScope[] = API_SCOPES.map((s) => s.name);

export const MAX_ACTIVE_API_KEYS_PER_ORG = 20;

export const API_KEY_EXPIRY_MONTHS = [3, 6, 12] as const;
export const DEFAULT_API_KEY_EXPIRY_MONTHS = 12;
/** The settings list warns this many days before a key expires. */
export const API_KEY_EXPIRY_WARNING_DAYS = 30;

export type ApiKeyStatus = "active" | "expiring" | "expired" | "revoked";

export function apiKeyStatus(
  key: { expiresAt: Date; revokedAt: Date | null },
  now: Date = new Date(),
): ApiKeyStatus {
  if (key.revokedAt) return "revoked";
  const left = key.expiresAt.getTime() - now.getTime();
  if (left <= 0) return "expired";
  return left <= API_KEY_EXPIRY_WARNING_DAYS * 86_400_000 ? "expiring" : "active";
}
