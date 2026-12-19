"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Merge } from "lucide-react";
import { trpc } from "@/trpc/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

type Props = {
  /** The client being viewed: the one that is kept. */
  clientId: string;
  clientName: string;
};

/**
 * "Merge a duplicate into this client": pick the duplicate, review what
 * moves, confirm. The duplicate is deleted afterwards.
 */
export function MergeClientButton({ clientId, clientName }: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [mergeId, setMergeId] = useState<string | null>(null);

  const { data: candidates } = trpc.clients.list.useQuery(
    { page: 1, pageSize: 20, includeArchived: true, search: search || undefined },
    { enabled: open },
  );
  const preview = trpc.clients.mergePreview.useQuery(
    { keepId: clientId, mergeId: mergeId ?? "" },
    { enabled: open && mergeId !== null },
  );
  const merge = trpc.clients.merge.useMutation({
    onSuccess: (res) => {
      toast.success(`Merged ${res.mergedClientName} into ${clientName}`);
      if (res.autoChargeTurnedOff) toast.warning("Auto-charge was turned off for this client.");
      setOpen(false);
      setMergeId(null);
      router.refresh();
    },
    onError: (err) => toast.error(err.message),
  });

  const options = (candidates?.items ?? []).filter((c) => c.id !== clientId);

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Merge className="w-3.5 h-3.5 mr-1.5" />
        Merge duplicate
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setMergeId(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Merge a duplicate into {clientName}</DialogTitle>
            <DialogDescription>
              Everything from the duplicate moves to {clientName}, then the duplicate is deleted. This can&apos;t be undone.
            </DialogDescription>
          </DialogHeader>

          {mergeId === null ? (
            <div className="space-y-2">
              <Input placeholder="Search clients" value={search} onChange={(e) => setSearch(e.target.value)} />
              <div className="max-h-64 overflow-auto rounded border border-border divide-y divide-border/40">
                {options.length === 0 ? (
                  <p className="p-3 text-sm text-muted-foreground">No other clients match.</p>
                ) : (
                  options.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="block w-full px-3 py-2 text-left text-sm hover:bg-accent/30"
                      onClick={() => setMergeId(c.id)}
                    >
                      <span className="font-medium">{c.name}</span>
                      {c.email && <span className="ml-2 text-muted-foreground">{c.email}</span>}
                    </button>
                  ))
                )}
              </div>
            </div>
          ) : preview.isLoading ? (
            <p className="text-sm text-muted-foreground">Checking what will move…</p>
          ) : preview.data ? (
            <div className="space-y-2 text-sm">
              <p>
                <span className="font-medium">{preview.data.merge.name}</span> will be merged into{" "}
                <span className="font-medium">{preview.data.keep.name}</span> and then deleted.
              </p>
              <ul className="list-disc pl-5 text-muted-foreground space-y-0.5">
                <li>{preview.data.invoices} invoices and estimates move</li>
                <li>{preview.data.projects} projects move</li>
                {preview.data.hasRetainer && <li>The retainer balance and history move</li>}
                <li>Credit balances add up; CC emails, tags and notes are combined</li>
                <li>Contact details {clientName} is missing are copied over</li>
                <li>The duplicate&apos;s client portal link stops working; its invoice links open {clientName}&apos;s portal</li>
                {preview.data.passphraseWillCarryOver && (
                  <li>The duplicate&apos;s portal passphrase now protects {clientName}&apos;s portal too</li>
                )}
                {preview.data.keepHasPassphrase && (
                  <li>The duplicate&apos;s invoice links will ask for {clientName}&apos;s portal passphrase</li>
                )}
              </ul>
              {preview.data.autoChargeWillTurnOff && (
                <p className="rounded bg-warning/10 p-2 text-warning-foreground">
                  Only one of the two clients has auto-charge on, so it will be turned off for {clientName}. Turn it
                  back on afterwards if the client has agreed to autopay for all their invoices.
                </p>
              )}
              {preview.data.savedPaymentMethodsWillBeRemoved > 0 && (
                <p className="rounded bg-warning/10 p-2 text-warning-foreground">
                  {preview.data.savedPaymentMethodsWillBeRemoved} saved payment method(s) belong to a different Stripe customer
                  and will be removed. The client can save a card again when they next pay.
                </p>
              )}
            </div>
          ) : (
            <p className="text-sm text-destructive">{preview.error?.message ?? "Couldn't load the merge preview."}</p>
          )}

          <DialogFooter>
            {mergeId !== null && (
              <Button variant="ghost" onClick={() => setMergeId(null)} disabled={merge.isPending}>
                Back
              </Button>
            )}
            <Button
              variant="destructive"
              disabled={mergeId === null || !preview.data || merge.isPending}
              onClick={() => {
                if (mergeId) merge.mutate({ keepId: clientId, mergeId });
              }}
            >
              {merge.isPending ? "Merging…" : "Merge and delete duplicate"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
