import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const { list } = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock("@/trpc/client", () => {
  const useMutation = () => ({ mutate: vi.fn(), isPending: false });
  return {
    trpc: {
      useUtils: () => ({}),
      apiKeys: { list: { useQuery: list }, create: { useMutation }, revoke: { useMutation } },
    },
  };
});

import { ApiKeysSettings } from "@/components/settings/ApiKeysSettings";

const DAY = 86_400_000;
const key = (over: Record<string, unknown> = {}) => ({
  id: "k1",
  name: "Handoff",
  prefix: "lwd_abcdef",
  scopes: ["clients:read", "invoices:write"],
  expiresAt: new Date(Date.now() + 200 * DAY),
  lastUsedAt: null,
  revokedAt: null,
  createdAt: new Date(),
  ...over,
});
const render = () => renderToStaticMarkup(createElement(ApiKeysSettings));

describe("ApiKeysSettings", () => {
  beforeEach(() => list.mockReset());

  it("shows each key's name, prefix, scopes, expiry, last use and status", () => {
    list.mockReturnValue({ data: [key()], isLoading: false, error: null });
    const html = render();
    for (const text of ["Handoff", "lwd_abcdef…", "clients:read, invoices:write", "Expires", "Never used", "active", "Revoke"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("expires soon");
  });

  it("warns in the last 30 days", () => {
    list.mockReturnValue({ data: [key({ expiresAt: new Date(Date.now() + 29 * DAY) })], isLoading: false, error: null });
    expect(render()).toContain("expires soon");
    expect(render()).toContain("before this one stops working");
  });

  it("offers no Revoke on a dead key", () => {
    list.mockReturnValue({
      data: [key({ revokedAt: new Date() }), key({ id: "k2", expiresAt: new Date(0) })],
      isLoading: false,
      error: null,
    });
    const html = render();
    expect(html).toContain("revoked");
    expect(html).toContain("Expired");
    expect(html).not.toContain(">Revoke<");
  });

  it("tells anyone but the owner whose page it is", () => {
    list.mockReturnValue({ data: undefined, isLoading: false, error: { message: "x", data: { code: "FORBIDDEN" } } });
    const html = render();
    expect(html).toContain("Only the organization&#x27;s owner can manage API keys.");
    expect(html).not.toContain("Create key");
  });
});
