import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import type { z } from "zod";
import { ExternalRefType, type Prisma } from "@/generated/prisma";
import { db } from "@/server/db";
import type { ApiScope } from "@/lib/api-scopes";
import type { ChangeActor } from "@/server/services/audit";
import type { ServiceKey } from "@/server/services/api-keys";
import { withV1Auth } from "./auth";
import { ApiError, isUniqueViolation } from "./errors";
import type { ExternalRefInput } from "./schemas";

/**
 * Shared plumbing of the write endpoints: reading the body, making POSTs safe
 * to repeat, external references, and refusing stale PATCHes.
 */

const MAX_BODY_BYTES = 256 * 1024;
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,200}$/;
const IDEMPOTENCY_DAYS = 30;

// A production instance has one database connection, so a second request may
// have to wait for it, or for an identical request that is still running.
const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 20_000 };

export interface WriteContext {
  orgId: string;
  apiKey: ServiceKey;
  /** How the activity log names this change. */
  actor: ChangeActor;
}

/** Runs a write endpoint. Only service keys get this far, so withV1Auth turns what `handler` throws into an answer. */
export function withV1Write(
  req: NextRequest,
  scope: ApiScope,
  handler: (ctx: WriteContext) => Promise<NextResponse>,
): Promise<NextResponse> {
  return withV1Auth(
    req,
    async ({ orgId, apiKey }) => {
      if (!apiKey) throw new Error("withV1Auth let a personal token through to a write");
      return handler({ orgId, apiKey, actor: { userLabel: `API key: ${apiKey.name}` } });
    },
    { scope, write: true },
  );
}

/** Reads and checks a JSON body. `raw` is the parsed JSON before defaults are filled in. */
export async function readBody<S extends z.ZodType>(
  req: NextRequest,
  schema: S,
): Promise<{ body: z.output<S>; raw: unknown }> {
  const tooLarge = new ApiError(413, "body_too_large", "The request body is over 256 KB");
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw tooLarge;
  const text = await req.text();
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw tooLarge;

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "The request body isn't valid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.slice(0, 20).map((i) => ({
      path: i.path.join("."),
      message: i.message,
    }));
    const first = details[0];
    throw new ApiError(
      400,
      "invalid_request",
      first.path ? `${first.path}: ${first.message}` : first.message,
      { details },
    );
  }
  return { body: parsed.data, raw };
}

// ─── Idempotent creates ───────────────────────────────────────────────────────

/** JSON with sorted keys, so key order and whitespace don't change the hash. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function readIdempotencyKey(req: NextRequest): string {
  const key = req.headers.get("idempotency-key");
  if (!key) {
    throw new ApiError(400, "idempotency_key_required", "Send an Idempotency-Key header with every POST");
  }
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new ApiError(
      400,
      "invalid_idempotency_key",
      "Idempotency-Key must be 1 to 200 printable characters without spaces",
    );
  }
  return key;
}

interface CreateSteps<Prepared> {
  /** Checks and lookups, before the transaction. Throw an ApiError to refuse. */
  prepare: () => Promise<Prepared>;
  /**
   * Makes the record. Everything it does commits together with the saved
   * answer, or not at all. Use only `tx`: production has one connection, and
   * another query would wait for it forever.
   */
  create: (tx: Prisma.TransactionClient, prepared: Prepared) => Promise<{
    /** The record as the caller will see it. */
    data: Prisma.InputJsonObject;
    /** Audit entry and webhook, after commit. */
    announce: () => Promise<void>;
  }>;
  /** Named in the 409 when this external reference is already taken. */
  externalRef?: { type: ExternalRefType; ref: ExternalRefInput };
}

/**
 * Runs a POST at most once per Idempotency-Key.
 *
 * The key's row is the first thing the transaction writes and the answer goes
 * into it at the end, so a crash leaves neither a record nor a row. A second
 * identical request that arrives meanwhile waits on the row's unique index,
 * then finds the first one's answer.
 */
export async function createOnce<Prepared>(
  req: NextRequest,
  ctx: WriteContext,
  raw: unknown,
  steps: CreateSteps<Prepared>,
): Promise<NextResponse> {
  const key = readIdempotencyKey(req);
  const path = req.nextUrl.pathname;
  const bodyHash = createHash("sha256").update(canonicalJson(raw)).digest("hex");

  const replay = async (): Promise<NextResponse | null> => {
    const row = await db.apiIdempotencyKey.findUnique({
      where: { apiKeyId_key: { apiKeyId: ctx.apiKey.id, key } },
      select: { path: true, bodyHash: true, statusCode: true, answer: true, expiresAt: true },
    });
    if (!row || row.statusCode === null || row.expiresAt <= new Date()) return null;
    if (row.path !== path || row.bodyHash !== bodyHash) {
      throw new ApiError(
        422,
        "idempotency_key_reused",
        "This Idempotency-Key was already used for a different request",
      );
    }
    return NextResponse.json(row.answer, {
      status: row.statusCode,
      headers: { "idempotency-replayed": "true" },
    });
  };

  const earlier = await replay();
  if (earlier) return earlier;

  const prepared = await steps.prepare();

  let result: { answer: Prisma.InputJsonObject; announce: () => Promise<void> };
  try {
    result = await db.$transaction(async (tx) => {
      const now = new Date();
      await tx.apiIdempotencyKey.deleteMany({
        where: { apiKeyId: ctx.apiKey.id, expiresAt: { lte: now } },
      });
      const claim = await tx.apiIdempotencyKey.create({
        data: {
          apiKeyId: ctx.apiKey.id,
          key,
          path,
          bodyHash,
          expiresAt: new Date(now.getTime() + IDEMPOTENCY_DAYS * 86_400_000),
        },
        select: { id: true },
      });
      if (steps.externalRef) await refuseTakenRef(tx, ctx.orgId, steps.externalRef);
      const { data, announce } = await steps.create(tx, prepared);
      const answer = { data };
      await tx.apiIdempotencyKey.update({
        where: { id: claim.id },
        data: { statusCode: 201, answer },
        select: { id: true },
      });
      return { answer, announce };
    }, TRANSACTION_OPTIONS);
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // Lost a race: to this same request, or to another with the same reference.
    const first = await replay();
    if (first) return first;
    if (steps.externalRef) await refuseTakenRef(db, ctx.orgId, steps.externalRef);
    throw err;
  }

  await announceSafely(result.announce);
  return NextResponse.json(result.answer, { status: 201 });
}

/** The record is saved by now, so a failed audit entry must not fail the request. */
async function announceSafely(announce: () => Promise<void>): Promise<void> {
  try {
    await announce();
  } catch (err) {
    console.error("[api-v1] could not record a change", err);
  }
}

// ─── External references ──────────────────────────────────────────────────────

const REF_TARGET = {
  [ExternalRefType.CLIENT]: "clientId",
  [ExternalRefType.PROJECT]: "projectId",
  [ExternalRefType.INVOICE]: "invoiceId",
} as const;

async function refuseTakenRef(
  client: Pick<Prisma.TransactionClient, "externalRef">,
  organizationId: string,
  { type, ref }: { type: ExternalRefType; ref: ExternalRefInput },
): Promise<void> {
  const taken = await client.externalRef.findUnique({
    where: {
      organizationId_source_type_externalId: {
        organizationId,
        source: ref.source,
        type,
        externalId: ref.id,
      },
    },
    select: { clientId: true, projectId: true, invoiceId: true },
  });
  if (!taken) return;
  throw new ApiError(
    409,
    "external_ref_exists",
    `external_ref ${ref.source}/${ref.id} already belongs to a ${type.toLowerCase()}`,
    { existing: { id: taken[REF_TARGET[type]] } },
  );
}

export async function linkExternalRef(
  tx: Prisma.TransactionClient,
  organizationId: string,
  type: ExternalRefType,
  recordId: string,
  ref: ExternalRefInput | undefined,
): Promise<void> {
  if (!ref) return;
  await tx.externalRef.create({
    data: {
      organizationId,
      type,
      source: ref.source,
      externalId: ref.id,
      [REF_TARGET[type]]: recordId,
    },
    select: { id: true },
  });
}

// ─── PATCH ────────────────────────────────────────────────────────────────────

export function refuseStale(current: Date, seen: Date): void {
  if (current.getTime() === seen.getTime()) return;
  throw new ApiError(409, "stale_record", "This record has changed since updated_at. Read it again first.", {
    current_updated_at: current.toISOString(),
  });
}

/**
 * Saves a PATCH in one transaction (use only `tx`), then records it. `save`
 * must lock the row and check `updated_at` before it writes.
 */
export async function patchRecord<T>(
  save: (tx: Prisma.TransactionClient) => Promise<{ data: T; announce: () => Promise<void> }>,
): Promise<NextResponse> {
  const { data, announce } = await db.$transaction(save, TRANSACTION_OPTIONS);
  await announceSafely(announce);
  return NextResponse.json({ data });
}

export function notFound(): ApiError {
  return new ApiError(404, "not_found", "Not found");
}
