import { createHmac, randomBytes } from "node:crypto";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import {
  BlockedAddressError,
  checkWebhookUrl,
  resolvePublicAddresses,
  systemResolver,
  type Resolver,
} from "./webhook-url-guard";

/**
 * Signing and HTTP transport for outbound webhooks.
 *
 * Signature scheme (documented for receivers in docs/webhooks.md):
 *   LWD-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, `${t}.${body}`)>
 * The timestamp is inside the signed string so a captured request can't be
 * replayed later with a fresh `t`.
 */

export const WEBHOOK_TIMEOUT_MS = 10_000;
export const MAX_RESPONSE_CHARS = 1_000;
export const WEBHOOK_USER_AGENT = "LWD-Invoices-Webhooks/1.0";

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export function signWebhookBody(secret: string, body: string, timestamp: number): string {
  const sig = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

/**
 * A `lookup` for node:https that only ever connects to public addresses.
 * The check runs inside the socket's own DNS resolution, so the address that
 * was checked is the address that is dialled — no window between "check the
 * host" and "connect" for DNS rebinding to slip a private address in.
 */
export function createGuardedLookup(resolver: Resolver = systemResolver): LookupFunction {
  return (hostname, options, callback) => {
    resolvePublicAddresses(hostname, resolver).then(
      (addresses) => {
        const wantAll = typeof options === "object" && options !== null && options.all === true;
        if (wantAll) {
          (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      },
      (err: Error) => callback(err as NodeJS.ErrnoException, "", 0),
    );
  };
}

export interface WebhookHttpResult {
  /** HTTP status, or null when no response arrived. */
  status: number | null;
  /** First MAX_RESPONSE_CHARS of the response body. */
  body: string | null;
  /** Why the delivery failed; null on a 2xx. */
  error: string | null;
  ok: boolean;
}

export interface PostWebhookOptions {
  url: string;
  body: string;
  headers: Record<string, string>;
  resolver?: Resolver;
  timeoutMs?: number;
}

/**
 * POSTs `body` to `url`. Never throws: every outcome comes back as a result.
 * Redirects are not followed (node:https doesn't), so a 3xx is a failure.
 */
export function postWebhook(opts: PostWebhookOptions): Promise<WebhookHttpResult> {
  const checked = checkWebhookUrl(opts.url);
  if (!checked.ok) {
    return Promise.resolve({ status: null, body: null, error: checked.error, ok: false });
  }
  const url = checked.url;
  const timeoutMs = opts.timeoutMs ?? WEBHOOK_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: WebhookHttpResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const req = httpsRequest(
      {
        protocol: "https:",
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(opts.body).toString(),
          "User-Agent": WEBHOOK_USER_AGENT,
          ...opts.headers,
        },
        lookup: createGuardedLookup(opts.resolver),
        // No pooled sockets: each delivery resolves and checks afresh.
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? null;
        let text = "";
        res.setEncoding("utf8");
        const done = () => {
          const ok = status !== null && status >= 200 && status < 300;
          finish({
            status,
            body: text || null,
            ok,
            error: ok
              ? null
              : status !== null && status >= 300 && status < 400
                ? `Answered ${status} (redirects are not followed)`
                : `Answered ${status ?? "nothing"}`,
          });
        };
        res.on("data", (chunk: string) => {
          if (text.length < MAX_RESPONSE_CHARS) {
            text += chunk;
          }
          if (text.length >= MAX_RESPONSE_CHARS) {
            text = text.slice(0, MAX_RESPONSE_CHARS);
            res.destroy();
            done();
          }
        });
        res.on("end", done);
        res.on("close", done);
        res.on("error", done);
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error("timeout"));
      finish({ status: null, body: null, ok: false, error: `No answer within ${timeoutMs / 1000} seconds` });
    }, timeoutMs);

    req.on("error", (err) => {
      const message =
        err instanceof BlockedAddressError
          ? err.message
          : `Could not connect (${(err as NodeJS.ErrnoException).code ?? err.message})`;
      finish({ status: null, body: null, ok: false, error: message });
    });

    req.end(opts.body);
  });
}
