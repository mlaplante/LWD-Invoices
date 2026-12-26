import { LineType } from "@/generated/prisma";
import type { InvoiceLineFields } from "@/server/services/invoice-write";
import type { InvoiceLineBody } from "./schemas";

export function invoiceLineFields(lines: InvoiceLineBody[]): InvoiceLineFields[] {
  return lines.map((line, i) => ({
    // Unique within the invoice: Stripe Tax answers are matched back by it.
    sort: i,
    lineType: LineType.STANDARD,
    name: line.name,
    description: line.description ?? undefined,
    qty: line.qty,
    rate: line.rate,
    discount: 0,
    discountIsPercentage: false,
    taxIds: line.tax_ids,
  }));
}

/** Today's date in a time zone, as midnight UTC (how invoice dates are saved). */
export function todayIn(timeZone: string, now: Date = new Date()): Date {
  // en-CA writes dates as YYYY-MM-DD.
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return new Date(`${day}T00:00:00.000Z`);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}
