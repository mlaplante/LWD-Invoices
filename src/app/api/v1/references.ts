import type { Prisma } from "@/generated/prisma";
import { ApiError } from "./errors";
import type { InvoiceLineBody } from "./schemas";

type Db = Pick<Prisma.TransactionClient, "currency" | "tax">;

/** The org's currency with this code, or its default currency when none is given. */
export async function resolveCurrency(db: Db, organizationId: string, code?: string): Promise<string> {
  const currency = await db.currency.findFirst({
    where: { organizationId, ...(code ? { code } : {}) },
    orderBy: [{ isDefault: "desc" }, { code: "asc" }],
    select: { id: true },
  });
  if (!currency) {
    throw new ApiError(
      400,
      "unknown_currency",
      code ? `${code} isn't set up in this organization` : "This organization has no currency set up",
    );
  }
  return currency.id;
}

/** The invoice screens drop a tax that no longer exists. Here it would silently change the total, so refuse it. */
export async function refuseUnknownTaxes(
  db: Db,
  organizationId: string,
  lines: InvoiceLineBody[],
): Promise<void> {
  const wanted = [...new Set(lines.flatMap((l) => l.tax_ids))];
  if (wanted.length === 0) return;
  const found = await db.tax.findMany({
    where: { organizationId, id: { in: wanted } },
    select: { id: true },
  });
  const known = new Set(found.map((t) => t.id));
  const missing = wanted.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new ApiError(400, "unknown_tax", `Unknown tax id: ${missing.join(", ")}`);
  }
}
