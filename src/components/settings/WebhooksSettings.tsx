"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Copy, Plus, RefreshCw, Send, Trash2, ChevronDown, ChevronRight, KeyRound } from "lucide-react";
import { trpc } from "@/trpc/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { WEBHOOK_EVENTS, WEBHOOK_EVENT_NAMES } from "@/lib/webhook-events";

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function statusVariant(status: string): "success" | "destructive" | "warning" {
  if (status === "SUCCEEDED") return "success";
  if (status === "FAILED") return "destructive";
  return "warning";
}

function SecretNotice({ secret, onDone }: { secret: string; onDone: () => void }) {
  return (
    <div className="rounded-[10px] border border-warning/40 bg-warning/5 p-4 space-y-2">
      <p className="text-sm font-medium">Copy your signing secret now</p>
      <p className="text-xs text-muted-foreground">
        It&apos;s shown this once. Use it to check the LWD-Signature header on each request. If you lose it, roll a new one.
      </p>
      <div className="flex items-center gap-2">
        <code className="flex-1 truncate rounded bg-muted px-2 py-1 text-xs">{secret}</code>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            void navigator.clipboard.writeText(secret).then(
              () => toast.success("Secret copied"),
              () => toast.error("Couldn't copy. Select the text and copy it."),
            );
          }}
        >
          <Copy className="w-3.5 h-3.5 mr-1.5" />
          Copy
        </Button>
        <Button size="sm" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

function EventPicker({ value, onChange }: { value: string[]; onChange: (next: string[]) => void }) {
  const all = value.length === WEBHOOK_EVENT_NAMES.length;
  return (
    <div className="space-y-2">
      <label className="flex items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          checked={all}
          onChange={(e) => onChange(e.target.checked ? [...WEBHOOK_EVENT_NAMES] : [])}
        />
        All events
      </label>
      <div className="grid gap-1.5 sm:grid-cols-2">
        {WEBHOOK_EVENTS.map((e) => (
          <label key={e.name} className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={value.includes(e.name)}
              onChange={(ev) =>
                onChange(ev.target.checked ? [...value, e.name] : value.filter((v) => v !== e.name))
              }
            />
            <span>
              <code className="text-xs">{e.name}</code>
              <span className="block text-xs text-muted-foreground">{e.description}</span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

function WebhookForm({ onCreated, onCancel }: { onCreated: (secret: string) => void; onCancel: () => void }) {
  const utils = trpc.useUtils();
  const [url, setUrl] = useState("");
  const [description, setDescription] = useState("");
  const [events, setEvents] = useState<string[]>([]);
  const create = trpc.webhooks.create.useMutation({
    onSuccess: (res) => {
      void utils.webhooks.list.invalidate();
      onCreated(res.secret);
    },
    onError: (err) => toast.error(err.message),
  });

  return (
    <form
      className="rounded-[10px] border border-border bg-card p-5 space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate({ url, events, description: description || undefined });
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="webhook-url">URL</Label>
        <Input
          id="webhook-url"
          type="url"
          placeholder="https://hooks.zapier.com/hooks/catch/…"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          required
        />
        <p className="text-xs text-muted-foreground">
          A public https:// address. Local and private network addresses are refused.
        </p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="webhook-description">Description (optional)</Label>
        <Input
          id="webhook-description"
          maxLength={200}
          placeholder="Zapier: new invoices to Slack"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
      <EventPicker value={events} onChange={setEvents} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={create.isPending || events.length === 0 || !url}>
          {create.isPending ? "Adding…" : "Add webhook"}
        </Button>
      </div>
    </form>
  );
}

function DeliveryLog({ webhookId }: { webhookId: string }) {
  const utils = trpc.useUtils();
  const { data: deliveries = [], isLoading } = trpc.webhooks.deliveries.useQuery({ webhookId });
  const [openId, setOpenId] = useState<string | null>(null);
  const redeliver = trpc.webhooks.redeliver.useMutation({
    onSuccess: () => {
      toast.success("Queued for redelivery");
      void utils.webhooks.deliveries.invalidate({ webhookId });
    },
    onError: (err) => toast.error(err.message),
  });

  if (isLoading) return <p className="text-xs text-muted-foreground px-5 py-3">Loading deliveries…</p>;
  if (deliveries.length === 0) {
    return <p className="text-xs text-muted-foreground px-5 py-3">No deliveries yet.</p>;
  }
  return (
    <div className="divide-y divide-border/40 border-t border-border/60">
      {deliveries.map((d) => (
        <div key={d.id} className="px-5 py-2.5 text-xs">
          <div className="flex items-center gap-3">
            <button
              type="button"
              className="text-muted-foreground"
              onClick={() => setOpenId(openId === d.id ? null : d.id)}
              aria-label="Show delivery details"
            >
              {openId === d.id ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            </button>
            <code>{d.eventName}</code>
            <Badge variant={statusVariant(d.status)}>{d.status.toLowerCase()}</Badge>
            <span className="text-muted-foreground">
              {d.responseStatus ? `HTTP ${d.responseStatus}` : d.error ?? ""}
            </span>
            <span className="ml-auto text-muted-foreground">{new Date(d.createdAt).toLocaleString()}</span>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2"
              disabled={redeliver.isPending}
              onClick={() => redeliver.mutate({ deliveryId: d.id })}
            >
              Redeliver
            </Button>
          </div>
          {openId === d.id && (
            <div className="mt-2 space-y-2 pl-6">
              <p className="text-muted-foreground">
                Attempts: {d.attempts}
                {d.error ? ` · ${d.error}` : ""}
              </p>
              <pre className="max-h-48 overflow-auto rounded bg-muted p-2">{JSON.stringify(d.payload, null, 2)}</pre>
              {d.responseBody && (
                <pre className="max-h-32 overflow-auto rounded bg-muted p-2 whitespace-pre-wrap">{d.responseBody}</pre>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export function WebhooksSettings() {
  const utils = trpc.useUtils();
  const { data: webhooks = [], isLoading } = trpc.webhooks.list.useQuery();
  const [showForm, setShowForm] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [openLog, setOpenLog] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [rollId, setRollId] = useState<string | null>(null);
  const [editEventsId, setEditEventsId] = useState<string | null>(null);
  const [editEvents, setEditEvents] = useState<string[]>([]);

  const invalidate = () => void utils.webhooks.list.invalidate();
  const update = trpc.webhooks.update.useMutation({
    onSuccess: () => {
      invalidate();
      setEditEventsId(null);
    },
    onError: (err) => toast.error(err.message),
  });
  const remove = trpc.webhooks.delete.useMutation({
    onSuccess: () => {
      toast.success("Webhook deleted");
      invalidate();
      setDeleteId(null);
    },
    onError: (err) => {
      toast.error(err.message);
      setDeleteId(null);
    },
  });
  const roll = trpc.webhooks.rollSecret.useMutation({
    onSuccess: (res) => {
      setSecret(res.secret);
      setRollId(null);
    },
    onError: (err) => {
      toast.error(err.message);
      setRollId(null);
    },
  });
  const test = trpc.webhooks.sendTest.useMutation({
    onSuccess: (res, vars) => {
      if (res.ok) toast.success(`Test delivered (HTTP ${res.status})`);
      else toast.error(`Test failed: ${res.error ?? "no answer"}`);
      void utils.webhooks.deliveries.invalidate({ webhookId: vars.id });
      invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  return (
    <div className="space-y-4">
      {secret && <SecretNotice secret={secret} onDone={() => setSecret(null)} />}

      {showForm ? (
        <WebhookForm
          onCreated={(s) => {
            setShowForm(false);
            setSecret(s);
          }}
          onCancel={() => setShowForm(false)}
        />
      ) : (
        <div className="flex justify-end">
          <Button size="sm" onClick={() => setShowForm(true)}>
            <Plus className="w-4 h-4 mr-1.5" />
            Add webhook
          </Button>
        </div>
      )}

      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : webhooks.length === 0 ? (
        <div className="text-center py-10 text-sm text-muted-foreground">
          No webhooks yet. Add one to send events to Zapier, Make, n8n or your own app.
        </div>
      ) : (
        <div className="space-y-3">
          {webhooks.map((w) => (
            <div key={w.id} className="rounded-[10px] border border-border bg-card overflow-hidden">
              <div className="px-5 py-3.5 flex flex-wrap items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-sm truncate">{hostOf(w.url)}</p>
                  <p className="text-xs text-muted-foreground truncate">{w.description || w.url}</p>
                  <p className="text-xs text-muted-foreground mt-1">
                    {w.events.length === WEBHOOK_EVENT_NAMES.length ? "All events" : w.events.join(", ")}
                  </p>
                </div>
                {w.lastDelivery && <Badge variant={statusVariant(w.lastDelivery.status)}>last: {w.lastDelivery.status.toLowerCase()}</Badge>}
                <div className="flex items-center gap-2">
                  <Switch
                    checked={w.isActive}
                    onCheckedChange={(checked) => update.mutate({ id: w.id, isActive: checked })}
                    aria-label={w.isActive ? "Turn webhook off" : "Turn webhook on"}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={test.isPending || !w.isActive}
                    onClick={() => test.mutate({ id: w.id })}
                  >
                    <Send className="w-3.5 h-3.5 mr-1.5" />
                    Send test
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setEditEventsId(editEventsId === w.id ? null : w.id);
                      setEditEvents(w.events);
                    }}
                  >
                    Events
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setOpenLog(openLog === w.id ? null : w.id)}>
                    <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
                    Deliveries
                  </Button>
                  <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setRollId(w.id)} aria-label="Roll signing secret">
                    <KeyRound className="w-3.5 h-3.5" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7 text-destructive hover:text-destructive"
                    onClick={() => setDeleteId(w.id)}
                    aria-label="Delete webhook"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </Button>
                </div>
              </div>
              {editEventsId === w.id && (
                <div className="border-t border-border/60 px-5 py-4 space-y-3">
                  <EventPicker value={editEvents} onChange={setEditEvents} />
                  <div className="flex justify-end gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setEditEventsId(null)}>
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      disabled={update.isPending || editEvents.length === 0}
                      onClick={() => update.mutate({ id: w.id, events: editEvents })}
                    >
                      Save events
                    </Button>
                  </div>
                </div>
              )}
              {openLog === w.id && <DeliveryLog webhookId={w.id} />}
            </div>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={deleteId !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteId(null);
        }}
        title="Delete webhook"
        description="Events stop going to this URL, and its delivery log is deleted."
        onConfirm={() => {
          if (deleteId) remove.mutate({ id: deleteId });
        }}
        loading={remove.isPending}
        destructive
      />
      <ConfirmDialog
        open={rollId !== null}
        onOpenChange={(open) => {
          if (!open) setRollId(null);
        }}
        title="Roll signing secret"
        description="The old secret stops working at once. Update your receiving app with the new one."
        onConfirm={() => {
          if (rollId) roll.mutate({ id: rollId });
        }}
        loading={roll.isPending}
      />
    </div>
  );
}
