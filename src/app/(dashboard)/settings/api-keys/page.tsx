import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { api, HydrateClient } from "@/trpc/server";
import { ApiKeysSettings } from "@/components/settings/ApiKeysSettings";

export const dynamic = "force-dynamic";

export default async function ApiKeysSettingsPage() {
  void api.apiKeys.list.prefetch();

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
          <h1 className="text-2xl font-bold tracking-tight">API keys</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Keys let another app find and add clients, projects and draft invoices. They can never send an invoice or take a payment.{" "}
            <a
              href="https://github.com/mlaplante/LWD-Invoices/blob/main/docs/api.md"
              className="underline underline-offset-2"
              target="_blank"
              rel="noreferrer"
            >
              How to use the API
            </a>
          </p>
        </div>
        <ApiKeysSettings />
      </div>
    </HydrateClient>
  );
}
