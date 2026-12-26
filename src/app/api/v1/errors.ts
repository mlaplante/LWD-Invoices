import { NextResponse } from "next/server";
import { TRPCError } from "@trpc/server";
import { Prisma } from "@/generated/prisma";

/**
 * /api/v1 errors: `{ error, code }`, where `error` is text for people and
 * `code` never changes. The codes are listed in docs/api.md.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Extra fields for the answer, e.g. `matches`. Must be safe to send. */
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
  headers?: Record<string, string>,
): NextResponse {
  return NextResponse.json({ error: message, code, ...extra }, { status, headers });
}

function prismaCode(err: unknown): string | null {
  return err instanceof Prisma.PrismaClientKnownRequestError ? err.code : null;
}

export function isUniqueViolation(err: unknown): boolean {
  return prismaCode(err) === "P2002";
}

/** Turns anything a handler throws into an answer. Unexpected errors are logged, never described. */
export function toErrorResponse(err: unknown): NextResponse {
  if (err instanceof ApiError) return errorResponse(err.status, err.code, err.message, err.extra);

  if (err instanceof TRPCError) {
    if (err.code === "NOT_FOUND") return errorResponse(404, "not_found", "Not found");
    if (err.code === "BAD_REQUEST") return errorResponse(400, "invalid_request", err.message);
    // Only the tax resolver raises this: Stripe Tax is on but can't answer.
    if (err.code === "PRECONDITION_FAILED") return errorResponse(422, "tax_unavailable", err.message);
  }

  switch (prismaCode(err)) {
    case "P2003": // a record this one points at was deleted meanwhile
    case "P2025":
      return errorResponse(404, "not_found", "Not found");
    case "P2028": // couldn't start or finish the transaction in time
    case "P2034":
      return errorResponse(503, "busy", "Busy, try again", {}, { "retry-after": "5" });
  }

  console.error("[api-v1] unexpected error", err);
  return errorResponse(500, "internal_error", "Something went wrong");
}
