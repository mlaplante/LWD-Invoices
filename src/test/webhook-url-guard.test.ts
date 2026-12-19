import { describe, it, expect } from "vitest";
import {
  BlockedAddressError,
  checkWebhookUrl,
  isPublicIp,
  resolvePublicAddresses,
  type Resolver,
} from "@/server/services/webhook-url-guard";

describe("isPublicIp", () => {
  it.each([
    "8.8.8.8",
    "1.1.1.1",
    "104.16.0.1",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
  ])("allows public address %s", (ip) => {
    expect(isPublicIp(ip)).toBe(true);
  });

  it.each([
    "127.0.0.1",
    "127.1.2.3",
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "100.64.0.1", // CGNAT
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "198.18.0.1",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fd12:3456:789a::1",
    "ff02::1",
    "2001:db8::1",
    "::ffff:127.0.0.1", // IPv4-mapped loopback
    "::ffff:7f00:1", // same, hex form
    "::ffff:169.254.169.254",
    "64:ff9b::a9fe:a9fe", // NAT64 → 169.254.169.254
    "2002:c0a8:0101::1", // 6to4 → 192.168.1.1
    "fe80::1%eth0",
    "64:ff9b:1::a00:1", // local-use NAT64 → 10.0.0.1
    "::ffff:0:7f00:1", // SIIT → 127.0.0.1
    "3fff::1", // documentation
    "5f00::1", // SRv6
    "4000::1", // outside global unicast
    "not-an-ip",
    "",
  ])("blocks %s", (ip) => {
    expect(isPublicIp(ip)).toBe(false);
  });

  it("judges IPv4-mapped public addresses by their IPv4 part", () => {
    expect(isPublicIp("::ffff:8.8.8.8")).toBe(true);
  });
});

describe("checkWebhookUrl", () => {
  it("accepts a public https URL", () => {
    const r = checkWebhookUrl("https://hooks.zapier.com/hooks/catch/123/abc/");
    expect(r.ok).toBe(true);
  });

  it("accepts an explicit :443", () => {
    expect(checkWebhookUrl("https://example.org:443/x").ok).toBe(true);
  });

  it.each([
    ["http://hooks.example.com/x", "https://"],
    ["ftp://hooks.example.com/x", "https://"],
    ["https://user:pass@hooks.example.com/x", "user name"],
    ["https://hooks.example.com:8443/x", "443"],
    ["https://localhost/x", "public host"],
    ["https://intranet/x", "public host"],
    ["https://printer.local/x", "local"],
    ["https://db.internal/x", "local"],
    ["https://router.home.arpa/x", "local"],
    ["https://127.0.0.1/x", "private"],
    ["https://[::1]/x", "private"],
    ["https://169.254.169.254/latest/meta-data", "private"],
    ["https://10.1.2.3/", "private"],
    ["not a url", "valid"],
    ["", "Enter"],
  ])("rejects %s", (url, fragment) => {
    const r = checkWebhookUrl(url);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(fragment);
  });

  it("rejects over-long URLs", () => {
    const r = checkWebhookUrl(`https://example.com/${"a".repeat(3000)}`);
    expect(r.ok).toBe(false);
  });
});

describe("resolvePublicAddresses", () => {
  const fake =
    (map: Record<string, string[]>): Resolver =>
    async (host) =>
      (map[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

  it("returns the addresses of a public host", async () => {
    const out = await resolvePublicAddresses("hooks.example.com", fake({ "hooks.example.com": ["93.184.216.34"] }));
    expect(out).toEqual([{ address: "93.184.216.34", family: 4 }]);
  });

  it("refuses a host that resolves to a private address (DNS rebinding)", async () => {
    await expect(
      resolvePublicAddresses("evil.example.com", fake({ "evil.example.com": ["127.0.0.1"] })),
    ).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it("refuses a host with ANY private address in a mixed answer", async () => {
    await expect(
      resolvePublicAddresses("mixed.example.com", fake({ "mixed.example.com": ["93.184.216.34", "10.0.0.1"] })),
    ).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it("refuses a host that doesn't resolve", async () => {
    await expect(resolvePublicAddresses("nx.example.com", fake({}))).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it("refuses when the resolver throws", async () => {
    const failing: Resolver = async () => {
      throw new Error("ENOTFOUND");
    };
    await expect(resolvePublicAddresses("x.example.com", failing)).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it("checks IP literals without resolving", async () => {
    await expect(resolvePublicAddresses("[::1]")).rejects.toBeInstanceOf(BlockedAddressError);
    await expect(resolvePublicAddresses("8.8.8.8")).resolves.toEqual([{ address: "8.8.8.8", family: 4 }]);
  });
});
