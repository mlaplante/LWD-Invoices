import type { NextRequest } from "next/server";
import { ApiError } from "./errors";
import { externalRefId, externalRefSource } from "./schemas";

/** `?source=&external_id=`: a Prisma filter for the record with that reference, or null when not asked for. */
export function externalRefFilter(req: NextRequest, organizationId: string) {
  const source = req.nextUrl.searchParams.get("source");
  const externalId = req.nextUrl.searchParams.get("external_id");
  if (source === null && externalId === null) return null;
  if (!externalRefSource.safeParse(source).success || !externalRefId.safeParse(externalId).success) {
    throw new ApiError(400, "invalid_request", "Send both source and external_id");
  }
  return {
    externalRefs: { some: { organizationId, source: source as string, externalId: externalId as string } },
  };
}

/** `?email=`, or null when not asked for. */
export function emailFilter(req: NextRequest): string | null {
  const email = req.nextUrl.searchParams.get("email");
  if (email === null) return null;
  if (!email.trim() || email.length > 254 || email.includes("\u0000")) {
    throw new ApiError(400, "invalid_request", "email is empty or too long");
  }
  return email.trim();
}
