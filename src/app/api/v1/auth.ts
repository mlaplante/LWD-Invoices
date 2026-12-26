import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { db } from "@/server/db";
import { paginationFromRequest } from "@/lib/pagination";
import { createRateLimiter } from "@/lib/rate-limit";
import type { ApiScope } from "@/lib/api-scopes";
import {
  authenticateServiceKey,
  isServiceKeyToken,
  type ServiceKey,
} from "@/server/services/api-keys";
import { errorResponse, toErrorResponse } from "./errors";

export interface V1Context {
  orgId: string;
  /** Supabase id of the person whose token was used; null for a service key. */
  userId: string | null;
  /** The service key used; absent for a personal token. */
  apiKey?: ServiceKey;
}

// 60 requests per token or service key per minute, per process instance. For cross-replica
// enforcement this would need the Upstash limiter (src/lib/rate-limiter.ts).
const limiter = createRateLimiter({ limit: 60, windowMs: 60_000 });
// Of those, at most 30 may be writes. Only service keys can write.
const writeLimiter = createRateLimiter({ limit: 30, windowMs: 60_000 });

export function clearRateLimits() {
  limiter.clear();
  writeLimiter.clear();
}

export function isRateLimited(token: string): boolean {
  return limiter.isLimited(token);
}

/**
 * Read the `aal` claim from an access token. Only call this on a token that
 * has already been verified (this does not check the signature). Returns
 * null when the claim is absent or the token is malformed, which callers
 * treat as "not aal2".
 */
export function tokenAal(token: string): string | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof claims?.aal === "string" ? claims.aal : null;
  } catch {
    return null;
  }
}

function tooManyRequests(): NextResponse {
  return errorResponse(429, "rate_limited", "Too many requests", {}, { "retry-after": "60" });
}

const KEY_REFUSALS = {
  invalid_token: "Invalid token",
  key_revoked: "This API key was revoked",
  key_expired: "This API key has expired",
} as const;

async function handleServiceKey(
  token: string,
  scope: ApiScope | undefined,
  write: boolean,
  handler: (ctx: V1Context) => Promise<NextResponse>,
): Promise<NextResponse> {
  try {
    const auth = await authenticateServiceKey(db, token);
    if (!auth.ok) return errorResponse(401, auth.reason, KEY_REFUSALS[auth.reason]);
    const { key } = auth;
    if (!scope) {
      return errorResponse(403, "service_key_not_allowed", "API keys can't use this endpoint");
    }
    if (!key.scopes.includes(scope)) {
      return errorResponse(403, "insufficient_scope", `This API key doesn't have the ${scope} scope`);
    }
    if (write && writeLimiter.isLimited(key.id)) return tooManyRequests();
    return await handler({ orgId: key.organizationId, userId: null, apiKey: key });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * Authenticates a /api/v1 request and runs the handler for its organization.
 *
 * Two kinds of bearer token work. A person's Supabase token can read
 * everything here. A service key (`lwd_…`) can only use routes that name a
 * `scope`, and only with that scope. `write` marks a route that changes data:
 * only service keys get in, under a lower rate limit.
 */
export async function withV1Auth(
  req: NextRequest,
  handler: (ctx: V1Context) => Promise<NextResponse>,
  opts: { scope?: ApiScope; write?: boolean } = {},
): Promise<NextResponse> {
  const authHeader = req.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return errorResponse(401, "unauthorized", "Unauthorized");
  }

  const token = authHeader.slice(7);

  if (isRateLimited(token)) return tooManyRequests();

  if (isServiceKeyToken(token)) {
    return handleServiceKey(token, opts.scope, opts.write ?? false, handler);
  }
  if (opts.write) {
    return errorResponse(403, "service_key_required", "Changing data needs an API key (Settings → API keys)");
  }

  // Validate token via Supabase admin client
  const admin = createAdminClient();
  const { data: { user }, error } = await admin.auth.getUser(token);

  if (error || !user) {
    return errorResponse(401, "invalid_token", "Invalid token");
  }

  // /api/v1 is a "public path" for the page middleware (src/proxy.ts), so the
  // MFA step-up it enforces never runs here. Mirror the check in
  // src/server/trpc.ts: when a second factor is enrolled, a password-only
  // (aal1) access token must not reach org data. getUser() above already
  // validated the token's signature, so its `aal` claim can be trusted.
  const hasVerifiedFactor = (user.factors ?? []).some(
    (f) => f.status === "verified",
  );
  if (hasVerifiedFactor && tokenAal(token) !== "aal2") {
    return errorResponse(403, "two_factor_required", "Two-factor authentication required");
  }

  // UserOrganization is the sole source of truth for org access — same rule
  // as the tRPC context (src/server/trpc.ts). Resolving the org from
  // app_metadata would let users removed from an org keep API access via
  // stale Supabase metadata, and would skip the isActive suspension check.
  const dbUser = await db.user.findFirst({
    where: { supabaseId: user.id },
    select: { id: true, isActive: true },
  });

  if (!dbUser) {
    return errorResponse(401, "no_organization", "No organization context");
  }
  if (dbUser.isActive === false) {
    return errorResponse(403, "account_suspended", "Your account has been suspended");
  }

  // Multi-org callers can pin the target org via header; it must be one of
  // their memberships. Otherwise fall back to the first membership.
  const requestedOrgId = req.headers.get("x-organization-id");

  let orgId: string | null = null;
  if (requestedOrgId) {
    const membership = await db.userOrganization.findUnique({
      where: {
        userId_organizationId: {
          userId: dbUser.id,
          organizationId: requestedOrgId,
        },
      },
      select: { organizationId: true },
    });
    if (!membership) {
      return errorResponse(403, "not_a_member", "Not a member of the requested organization");
    }
    orgId = membership.organizationId;
  } else {
    const firstMembership = await db.userOrganization.findFirst({
      where: { userId: dbUser.id },
      select: { organizationId: true },
      orderBy: { createdAt: "asc" },
    });
    orgId = firstMembership?.organizationId ?? null;
  }

  if (!orgId) {
    return errorResponse(401, "no_organization", "No organization context");
  }

  return handler({ orgId, userId: user.id });
}

export function paginationParams(req: NextRequest) {
  const { skip, take, page } = paginationFromRequest(req);
  return { skip, take, page };
}
