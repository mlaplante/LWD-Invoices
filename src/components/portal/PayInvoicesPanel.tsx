"use client";

import { useMemo, useState } from "react";
import { trpc } from "@/trpc/client";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { formatDate } from "@/lib/format";
import { CreditCard, Landmark } from "lucide-react";

export type PayableInvoiceRow = {
  id: string;
  number: string;
  dueDate: string | null;
  currencyCode: string;
  symbol: string;
  symbolPosition: string;
  /** What paying this invoice charges now, before any card/bank fee (2dp string). */
  amountDue: string;
  /** Early-pay discount included in amountDue, if any (2dp string, "0.00" for none). */
  earlyPayDiscount: string;
};

type Props = {
  clientToken: string;
  invoices: PayableInvoiceRow[];
  /** Card fee percent; 0 when none. */
  cardSurcharge: number;
  /** Bank-debit fee percent by currency code, only for currencies that offer bank debit. */
  bankDebitByCurrency: Record<string, number>;
};

function money(n: number, sym: string, pos: string): string {
  const val = n.toFixed(2);
  return pos === "before" ? `${sym}${val}` : `${val}${sym}`;
}

/**
 * Pay several open invoices with one checkout. The panel only sends invoice
 * ids; the server recomputes every amount, so the totals shown here are a
 * preview, not what's charged.
 */
export function PayInvoicesPanel({ clientToken, invoices, cardSurcharge, bankDebitByCurrency }: Props) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const pay = trpc.portal.payInvoices.useMutation({
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
    onError: (err) => toast.error(err.message),
  });

  const chosen = useMemo(() => invoices.filter((i) => selected.has(i.id)), [invoices, selected]);
  const currency = chosen[0]?.currencyCode ?? null;
  const total = chosen.reduce((s, i) => s + Number(i.amountDue), 0);
  const discount = chosen.reduce((s, i) => s + Number(i.earlyPayDiscount), 0);
  const sym = chosen[0]?.symbol ?? invoices[0]?.symbol ?? "$";
  const pos = chosen[0]?.symbolPosition ?? invoices[0]?.symbolPosition ?? "before";
  const bankSurcharge = currency ? bankDebitByCurrency[currency] : undefined;

  if (invoices.length < 2) return null;

  function toggle(inv: PayableInvoiceRow) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(inv.id)) next.delete(inv.id);
      else if (!currency || inv.currencyCode === currency) next.add(inv.id);
      return next;
    });
  }

  function start(paymentMethod: "card" | "bank_debit") {
    if (chosen.length === 0 || pay.isPending) return;
    pay.mutate({ clientToken, invoiceIds: chosen.map((i) => i.id), paymentMethod });
  }

  return (
    <div className="rounded-[10px] border border-border bg-card p-4 space-y-3">
      <div>
        <h2 className="text-sm font-semibold text-foreground">Pay several invoices at once</h2>
        <p className="text-xs text-muted-foreground mt-0.5">
          Pick the invoices to pay in one checkout. Invoices in one currency can be paid together.
        </p>
      </div>

      <ul className="divide-y divide-border rounded-lg border border-border">
        {invoices.map((inv) => {
          const disabled = !!currency && inv.currencyCode !== currency;
          const checked = selected.has(inv.id);
          return (
            <li key={inv.id}>
              <label
                className={`flex items-center gap-3 px-3 py-2.5 text-sm ${disabled ? "opacity-50" : "cursor-pointer hover:bg-accent/30"}`}
              >
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-primary"
                  checked={checked}
                  disabled={disabled || pay.isPending}
                  onChange={() => toggle(inv)}
                  aria-label={`Pay invoice #${inv.number}`}
                />
                <span className="font-medium text-foreground">#{inv.number}</span>
                <span className="text-muted-foreground text-xs">
                  {inv.dueDate ? `Due ${formatDate(inv.dueDate)}` : ""}
                </span>
                <span className="ml-auto font-medium text-foreground">
                  {money(Number(inv.amountDue), inv.symbol, inv.symbolPosition)}
                </span>
              </label>
            </li>
          );
        })}
      </ul>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-sm">
          <span className="text-muted-foreground">
            {chosen.length} selected ·{" "}
          </span>
          <span className="font-semibold text-foreground">{money(total, sym, pos)}</span>
          {discount > 0 && (
            <span className="text-xs text-muted-foreground">
              {" "}
              (includes {money(discount, sym, pos)} early-payment discount)
            </span>
          )}
          {chosen.length > 0 && cardSurcharge > 0 && (
            <p className="text-xs text-muted-foreground">
              A {cardSurcharge}% card fee is added at checkout.
            </p>
          )}
        </div>
        <div className="flex gap-2">
          {bankSurcharge !== undefined && (
            <Button
              variant="outline"
              size="sm"
              disabled={chosen.length === 0 || pay.isPending}
              onClick={() => start("bank_debit")}
            >
              <Landmark className="h-4 w-4 mr-1.5" />
              Pay by bank{bankSurcharge > 0 ? ` (+${bankSurcharge}%)` : ""}
            </Button>
          )}
          <Button
            size="sm"
            disabled={chosen.length === 0 || pay.isPending}
            onClick={() => start("card")}
          >
            <CreditCard className="h-4 w-4 mr-1.5" />
            {pay.isPending ? "Starting checkout…" : `Pay ${chosen.length || ""} by card`.replace("  ", " ")}
          </Button>
        </div>
      </div>
    </div>
  );
}
