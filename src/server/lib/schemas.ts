import { z } from "zod";

/**
 * Shared Zod input schemas.
 *
 * These small shapes were previously re-declared inline in dozens of routers
 * (`z.object({ id: z.string() })` alone appeared ~80 times). Centralizing them
 * keeps validation consistent — e.g. the pagination clamp limits live in one
 * place — and makes router inputs read as intent rather than boilerplate.
 *
 * Extend per-procedure when extra fields are needed:
 *
 *   .input(idInput.extend({ archived: z.boolean().optional() }))
 *   .input(paginationInput.extend({ search: z.string().optional() }))
 */

/** A single opaque record id. */
export const idInput = z.object({ id: z.string() });

/**
 * Offset pagination input ({ page, pageSize }). Pair with
 * `paginationFromInput` from "@/lib/pagination" to derive Prisma skip/take.
 * Defaults and the 100-row ceiling are enforced here so every list endpoint
 * clamps identically.
 */
export const paginationInput = z.object({
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(100).default(25),
});

/**
 * Postal address fields shared by organizations, clients and contractor W-9s.
 * All optional/nullable so it can back both create (omit) and update (clear)
 * flows. Use `.partial()`/`.extend()` at the call site for stricter variants.
 */
export const addressSchema = z.object({
  addressLine1: z.string().max(200).nullable().optional(),
  addressLine2: z.string().max(200).nullable().optional(),
  city: z.string().max(100).nullable().optional(),
  state: z.string().max(100).nullable().optional(),
  postalCode: z.string().max(20).nullable().optional(),
  country: z.string().max(100).nullable().optional(),
});

type WithoutDefaults<S extends z.ZodRawShape> = {
  [K in keyof S]: z.ZodOptional<S[K] extends z.ZodDefault<infer Inner> ? Inner : S[K]>;
};

/**
 * `.partial()` for update inputs. Plain `.partial()` keeps each field's
 * `.default()`, and zod 4 fills those in for keys the caller left out, so an
 * update that sends one field would overwrite the others with their defaults
 * (an invoice's lines became `[]`). Here a missing key stays missing.
 */
export function partialForUpdate<S extends z.ZodRawShape>(schema: z.ZodObject<S>) {
  const shape = Object.fromEntries(
    Object.entries(schema.shape).map(([key, field]) => [
      key,
      z.optional(field instanceof z.ZodDefault ? field.unwrap() : field),
    ]),
  );
  return z.object(shape as WithoutDefaults<S>);
}
