import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { api, HydrateClient } from "@/trpc/server";
import { WebhooksSettings } from "@/components/settings/WebhooksSettings";

export const dynamic = "force-dynamic";

export default async function WebhooksSettingsPage() {
  void api.webhooks.list.prefetch();

  return (
    <HydrateClient>
      <div className="space-y-5">
        <div>
          <Link
            href="/settings"
            className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors mb-3"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Settings
          </Link>
          <h1 className="text-2xl font-bold tracking-tight">Webhooks</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Send signed events to Zapier, Make, n8n or your own app when invoices and clients change.{" "}
            <a
              href="https://github.com/mlaplante/LWD-Invoices/blob/main/docs/webhooks.md"
              className="underline underline-offset-2"
              target="_blank"
              rel="noreferrer"
            >
              How to check signatures
            </a>
          </p>
        </div>
        <WebhooksSettings />
      </div>
    </HydrateClient>
  );
}
