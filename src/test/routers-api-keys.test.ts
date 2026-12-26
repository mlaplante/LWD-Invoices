import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/services/audit", () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));

import { apiKeysRouter } from "@/server/routers/apiKeys";
import { logAudit } from "@/server/services/audit";
import { hashToken } from "@/lib/secure-token";
import { apiKeyStatus, MAX_ACTIVE_API_KEYS_PER_ORG } from "@/lib/api-scopes";
import { createMockContext } from "./mocks/trpc-context";

const DAY = 86_400_000;

describe("apiKeys router", () => {
  let ctx: ReturnType<typeof createMockContext>;
  let caller: ReturnType<typeof apiKeysRouter.createCaller>;

  beforeEach(() => {
    vi.mocked(logAudit).mockClear();
    ctx = createMockContext({ userRole: "OWNER" });
    caller = apiKeysRouter.createCaller(ctx as never);
    ctx.db.apiKey.create.mockImplementation(async ({ data, select }: any) => {
      const row: Record<string, unknown> = { id: "key_1", lastUsedAt: null, revokedAt: null, createdAt: new Date(), ...data };
      return Object.fromEntries(Object.keys(select).map((k) => [k, row[k]]));
    });
  });

  it.each(["ADMIN", "ACCOUNTANT", "VIEWER"] as const)("%s can't list, create or revoke", async (userRole) => {
    const c = apiKeysRouter.createCaller(createMockContext({ userRole }) as never);
    await expect(c.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(c.create({ name: "X", scopes: ["clients:read"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(c.revoke({ id: "key_1" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("creates a key, returning it once and storing only its hash", async () => {
    const res = await caller.create({ name: " Handoff ", scopes: ["invoices:write", "clients:read"] });

    expect(res.key).toMatch(/^lwd_[0-9a-f]{64}$/);
    const { data } = ctx.db.apiKey.create.mock.calls[0][0];
    expect(data).toMatchObject({
      name: "Handoff",
      hash: hashToken(res.key),
      prefix: res.key.slice(0, 10),
      scopes: ["clients:read", "invoices:write"],
      organizationId: ctx.orgId,
      createdById: ctx.userId,
    });
    expect(JSON.stringify(data)).not.toContain(res.key);
    expect(res.apiKey).not.toHaveProperty("hash");
    expect(JSON.stringify(vi.mocked(logAudit).mock.calls)).not.toContain(res.key);
    expect(JSON.stringify(vi.mocked(logAudit).mock.calls)).not.toContain(data.hash);
  });

  it("expires after 12 months unless told otherwise", async () => {
    await caller.create({ name: "X", scopes: ["clients:read"] });
    await caller.create({ name: "X", scopes: ["clients:read"], expiresInMonths: 3 });
    const [year, quarter] = ctx.db.apiKey.create.mock.calls.map(
      ([args]: any) => (args.data.expiresAt.getTime() - Date.now()) / DAY,
    );
    expect(year).toBeGreaterThan(363);
    expect(year).toBeLessThan(367);
    expect(quarter).toBeGreaterThan(88);
    expect(quarter).toBeLessThan(93);
  });

  it("refuses an unknown scope, no scope, and an expiry it doesn't offer", async () => {
    await expect(caller.create({ name: "X", scopes: ["invoices:send" as never] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.create({ name: "X", scopes: [] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.create({ name: "X", scopes: ["clients:read"], expiresInMonths: 120 as never }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("caps active keys", async () => {
    ctx.db.apiKey.count.mockResolvedValue(MAX_ACTIVE_API_KEYS_PER_ORG);
    await expect(caller.create({ name: "X", scopes: ["clients:read"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(ctx.db.apiKey.create).not.toHaveBeenCalled();
  });

  it("never selects the hash for the list", async () => {
    await caller.list();
    const args = ctx.db.apiKey.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ organizationId: ctx.orgId });
    expect(args.select).not.toHaveProperty("hash");
  });

  it("revokes only a key of this organization, and only once", async () => {
    ctx.db.apiKey.findFirst.mockResolvedValueOnce(null);
    await expect(caller.revoke({ id: "other" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(ctx.db.apiKey.findFirst.mock.calls[0][0].where).toEqual({ id: "other", organizationId: ctx.orgId });

    ctx.db.apiKey.findFirst.mockResolvedValueOnce({ id: "key_1", name: "Handoff", prefix: "lwd_abcdef", revokedAt: null });
    await caller.revoke({ id: "key_1" });
    expect(ctx.db.apiKey.update.mock.calls[0][0].data.revokedAt).toBeInstanceOf(Date);

    ctx.db.apiKey.findFirst.mockResolvedValueOnce({ id: "key_1", name: "Handoff", prefix: "lwd_abcdef", revokedAt: new Date() });
    await caller.revoke({ id: "key_1" });
    expect(ctx.db.apiKey.update).toHaveBeenCalledTimes(1);
  });
});

describe("apiKeyStatus", () => {
  const now = new Date("2027-01-15T12:00:00Z");
  const inDays = (n: number) => new Date(now.getTime() + n * DAY);

  it.each([
    [31, null, "active"],
    [30, null, "expiring"],
    [0.01, null, "expiring"],
    [0, null, "expired"],
    [-1, null, "expired"],
    [100, now, "revoked"],
    [-1, now, "revoked"],
  ])("%s days left, revoked %s: %s", (days, revokedAt, status) => {
    expect(apiKeyStatus({ expiresAt: inDays(days), revokedAt }, now)).toBe(status);
  });
});
