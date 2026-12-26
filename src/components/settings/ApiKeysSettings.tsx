"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Copy, Plus } from "lucide-react";
import { trpc } from "@/trpc/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import {
  API_KEY_EXPIRY_MONTHS,
  API_SCOPES,
  DEFAULT_API_KEY_EXPIRY_MONTHS,
  apiKeyStatus,
  type ApiKeyStatus,
  type ApiScope,
} from "@/lib/api-scopes";

type ExpiryMonths = (typeof API_KEY_EXPIRY_MONTHS)[number];

const STATUS_BADGE: Record<ApiKeyStatus, { label: string; variant: "success" | "warning" | "destructive" | "secondary" }> = {
  active: { label: "active", variant: "success" },
  expiring: { label: "expires soon", variant: "warning" },
  expired: { label: "expired", variant: "destructive" },
  revoked: { label: "revoked", variant: "secondary" },
};

function KeyNotice({ value, onDone }: { value: string; onDone: () => void }) {
  return (
    <div className="rounded-[10px] border border-warning/40 bg-warning/5 p-4 space-y-2">
      <p className="text-sm font-medium">Copy your new key now</p>
      <p className="text-xs text-muted-foreground">
        It&apos;s shown this once. Keep it as a secret in the app that will use it. If you lose it, revoke it and create another.
      </p>
      <div className="flex items-center gap-2">
        <code className="flex-1 truncate rounded bg-muted px-2 py-1 text-xs">{value}</code>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            void navigator.clipboard.writeText(value).then(
              () => toast.success("Key copied"),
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

function KeyForm({ onCreated, onCancel }: { onCreated: (key: string) => void; onCancel: () => void }) {
  const utils = trpc.useUtils();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<ApiScope[]>([]);
  const [months, setMonths] = useState<ExpiryMonths>(DEFAULT_API_KEY_EXPIRY_MONTHS);
  const create = trpc.apiKeys.create.useMutation({
    onSuccess: (res) => {
      void utils.apiKeys.list.invalidate();
      onCreated(res.key);
    },
    onError: (err) => toast.error(err.message),
  });

  return (
    <form
      className="rounded-[10px] border border-border bg-card p-5 space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate({ name, scopes, expiresInMonths: months });
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="api-key-name">Name</Label>
        <Input
          id="api-key-name"
          maxLength={60}
          placeholder="Handoff"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />
        <p className="text-xs text-muted-foreground">
          The app that will use it. The activity log shows its changes as &ldquo;API key: {name.trim() || "Handoff"}&rdquo;.
        </p>
      </div>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium mb-2">What it can do</legend>
        <div className="grid gap-1.5 sm:grid-cols-2">
          {API_SCOPES.map((s) => (
            <label key={s.name} className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={scopes.includes(s.name)}
                onChange={(e) =>
                  setScopes(e.target.checked ? [...scopes, s.name] : scopes.filter((v) => v !== s.name))
                }
              />
              <span>
                {s.label} <code className="text-xs text-muted-foreground">{s.name}</code>
                <span className="block text-xs text-muted-foreground">{s.description}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="space-y-1.5">
        <Label htmlFor="api-key-expiry">Expires after</Label>
        <select
          id="api-key-expiry"
          className="block h-9 rounded-md border border-input bg-background px-3 text-sm"
          value={months}
          onChange={(e) => {
            const next = API_KEY_EXPIRY_MONTHS.find((m) => m === Number(e.target.value));
            if (next) setMonths(next);
          }}
        >
          {API_KEY_EXPIRY_MONTHS.map((m) => (
            <option key={m} value={m}>
              {m} months
            </option>
          ))}
        </select>
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={create.isPending || scopes.length === 0 || !name.trim()}>
          {create.isPending ? "Creating…" : "Create key"}
        </Button>
      </div>
    </form>
  );
}

export function ApiKeysSettings() {
  const utils = trpc.useUtils();
  const { data: keys = [], isLoading, error } = trpc.apiKeys.list.useQuery();
  const [showForm, setShowForm] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [revokeId, setRevokeId] = useState<string | null>(null);

  const revoke = trpc.apiKeys.revoke.useMutation({
    onSuccess: () => {
      toast.success("Key revoked");
      void utils.apiKeys.list.invalidate();
      setRevokeId(null);
    },
    onError: (err) => {
      toast.error(err.message);
      setRevokeId(null);
    },
  });

  if (error) {
    return (
      <p className="text-center py-10 text-sm text-muted-foreground">
        {error.data?.code === "FORBIDDEN" ? "Only the organization's owner can manage API keys." : error.message}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      {newKey && <KeyNotice value={newKey} onDone={() => setNewKey(null)} />}

      {showForm ? (
        <KeyForm
          onCreated={(k) => {
            setShowForm(false);
            setNewKey(k);
          }}
          onCancel={() => setShowForm(false)}
        />
      ) : (
        <div className="flex justify-end">
          <Button size="sm" onClick={() => setShowForm(true)}>
            <Plus className="w-4 h-4 mr-1.5" />
            Create key
          </Button>
        </div>
      )}

      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : keys.length === 0 ? (
        <div className="text-center py-10 text-sm text-muted-foreground">
          No API keys yet. Create one for each app that needs to add clients, projects or draft invoices.
        </div>
      ) : (
        <div className="space-y-3">
          {keys.map((k) => {
            const status = apiKeyStatus(k);
            const badge = STATUS_BADGE[status];
            return (
              <div
                key={k.id}
                className="rounded-[10px] border border-border bg-card px-5 py-3.5 flex flex-wrap items-center gap-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-sm truncate">
                    {k.name} <code className="text-xs text-muted-foreground">{k.prefix}…</code>
                  </p>
                  <p className="text-xs text-muted-foreground mt-1">{k.scopes.join(", ")}</p>
                  <p className="text-xs text-muted-foreground mt-1">
                    {status === "expired" ? "Expired" : "Expires"} {k.expiresAt.toLocaleDateString()} ·{" "}
                    {k.lastUsedAt ? `Last used ${k.lastUsedAt.toLocaleString()}` : "Never used"}
                  </p>
                  {status === "expiring" && (
                    <p className="text-xs text-warning-foreground mt-1">
                      Create a new key and switch the app to it before this one stops working.
                    </p>
                  )}
                </div>
                <Badge variant={badge.variant}>{badge.label}</Badge>
                {status !== "revoked" && status !== "expired" && (
                  <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setRevokeId(k.id)}>
                    Revoke
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={revokeId !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeId(null);
        }}
        title="Revoke API key"
        description="The app using this key stops working at once. This can't be undone."
        onConfirm={() => {
          if (revokeId) revoke.mutate({ id: revokeId });
        }}
        loading={revoke.isPending}
        destructive
      />
    </div>
  );
}
