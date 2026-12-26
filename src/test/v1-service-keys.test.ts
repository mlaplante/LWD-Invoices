import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@/generated/prisma";

const { db, getUser } = vi.hoisted(() => {
  const model = () => ({
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    update: vi.fn(),
    deleteMany: vi.fn(),
    count: vi.fn().mockResolvedValue(0),
  });
  const client = {
    apiKey: model(),
    apiIdempotencyKey: model(),
    externalRef: model(),
    client: model(),
    project: model(),
    invoice: model(),
    auditLog: model(),
    outboundWebhook: model(),
    user: model(),
    userOrganization: model(),
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  return { db: client, getUser: vi.fn() };
});

vi.mock("@/server/db", () => ({ db }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ auth: { getUser } }) }));

import { clearRateLimits } from "@/app/api/v1/auth";
import { hashToken } from "@/lib/secure-token";
import * as clients from "@/app/api/v1/clients/route";
import * as client from "@/app/api/v1/clients/[id]/route";
import * as projects from "@/app/api/v1/projects/route";
import * as project from "@/app/api/v1/projects/[id]/route";
import * as invoices from "@/app/api/v1/invoices/route";
import * as invoice from "@/app/api/v1/invoices/[id]/route";
import * as briefing from "@/app/api/v1/reports/weekly-briefing/route";
import { addDays, todayIn } from "@/app/api/v1/invoice-fields";
import { API_SCOPE_NAMES } from "@/lib/api-scopes";

const KEY = `lwd_${"ab".repeat(32)}`;
const NOW = "2027-01-15T14:03:22.418Z";

function keyRow(over: Record<string, unknown> = {}) {
  return {
    id: "key_1",
    name: "Handoff",
    scopes: [...API_SCOPE_NAMES],
    organizationId: "org_a",
    expiresAt: new Date(Date.now() + 86_400_000),
    lastUsedAt: new Date(),
    revokedAt: null,
    ...over,
  };
}

function request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(new URL(`http://localhost/api/v1/${path}`), {
    method,
    headers: { authorization: `Bearer ${KEY}`, ...(method === "POST" ? { "idempotency-key": "k1" } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}
const params = { params: Promise.resolve({ id: "rec_1" }) };

/** Every write, with a body that would pass. */
const WRITES = [
  ["POST clients", () => clients.POST(request("POST", "clients", { name: "Acme" }))],
  ["PATCH clients", () => client.PATCH(request("PATCH", "clients/rec_1", { updated_at: NOW, name: "Acme" }), params)],
  ["POST projects", () => projects.POST(request("POST", "projects", { name: "Site", client_id: "c1" }))],
  ["PATCH projects", () => project.PATCH(request("PATCH", "projects/rec_1", { updated_at: NOW, name: "Site" }), params)],
  ["POST invoices", () => invoices.POST(request("POST", "invoices", { client_id: "c1", lines: [{ name: "X", rate: "1.00" }] }))],
  ["PATCH invoices", () => invoice.PATCH(request("PATCH", "invoices/rec_1", { updated_at: NOW, notes: "x" }), params)],
] as const;

const READS = [
  ["GET clients", () => clients.GET(request("GET", "clients"))],
  ["GET client", () => client.GET(request("GET", "clients/rec_1"), params)],
  ["GET projects", () => projects.GET(request("GET", "projects"))],
  ["GET project", () => project.GET(request("GET", "projects/rec_1"), params)],
  ["GET invoices", () => invoices.GET(request("GET", "invoices"))],
  ["GET invoice", () => invoice.GET(request("GET", "invoices/rec_1"), params)],
] as const;

async function answer(res: Response) {
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearRateLimits();
  db.apiKey.findUnique.mockResolvedValue(keyRow());
});

describe("service keys", () => {
  it("are looked up by hash, never by the key itself", async () => {
    await clients.GET(request("GET", "clients"));
    expect(db.apiKey.findUnique.mock.calls[0][0].where).toEqual({ hash: hashToken(KEY) });
    expect(getUser).not.toHaveBeenCalled();
  });

  it.each([
    ["expired", keyRow({ expiresAt: new Date(Date.now() - 1) }), "key_expired"],
    ["revoked", keyRow({ revokedAt: new Date() }), "key_revoked"],
    ["unknown", null, "invalid_token"],
  ])("%s: 401 everywhere", async (_label, row, code) => {
    db.apiKey.findUnique.mockResolvedValue(row);
    for (const [name, send] of [...READS, ...WRITES]) {
      expect(await answer(await send()), name).toEqual({ status: 401, body: { error: expect.any(String), code } });
    }
    expect(db.client.findMany).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("a malformed key is refused without a database query", async () => {
    for (const bad of ["lwd_short", `lwd_${"AB".repeat(32)}`, `${KEY}0`]) {
      const res = await clients.GET(request("GET", "clients", undefined, { authorization: `Bearer ${bad}` }));
      expect(res.status).toBe(401);
    }
    expect(db.apiKey.findUnique).not.toHaveBeenCalled();
  });

  it("without the scope: 403 everywhere", async () => {
    for (const [name, send] of [...READS, ...WRITES]) {
      const [method, what] = name.split(" ");
      const scope = `${what.replace(/s?$/, "s")}:${method === "GET" ? "read" : "write"}`;
      db.apiKey.findUnique.mockResolvedValue(keyRow({ scopes: API_SCOPE_NAMES.filter((s) => s !== scope) }));
      expect(await answer(await send()), name).toMatchObject({ status: 403, body: { code: "insufficient_scope" } });
    }
  });

  it("can't use an endpoint that names no scope", async () => {
    const res = await briefing.GET(request("GET", "reports/weekly-briefing"));
    expect(await answer(res)).toMatchObject({ status: 403, body: { code: "service_key_not_allowed" } });
  });

  it("records last use at most every five minutes, and a failure there doesn't matter", async () => {
    await clients.GET(request("GET", "clients"));
    expect(db.apiKey.update).not.toHaveBeenCalled();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    db.apiKey.findUnique.mockResolvedValue(keyRow({ lastUsedAt: null }));
    db.apiKey.update.mockRejectedValueOnce(new Error("down"));
    expect((await clients.GET(request("GET", "clients"))).status).toBe(200);
    expect(db.apiKey.update).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("allows 30 writes a minute, then only reads, up to 60 requests", async () => {
    // Refused as a bad body, but it counts as a write.
    const write = () => clients.POST(request("POST", "clients", {}));
    const read = () => clients.GET(request("GET", "clients"));
    for (let i = 0; i < 30; i++) expect((await write()).status).toBe(400);
    const limited = await write();
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await answer(limited)).toMatchObject({ status: 429, body: { code: "rate_limited" } });
    for (let i = 0; i < 29; i++) expect((await read()).status).toBe(200);
    expect((await read()).status).toBe(429);
  });
});

describe("personal tokens", () => {
  const personal = { authorization: "Bearer personal-token" };

  it("can't write", async () => {
    const res = await clients.POST(request("POST", "clients", { name: "X" }, personal));
    expect(await answer(res)).toMatchObject({ status: 403, body: { code: "service_key_required" } });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("read as before, tax id and notes included", async () => {
    getUser.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
    db.user.findFirst.mockResolvedValue({ id: "db-u1", isActive: true });
    db.userOrganization.findFirst.mockResolvedValue({ organizationId: "org_a" });
    db.client.findMany.mockResolvedValueOnce([{ id: "c1", taxId: "12-3" }]);
    const res = await clients.GET(request("GET", "clients", undefined, personal));
    expect(await answer(res)).toEqual({ status: 200, body: { data: [{ id: "c1", taxId: "12-3" }], page: 1 } });
    const args = db.client.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ organizationId: "org_a", isArchived: false });
    expect(args.select).toMatchObject({ taxId: true, notes: true });
  });
});

describe("request checks", () => {
  const code = async (res: Response) => (await answer(res)).body.code;
  const line = { name: "X", rate: "1.00" };

  it("a POST needs a usable Idempotency-Key", async () => {
    const send = (key: string) => clients.POST(request("POST", "clients", { name: "X" }, { "idempotency-key": key }));
    expect(await code(await send(""))).toBe("idempotency_key_required");
    expect(await code(await send("has space"))).toBe("invalid_idempotency_key");
    expect(await code(await send("x".repeat(201)))).toBe("invalid_idempotency_key");
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses broken and oversized bodies", async () => {
    expect(await code(await clients.POST(request("POST", "clients", "{nope")))).toBe("invalid_json");
    const big = await clients.POST(request("POST", "clients", { name: "x".repeat(300_000) }));
    expect(await answer(big)).toMatchObject({ status: 413, body: { code: "body_too_large" } });
  });

  it.each([
    ["clients", { name: "X", creditLimit: 5 }],
    ["clients", { name: "X", portal_passphrase: "12345678" }],
    ["clients", { name: "X", is_tax_exempt: true }],
    ["clients", { name: "X", auto_charge: true }],
    ["clients", { name: "X", tax_id: "1" }],
    ["clients", { name: "" }],
    ["clients", { name: "X\u0000" }],
    ["clients", { name: "X", email: "nope" }],
    ["clients", { name: "X", external_ref: { source: "Hand off", id: "1" } }],
    ["projects", { name: "X", client_id: "c", status: "COMPLETED" }],
    ["projects", { name: "X", client_id: "c", rate: 10 }],
    ["invoices", { client_id: "c", lines: [line], status: "SENT" }],
    ["invoices", { client_id: "c", lines: [line], apply_credit_balance: true }],
    ["invoices", { client_id: "c", lines: [line], type: "CREDIT_NOTE" }],
    ["invoices", { client_id: "c", lines: [] }],
    ["invoices", { client_id: "c", lines: [{ name: "X", rate: 1500 }] }],
    ["invoices", { client_id: "c", lines: [{ name: "X", rate: "1500.001" }] }],
    ["invoices", { client_id: "c", lines: [{ name: "X", rate: "-5.00" }] }],
    ["invoices", { client_id: "c", lines: [{ name: "X", rate: "1e3" }] }],
    ["invoices", { client_id: "c", lines: [{ name: "X", rate: "1.00", qty: "0" }] }],
    ["invoices", { client_id: "c", lines: [{ name: "X", rate: "999999999.00", qty: "2" }] }],
    ["invoices", { client_id: "c", lines: [{ ...line, total: "1.00" }] }],
    ["invoices", { client_id: "c", lines: [line], due_date: "2027-02-30" }],
  ])("POST %s refuses %j", async (resource, body) => {
    const post = { clients, projects, invoices }[resource as "clients"].POST;
    expect(await answer(await post(request("POST", resource, body)))).toMatchObject({
      status: 400,
      body: { code: "invalid_request", details: expect.any(Array) },
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ["clients", { name: "X" }], // no updated_at
    ["clients", { updated_at: NOW }], // nothing to change
    ["clients", { updated_at: NOW, external_ref: { source: "a", id: "1" } }],
    ["clients", { updated_at: NOW, credit_balance: "5.00" }],
    ["projects", { updated_at: NOW, status: "ARCHIVED" }],
    ["projects", { updated_at: NOW, client_id: "c2" }],
    ["invoices", { updated_at: NOW, status: "PAID" }],
    ["invoices", { updated_at: NOW, client_id: "c2" }],
  ])("PATCH %s refuses %j", async (resource, body) => {
    const patch = { clients: client, projects: project, invoices: invoice }[resource as "clients"].PATCH;
    const res = await patch(request("PATCH", `${resource}/rec_1`, body), params);
    expect(await answer(res)).toMatchObject({ status: 400, body: { code: "invalid_request" } });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses half a reference, an empty email, and both lookups at once", async () => {
    for (const query of ["source=handoff", "external_id=1", "email=", "email=a%40b.co&source=x&external_id=1"]) {
      const res = await clients.GET(request("GET", `clients?${query}`));
      expect(await answer(res), query).toMatchObject({ status: 400, body: { code: "invalid_request" } });
    }
  });

  it("an unexpected failure says nothing about itself", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    db.client.findMany.mockRejectedValueOnce(new Error("password=hunter2"));
    expect(await answer(await clients.GET(request("GET", "clients")))).toEqual({
      status: 500,
      body: { error: "Something went wrong", code: "internal_error" },
    });
    log.mockRestore();
  });

  it.each([
    ["P2003", 404, "not_found"],
    ["P2028", 503, "busy"],
  ])("maps Prisma %s to %s", async (prismaCode, status, expected) => {
    db.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("x", { code: prismaCode, clientVersion: "7" }),
    );
    const res = await clients.POST(request("POST", "clients", { name: "X" }));
    expect(await answer(res)).toMatchObject({ status, body: { code: expected } });
  });
});

describe("what a service key gets back", () => {
  const D = (n: number | string) => new Prisma.Decimal(n);
  const at = new Date(NOW);

  it("selects no secret column, and drops one that turns up anyway", async () => {
    const row = {
      id: "inv_1", number: "INV-1", type: "DEPOSIT", status: "PARTIALLY_PAID", date: at, dueDate: null,
      lastSent: at, lastViewed: null, subtotal: D(100), discountTotal: D(0), taxTotal: D("7.5"), total: D("107.5"),
      creditApplied: D(0), retainerApplied: D(0), creditNotesReceived: [], projectId: null, organizationId: "org_a",
      createdAt: at, updatedAt: at, currency: { code: "USD" }, client: { id: "c1", name: "Acme", email: null },
      payments: [{ amount: D(50), method: "check", paidAt: at }], notes: null, isArchived: false,
      externalRefs: [{ source: "handoff", externalId: "e1" }],
      lines: [{ id: "l1", name: "X", description: null, qty: D("2.0000"), rate: D(50), subtotal: D(100), taxTotal: D("7.5"), total: D("107.5"), taxes: [{ taxId: "t1" }] }],
      portalToken: "LEAK", signatureData: "LEAK",
    };
    db.invoice.findFirst.mockResolvedValueOnce(row);
    const res = await answer(await invoice.GET(request("GET", "invoices/inv_1"), params));
    expect(JSON.stringify(res.body)).not.toContain("LEAK");
    expect(res.body.data).toMatchObject({
      total: "107.50", tax_total: "7.50", amount_paid: "50.00", balance_due: "57.50", currency: "USD",
      external_ref: { source: "handoff", id: "e1" },
      lines: [{ qty: "2", rate: "50.00", tax_ids: ["t1"] }],
    });

    await clients.GET(request("GET", "clients"));
    await projects.GET(request("GET", "projects"));
    const selects = [db.invoice.findFirst, db.client.findMany, db.project.findMany].map((f) => {
      const args = f.mock.calls[0][0];
      expect(args.include).toBeUndefined();
      return JSON.stringify(args.select);
    });
    for (const s of selects) expect(s).not.toMatch(/portal|Passphrase|stripe|signature|Token|creditLimit/);
    expect(JSON.stringify(db.client.findMany.mock.calls[0][0].select)).not.toMatch(/taxId|"notes"|credit/i);
  });
});

describe("invoice dates", () => {
  it("today is the organization's today", () => {
    const lateEvening = new Date("2027-01-16T03:30:00Z");
    expect(todayIn("America/New_York", lateEvening).toISOString()).toBe("2027-01-15T00:00:00.000Z");
    expect(todayIn("UTC", lateEvening).toISOString()).toBe("2027-01-16T00:00:00.000Z");
  });

  it("terms cross months and years", () => {
    expect(addDays(new Date("2026-12-26T00:00:00Z"), 30).toISOString()).toBe("2027-01-25T00:00:00.000Z");
  });
});
