import { describe, it, expect } from "vitest";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  createGuardedLookup,
  generateWebhookSecret,
  postWebhook,
  signWebhookBody,
} from "@/server/services/webhook-http";
import type { Resolver } from "@/server/services/webhook-url-guard";

/** The receiver-side check documented in docs/webhooks.md. */
function verify(secret: string, header: string, rawBody: string, nowSeconds: number): boolean {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const t = Number(parts.t);
  if (!t || Math.abs(nowSeconds - t) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(parts.v1 ?? "", "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

describe("webhook signing", () => {
  it("generates distinct, prefixed, high-entropy secrets", () => {
    const a = generateWebhookSecret();
    const b = generateWebhookSecret();
    expect(a).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it("produces a signature the documented receiver check accepts", () => {
    const secret = generateWebhookSecret();
    const body = JSON.stringify({ id: "evt_1", name: "invoice.sent" });
    const header = signWebhookBody(secret, body, 1_700_000_000);
    expect(header).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
    expect(verify(secret, header, body, 1_700_000_010)).toBe(true);
  });

  it("fails verification for a changed body, wrong secret or stale timestamp", () => {
    const secret = generateWebhookSecret();
    const body = '{"a":1}';
    const header = signWebhookBody(secret, body, 1_700_000_000);
    expect(verify(secret, header, '{"a":2}', 1_700_000_000)).toBe(false);
    expect(verify(generateWebhookSecret(), header, body, 1_700_000_000)).toBe(false);
    expect(verify(secret, header, body, 1_700_000_000 + 3600)).toBe(false);
  });

  it("binds the timestamp into the signature", () => {
    const secret = "whsec_test";
    const body = "{}";
    const sig1 = signWebhookBody(secret, body, 1).split("v1=")[1];
    const sig2 = signWebhookBody(secret, body, 2).split("v1=")[1];
    expect(sig1).not.toBe(sig2);
  });
});

describe("createGuardedLookup", () => {
  const resolverFor =
    (addresses: string[]): Resolver =>
    async () =>
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

  function run(resolver: Resolver, all: boolean) {
    const lookup = createGuardedLookup(resolver);
    return new Promise<{ err: Error | null; address: unknown; family?: number }>((resolve) => {
      lookup("hooks.example.com", { all } as never, ((err: Error | null, address: unknown, family?: number) =>
        resolve({ err, address, family })) as never);
    });
  }

  it("hands back a public address", async () => {
    const out = await run(resolverFor(["93.184.216.34"]), false);
    expect(out.err).toBeNull();
    expect(out.address).toBe("93.184.216.34");
    expect(out.family).toBe(4);
  });

  it("hands back the full list when asked for all", async () => {
    const out = await run(resolverFor(["93.184.216.34", "2606:4700:4700::1111"]), true);
    expect(out.err).toBeNull();
    expect(out.address).toHaveLength(2);
  });

  it("errors instead of connecting to a private address", async () => {
    const out = await run(resolverFor(["10.0.0.7"]), false);
    expect(out.err).toBeInstanceOf(Error);
    expect(out.err?.message).toMatch(/private or reserved/);
  });
});

describe("postWebhook", () => {
  it("refuses a disallowed URL without touching the network", async () => {
    const res = await postWebhook({ url: "http://127.0.0.1/hook", body: "{}", headers: {} });
    expect(res.ok).toBe(false);
    expect(res.status).toBeNull();
    expect(res.error).toContain("https://");
  });

  it("refuses at connect time when the host resolves to a private address", async () => {
    const res = await postWebhook({
      url: "https://rebind.example.com/hook",
      body: "{}",
      headers: {},
      resolver: async () => [{ address: "127.0.0.1", family: 4 }],
      timeoutMs: 2_000,
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBeNull();
    expect(res.error).toMatch(/private or reserved/);
  });
});
