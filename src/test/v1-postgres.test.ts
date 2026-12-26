/**
 * The write API against a real Postgres: what mocks can't show, i.e. that a
 * request sent twice (or twice at once) makes one record, that a failure rolls
 * everything back, and that totals match the screens'.
 *
 * Skipped unless TEST_DATABASE_URL names a LOCAL database that has this
 * branch's schema. It writes made-up organizations and leaves them there.
 *
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/lwd_test \
 *     npx vitest run src/test/v1-postgres.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const url = vi.hoisted(() => {
  const value = process.env.TEST_DATABASE_URL;
  if (!value) return null;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(value).hostname)) {
    throw new Error("TEST_DATABASE_URL must be a local database: this test writes to it");
  }
  // Before @/server/db is imported, which connects to DATABASE_URL.
  process.env.DATABASE_URL = value;
  return value;
});

import { db } from "@/server/db";
import { clearRateLimits } from "@/app/api/v1/auth";
import { generateServiceKey } from "@/server/services/api-keys";
import { API_SCOPE_NAMES } from "@/lib/api-scopes";
import { appRouter } from "@/server/routers/_app";
import * as clients from "@/app/api/v1/clients/route";
import * as client from "@/app/api/v1/clients/[id]/route";
import * as projects from "@/app/api/v1/projects/route";
import * as project from "@/app/api/v1/projects/[id]/route";
import * as invoices from "@/app/api/v1/invoices/route";
import * as invoice from "@/app/api/v1/invoices/[id]/route";

type Json = Record<string, any>;
type Answer = { status: number; body: Json; replayed: boolean };

/** Every body the API returned, for the leak check at the end. */
const answers: string[] = [];
/** Ids of invoices the API made. */
const madeInvoices = new Set<string>();

const run = Math.random().toString(36).slice(2, 10);
let counter = 0;
const unique = (label: string) => `${label}-${run}-${++counter}`;

const ROUTES = { clients, projects, invoices } as const;
const ITEM_ROUTES = { clients: client, projects: project, invoices: invoice } as const;
type Resource = keyof typeof ROUTES;

async function call(
  key: string,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: unknown,
  idempotencyKey: string | null = unique("idem"),
): Promise<Answer> {
  clearRateLimits();
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (method === "POST" && idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  const req = new NextRequest(new URL(`http://localhost/api/v1/${path}`), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const [resource, id] = path.split("?")[0].split("/") as [Resource, string | undefined];
  const handler = id
    ? (ITEM_ROUTES[resource] as Json)[method]
    : (ROUTES[resource] as Json)[method];
  const res: Response = await handler(req, { params: Promise.resolve({ id }) });
  const text = await res.text();
  answers.push(text);
  const parsed: Answer = {
    status: res.status,
    body: text ? JSON.parse(text) : {},
    replayed: res.headers.get("idempotency-replayed") === "true",
  };
  if (method === "POST" && resource === "invoices" && parsed.status === 201) madeInvoices.add(parsed.body.data.id);
  return parsed;
}

async function makeOrg(name: string) {
  const id = unique("org");
  await db.organization.create({ data: { id, name, invoicePrefix: "T", timeZone: "America/New_York" } });
  const usd = await db.currency.create({
    data: { organizationId: id, code: "USD", name: "US Dollar", symbol: "$", isDefault: true },
  });
  const eur = await db.currency.create({
    data: { organizationId: id, code: "EUR", name: "Euro", symbol: "€" },
  });
  const state = await db.tax.create({ data: { organizationId: id, name: "State", rate: "7.5" } });
  const county = await db.tax.create({
    data: { organizationId: id, name: "County", rate: "2.25", isCompound: true },
  });
  const template = await db.projectTemplate.create({
    data: {
      organizationId: id,
      name: "Website",
      tasks: { create: [{ name: "Design", sortOrder: 0 }, { name: "Mockup", sortOrder: 1, parentSortOrder: 0 }] },
    },
  });
  const key = await makeKey(id);
  const screen = appRouter.createCaller({
    db,
    userId: "owner-user",
    orgId: id,
    userRole: "OWNER",
    isActive: true,
    mfaSatisfied: true,
  });
  return { id, usd, eur, state, county, template, key, screen };
}

async function makeKey(organizationId: string, over: Json = {}): Promise<string> {
  const { key, hash, prefix } = generateServiceKey();
  await db.apiKey.create({
    data: {
      organizationId,
      hash,
      prefix,
      name: "Handoff",
      scopes: [...API_SCOPE_NAMES],
      createdById: "owner-user",
      expiresAt: new Date(Date.now() + 86_400_000),
      ...over,
    },
  });
  return key;
}

const nextNumber = async (orgId: string) =>
  (await db.organization.findUniqueOrThrow({ where: { id: orgId } })).invoiceNextNumber;

const deposit = (clientId: string, over: Json = {}) => ({
  type: "DEPOSIT",
  client_id: clientId,
  due_date: "2027-02-01",
  lines: [{ name: "Project deposit", qty: "1", rate: "1500.00" }],
  ...over,
});

describe.skipIf(!url)("write API on Postgres", () => {
  let a: Awaited<ReturnType<typeof makeOrg>>;
  let b: Awaited<ReturnType<typeof makeOrg>>;

  beforeAll(async () => {
    a = await makeOrg("Org A");
    b = await makeOrg("Org B");
  });
  beforeEach(() => clearRateLimits());
  afterAll(async () => {
    await db.$disconnect();
  });

  async function newClient(org = a, over: Json = {}): Promise<Json> {
    const res = await call(org.key, "POST", "clients", { name: "Acme", email: `${unique("c")}@acme.test`, ...over });
    expect(res.status).toBe(201);
    return res.body.data;
  }

  describe("1. a repeated request makes one record", () => {
    it("the same client request twice", async () => {
      const email = `${unique("twice")}@acme.test`;
      const body = { name: "Twice", email, external_ref: { source: "handoff", id: unique("eng") } };
      const idem = unique("idem");
      const first = await call(a.key, "POST", "clients", body, idem);
      // Key order doesn't matter.
      const reordered = { external_ref: body.external_ref, email, name: "Twice" };
      const second = await call(a.key, "POST", "clients", reordered, idem);

      expect(first.status).toBe(201);
      expect(second).toEqual({ ...first, replayed: true });
      expect(await db.client.count({ where: { organizationId: a.id, email } })).toBe(1);
    });

    it("the same invoice request twice uses one number", async () => {
      const c = await newClient();
      const before = await nextNumber(a.id);
      const idem = unique("idem");
      const first = await call(a.key, "POST", "invoices", deposit(c.id), idem);
      const second = await call(a.key, "POST", "invoices", deposit(c.id), idem);

      expect(first.status).toBe(201);
      expect(second.body).toEqual(first.body);
      expect(await db.invoice.count({ where: { clientId: c.id } })).toBe(1);
      expect(await nextNumber(a.id)).toBe(before + 1);
    });

    it("eight at the same moment make one client", async () => {
      const email = `${unique("race")}@acme.test`;
      const idem = unique("idem");
      const all = await Promise.all(
        Array.from({ length: 8 }, () => call(a.key, "POST", "clients", { name: "Race", email }, idem)),
      );
      expect(all.map((r) => r.status)).toEqual(Array(8).fill(201));
      expect(new Set(all.map((r) => r.body.data.id)).size).toBe(1);
      expect(all.filter((r) => !r.replayed)).toHaveLength(1);
      expect(await db.client.count({ where: { organizationId: a.id, email } })).toBe(1);
    });

    it("eight at the same moment use one invoice number", async () => {
      const c = await newClient();
      const before = await nextNumber(a.id);
      const body = deposit(c.id, { external_ref: { source: "handoff", id: unique("dep") } });
      const idem = unique("idem");
      const all = await Promise.all(Array.from({ length: 8 }, () => call(a.key, "POST", "invoices", body, idem)));

      expect(all.map((r) => r.status)).toEqual(Array(8).fill(201));
      expect(new Set(all.map((r) => r.body.data.number)).size).toBe(1);
      expect(await db.invoice.count({ where: { clientId: c.id } })).toBe(1);
      expect(await nextNumber(a.id)).toBe(before + 1);
    });

    it("the same reference under different idempotency keys, at once, makes one invoice", async () => {
      const c = await newClient();
      const before = await nextNumber(a.id);
      const body = deposit(c.id, { external_ref: { source: "handoff", id: unique("dep") } });
      const all = await Promise.all(Array.from({ length: 4 }, () => call(a.key, "POST", "invoices", body)));

      const made = all.filter((r) => r.status === 201);
      expect(made).toHaveLength(1);
      for (const r of all.filter((x) => x.status !== 201)) {
        expect(r).toMatchObject({
          status: 409,
          body: { code: "external_ref_exists", existing: { id: made[0].body.data.id } },
        });
      }
      expect(await nextNumber(a.id)).toBe(before + 1);
    });

    it("the same email under different idempotency keys, at once, makes one client", async () => {
      const email = `${unique("race")}@acme.test`;
      const all = await Promise.all(
        [email, email.toUpperCase(), email].map((e) => call(a.key, "POST", "clients", { name: "Race", email: e })),
      );
      expect(all.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    });

    it("the same key with another body, or on another path, is refused", async () => {
      const c = await newClient();
      const idem = unique("idem");
      await call(a.key, "POST", "invoices", deposit(c.id), idem);
      const other = await call(a.key, "POST", "invoices", deposit(c.id, { notes: "changed" }), idem);
      expect(other).toMatchObject({ status: 422, body: { code: "idempotency_key_reused" } });
      const path = await call(a.key, "POST", "clients", { name: "X" }, idem);
      expect(path).toMatchObject({ status: 422, body: { code: "idempotency_key_reused" } });
    });

    it("a failure part-way leaves no record, no saved key and no used number", async () => {
      const c = await newClient();
      const before = await nextNumber(a.id);
      const idem = unique("idem");
      const body = deposit(c.id, { external_ref: { source: "handoff", id: unique("boom") } });
      // Fail after the number is claimed and the invoice inserted.
      await db.$executeRawUnsafe(
        `CREATE OR REPLACE FUNCTION test_boom() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$ LANGUAGE plpgsql`,
      );
      await db.$executeRawUnsafe(
        `CREATE TRIGGER test_boom BEFORE INSERT ON "ExternalRef" FOR EACH ROW EXECUTE FUNCTION test_boom()`,
      );
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const failed = await call(a.key, "POST", "invoices", body, idem);
        expect(failed).toMatchObject({ status: 500, body: { code: "internal_error", error: "Something went wrong" } });
      } finally {
        log.mockRestore();
        await db.$executeRawUnsafe(`DROP TRIGGER test_boom ON "ExternalRef"`);
        await db.$executeRawUnsafe(`DROP FUNCTION test_boom()`);
      }
      expect(await db.invoice.count({ where: { clientId: c.id } })).toBe(0);
      expect(await db.apiIdempotencyKey.count({ where: { key: idem } })).toBe(0);
      expect(await nextNumber(a.id)).toBe(before);

      const retried = await call(a.key, "POST", "invoices", body, idem);
      expect(retried).toMatchObject({ status: 201, replayed: false });
      expect(await nextNumber(a.id)).toBe(before + 1);
    });

    it("after the saved answer expires, the reference still stops a second record", async () => {
      const idem = unique("idem");
      const body = { name: "Old", external_ref: { source: "handoff", id: unique("eng") } };
      const first = await call(a.key, "POST", "clients", body, idem);
      await db.apiIdempotencyKey.updateMany({ where: { key: idem }, data: { expiresAt: new Date(0) } });
      const later = await call(a.key, "POST", "clients", body, idem);
      expect(later).toMatchObject({
        status: 409,
        body: { code: "external_ref_exists", existing: { id: first.body.data.id } },
      });
    });
  });

  describe("2. a key only reaches its own organization", () => {
    it("can't read, link or change another organization's records", async () => {
      const ref = unique("eng");
      const c = await newClient(b, { external_ref: { source: "handoff", id: ref } });
      const p = (await call(b.key, "POST", "projects", { client_id: c.id, name: "B site" })).body.data;
      const i = (await call(b.key, "POST", "invoices", deposit(c.id))).body.data;
      const mine = await newClient(a);

      for (const path of [`clients/${c.id}`, `projects/${p.id}`, `invoices/${i.id}`]) {
        expect(await call(a.key, "GET", path)).toMatchObject({ status: 404, body: { code: "not_found" } });
      }
      expect((await call(a.key, "GET", `clients?email=${encodeURIComponent(c.email)}`)).body.data).toEqual([]);
      expect((await call(a.key, "GET", `clients?source=handoff&external_id=${ref}`)).body.data).toEqual([]);
      const listed = (await call(a.key, "GET", "clients?per_page=100")).body.data.map((x: Json) => x.id);
      expect(listed).toContain(mine.id);
      expect(listed).not.toContain(c.id);

      const attempts: [string, Json, number, string][] = [
        ["projects", { client_id: c.id, name: "X" }, 404, "client_not_found"],
        ["projects", { client_id: mine.id, name: "X", template_id: b.template.id }, 404, "template_not_found"],
        ["invoices", deposit(c.id), 404, "client_not_found"],
        ["invoices", deposit(mine.id, { project_id: p.id }), 404, "project_not_found"],
        [
          "invoices",
          deposit(mine.id, { lines: [{ name: "X", rate: "1.00", tax_ids: [b.state.id] }] }),
          400,
          "unknown_tax",
        ],
      ];
      for (const [path, body, status, code] of attempts) {
        expect(await call(a.key, "POST", path, body)).toMatchObject({ status, body: { code } });
      }

      const changes: [string, Json][] = [
        [`clients/${c.id}`, { updated_at: c.updated_at, name: "Stolen" }],
        [`projects/${p.id}`, { updated_at: p.updated_at, name: "Stolen" }],
        [`invoices/${i.id}`, { updated_at: i.updated_at, notes: "Stolen" }],
      ];
      for (const [path, body] of changes) {
        expect(await call(a.key, "PATCH", path, body)).toMatchObject({ status: 404, body: { code: "not_found" } });
      }
      expect((await call(b.key, "GET", `clients/${c.id}`)).body.data).toEqual(c);
      expect((await call(b.key, "GET", `projects/${p.id}`)).body.data).toEqual(p);
      expect((await call(b.key, "GET", `invoices/${i.id}`)).body.data).toEqual(i);

      // The same reference in another organization is a different reference.
      expect((await newClient(a, { external_ref: { source: "handoff", id: ref } })).id).not.toBe(c.id);
    });
  });

  describe("3. bad keys are refused", () => {
    it.each([
      ["expired", { expiresAt: new Date(Date.now() - 1000) }, "key_expired"],
      ["revoked", { revokedAt: new Date() }, "key_revoked"],
    ])("%s", async (_label, over, code) => {
      const key = await makeKey(a.id, over);
      expect(await call(key, "GET", "clients")).toMatchObject({ status: 401, body: { code } });
      expect(await call(key, "POST", "clients", { name: "X" })).toMatchObject({ status: 401, body: { code } });
    });

    it("unknown", async () => {
      expect(await call(`lwd_${"0".repeat(64)}`, "GET", "clients")).toMatchObject({
        status: 401,
        body: { code: "invalid_token" },
      });
    });

    it("without the scope", async () => {
      const c = await newClient();
      for (const scope of API_SCOPE_NAMES) {
        const key = await makeKey(a.id, { scopes: API_SCOPE_NAMES.filter((s) => s !== scope) });
        const [resource, kind] = scope.split(":");
        const res =
          kind === "read"
            ? await call(key, "GET", resource)
            : await call(key, "POST", resource, resource === "clients" ? { name: "X" } : { client_id: c.id });
        expect(res, scope).toMatchObject({ status: 403, body: { code: "insufficient_scope" } });
      }
    });
  });

  describe("4. nothing the API does sends or pays an invoice", () => {
    it("refuses fields that would", async () => {
      const c = await newClient();
      const i = (await call(a.key, "POST", "invoices", deposit(c.id))).body.data;
      expect(i.status).toBe("DRAFT");
      for (const extra of [
        { status: "SENT" },
        { status: "PAID" },
        { apply_credit_balance: true },
        { applyCreditBalance: true },
        { partial_payments: [] },
        { scheduled_send_at: "2027-01-01T00:00:00Z" },
        { type: "CREDIT_NOTE" },
        { type: "ESTIMATE" },
      ]) {
        const created = await call(a.key, "POST", "invoices", deposit(c.id, extra));
        expect(created, JSON.stringify(extra)).toMatchObject({ status: 400, body: { code: "invalid_request" } });
        const patched = await call(a.key, "PATCH", `invoices/${i.id}`, { updated_at: i.updated_at, ...extra });
        expect(patched.status, JSON.stringify(extra)).toBe(400);
      }
    });

    it("client credit isn't touched, even when it would cover the invoice", async () => {
      const c = await newClient();
      await db.client.update({ where: { id: c.id }, data: { creditBalance: 5000 } });
      const i = (await call(a.key, "POST", "invoices", deposit(c.id))).body.data;
      expect(i).toMatchObject({ status: "DRAFT", amount_paid: "0.00", balance_due: "1500.00" });
      expect((await db.client.findUniqueOrThrow({ where: { id: c.id } })).creditBalance.toNumber()).toBe(5000);
      expect(await db.payment.count({ where: { invoiceId: i.id } })).toBe(0);
    });

    it("changes only a plain draft", async () => {
      const c = await newClient();
      const make = async () => (await call(a.key, "POST", "invoices", deposit(c.id))).body.data;
      const patch = async (id: string) => {
        const { updatedAt } = await db.invoice.findUniqueOrThrow({ where: { id } });
        return call(a.key, "PATCH", `invoices/${id}`, {
          updated_at: updatedAt.toISOString(),
          lines: [{ name: "Changed", rate: "1.00" }],
        });
      };
      for (const status of ["SENT", "PARTIALLY_PAID", "PAID", "OVERDUE"] as const) {
        const i = await make();
        madeInvoices.delete(i.id); // the test, not the API, changes its status
        await db.invoice.update({ where: { id: i.id }, data: { status } });
        expect(await patch(i.id), status).toMatchObject({ status: 409, body: { code: "not_a_draft" } });
        expect((await db.invoice.findUniqueOrThrow({ where: { id: i.id } })).total.toNumber()).toBe(1500);
      }
      const scheduled = await make();
      await db.invoice.update({ where: { id: scheduled.id }, data: { scheduledSendAt: new Date() } });
      expect(await patch(scheduled.id)).toMatchObject({ status: 409, body: { code: "draft_locked" } });

      const recurring = await make();
      await db.recurringInvoice.create({
        data: { invoiceId: recurring.id, organizationId: a.id, frequency: "MONTHLY", startDate: new Date(), nextRunAt: new Date() },
      });
      expect(await patch(recurring.id)).toMatchObject({ status: 409, body: { code: "draft_locked" } });
    });

    it("reports sent and paid, for the app that polls", async () => {
      const c = await newClient();
      const i = (await call(a.key, "POST", "invoices", deposit(c.id))).body.data;
      madeInvoices.delete(i.id);
      await db.invoice.update({ where: { id: i.id }, data: { status: "SENT", lastSent: new Date() } });
      expect((await call(a.key, "GET", `invoices/${i.id}`)).body.data).toMatchObject({
        status: "SENT",
        amount_paid: "0.00",
        balance_due: "1500.00",
        sent_at: expect.any(String),
      });
      await db.payment.create({ data: { invoiceId: i.id, organizationId: a.id, amount: 1500, method: "check" } });
      await db.invoice.update({ where: { id: i.id }, data: { status: "PAID" } });
      expect((await call(a.key, "GET", `invoices/${i.id}`)).body.data).toMatchObject({
        status: "PAID",
        amount_paid: "1500.00",
        balance_due: "0.00",
      });
    });
  });

  describe("5. the API and the screens agree on money", () => {
    const LINES = [
      { name: "Design", description: "Pages", qty: "3.33", rate: "149.99", taxes: ["state", "county"] },
      { name: "Hosting", description: "One year", qty: "12", rate: "19.95", taxes: ["state"] },
      { name: "Domain", description: "One year", qty: "1", rate: "14.10", taxes: [] },
    ] as const;

    const apiLines = (org: typeof a) =>
      LINES.map(({ taxes, ...l }) => ({ ...l, tax_ids: taxes.map((t) => org[t].id) }));
    const screenLines = (org: typeof a) =>
      LINES.map((l, i) => ({
        sort: i,
        lineType: "STANDARD" as const,
        name: l.name,
        description: l.description,
        qty: Number(l.qty),
        rate: Number(l.rate),
        discount: 0,
        discountIsPercentage: false,
        taxIds: l.taxes.map((t) => org[t].id),
      }));

    /** Everything about money, without ids or times. */
    async function moneyOf(id: string) {
      const row = await db.invoice.findUniqueOrThrow({
        where: { id },
        include: { lines: { include: { taxes: true }, orderBy: { sort: "asc" } } },
      });
      return {
        type: row.type,
        status: row.status,
        date: row.date,
        dueDate: row.dueDate,
        currencyId: row.currencyId,
        exchangeRate: String(row.exchangeRate),
        subtotal: String(row.subtotal),
        discountType: row.discountType,
        discountAmount: String(row.discountAmount),
        discountTotal: String(row.discountTotal),
        taxTotal: String(row.taxTotal),
        total: String(row.total),
        early: [String(row.earlyPayDiscountPercent), row.earlyPayDiscountDays],
        lines: row.lines.map((l) => ({
          sort: l.sort,
          lineType: l.lineType,
          name: l.name,
          description: l.description,
          qty: String(l.qty),
          rate: String(l.rate),
          subtotal: String(l.subtotal),
          taxTotal: String(l.taxTotal),
          total: String(l.total),
          taxes: l.taxes.map((t) => [t.taxId, String(t.taxAmount)]).sort(),
        })),
      };
    }

    it.each([
      ["taxed client", false],
      ["tax-exempt client", true],
    ])("%s: same tax and total", async (_label, isTaxExempt) => {
      await db.organization.update({
        where: { id: a.id },
        data: { earlyPayDiscountEnabled: true, earlyPayDiscountPercent: 2, earlyPayDiscountDays: 10 },
      });
      const c = await newClient();
      await db.client.update({ where: { id: c.id }, data: { isTaxExempt } });

      const viaApi = await call(a.key, "POST", "invoices", {
        client_id: c.id,
        date: "2027-01-15",
        due_date: "2027-02-14",
        lines: apiLines(a),
      });
      const onScreen = await a.screen.invoices.create({
        type: "DETAILED",
        clientId: c.id,
        currencyId: a.usd.id,
        date: new Date("2027-01-15"),
        dueDate: new Date("2027-02-14"),
        lines: screenLines(a),
      });
      const money = await moneyOf(viaApi.body.data.id);
      expect(money).toEqual(await moneyOf(onScreen.id));
      expect(Number(money.taxTotal) > 0).toBe(!isTaxExempt);
      expect(viaApi.body.data.total).toBe(onScreen.total.toFixed(2));
      expect(viaApi.body.data.tax_total).toBe(onScreen.taxTotal.toFixed(2));
    });

    it("an edit gives the same tax and total too, and keeps the invoice's discount", async () => {
      const c = await newClient();
      const make = () =>
        a.screen.invoices.create({
          type: "DETAILED",
          clientId: c.id,
          currencyId: a.usd.id,
          date: new Date("2027-01-15"),
          lines: screenLines(a).slice(0, 1),
          discountType: "percentage",
          discountAmount: 10,
          discountDescription: "Friends",
        });
      const [one, two] = [await make(), await make()];
      const patched = await call(a.key, "PATCH", `invoices/${one.id}`, {
        updated_at: one.updatedAt.toISOString(),
        due_date: "2027-03-01",
        lines: apiLines(a),
      });
      expect(patched.status).toBe(200);
      await a.screen.invoices.update({
        id: two.id,
        date: new Date("2027-01-15"), // left out, the screen's update sets it to now
        dueDate: new Date("2027-03-01"),
        lines: screenLines(a),
        discountType: "percentage",
        discountAmount: 10,
        discountDescription: "Friends",
      });
      const money = await moneyOf(one.id);
      expect(money).toEqual(await moneyOf(two.id));
      expect(Number(money.discountTotal)).toBeGreaterThan(0);
      expect((await db.invoice.findUniqueOrThrow({ where: { id: one.id } })).discountDescription).toBe("Friends");
    });

    it("fills in currency and due date as the screens do", async () => {
      const c = await newClient();
      const p = (await call(a.key, "POST", "projects", { client_id: c.id, name: "Site", currency: "EUR" })).body.data;
      expect(p).toMatchObject({ currency: "EUR", status: "ACTIVE" });
      const line = { lines: [{ name: "X", rate: "1.00" }] };
      const orgTerms = await call(a.key, "POST", "invoices", { client_id: c.id, date: "2027-01-15", ...line });
      expect(orgTerms.body.data).toMatchObject({ currency: "USD", due_date: "2027-02-14", type: "DETAILED" });
      await db.client.update({ where: { id: c.id }, data: { defaultPaymentTermsDays: 7 } });
      const clientTerms = await call(a.key, "POST", "invoices", {
        client_id: c.id,
        project_id: p.id,
        date: "2027-01-15",
        ...line,
      });
      expect(clientTerms.body.data).toMatchObject({ currency: "EUR", due_date: "2027-01-22", project_id: p.id });
      const none = await call(a.key, "POST", "invoices", { client_id: c.id, due_date: null, ...line });
      expect(none.body.data.due_date).toBeNull();
      expect(
        await call(a.key, "POST", "invoices", { client_id: c.id, currency: "GBP", ...line }),
      ).toMatchObject({ status: 400, body: { code: "unknown_currency" } });
    });
  });

  describe("6. merging clients", () => {
    it("keeps both references working", async () => {
      const [refA, refB] = [unique("eng"), unique("eng")];
      const keep = await newClient(a, { external_ref: { source: "handoff", id: refA } });
      const dup = await newClient(a, { external_ref: { source: "handoff", id: refB } });
      const p = (await call(a.key, "POST", "projects", {
        client_id: dup.id,
        name: "Site",
        external_ref: { source: "handoff", id: refB },
      })).body.data;

      await a.screen.clients.merge({ keepId: keep.id, mergeId: dup.id });

      for (const ref of [refA, refB]) {
        const found = await call(a.key, "GET", `clients?source=handoff&external_id=${ref}`);
        expect(found.body.data).toHaveLength(1);
        expect(found.body.data[0]).toMatchObject({
          id: keep.id,
          external_refs: [{ source: "handoff", id: refA }, { source: "handoff", id: refB }],
        });
      }
      const site = await call(a.key, "GET", `projects?source=handoff&external_id=${refB}`);
      expect(site.body.data[0]).toMatchObject({ id: p.id, client_id: keep.id });
      // And the merged reference still can't be used twice.
      expect(
        await call(a.key, "POST", "clients", { name: "Again", external_ref: { source: "handoff", id: refB } }),
      ).toMatchObject({ status: 409, body: { existing: { id: keep.id } } });
    });
  });

  describe("other rules", () => {
    it("finds an email in any case, literally, archived or not, and refuses a duplicate", async () => {
      const email = `${unique("john_doe")}@acme.test`;
      const c = await newClient(a, { email });
      await newClient(a, { email: email.replace("john_doe", "johnXdoe") });
      const found = await call(a.key, "GET", `clients?email=${encodeURIComponent(email.toUpperCase())}`);
      expect(found.body.data.map((x: Json) => x.id)).toEqual([c.id]);

      await db.client.update({ where: { id: c.id }, data: { isArchived: true } });
      const again = await call(a.key, "POST", "clients", { name: "Again", email: email.toUpperCase() });
      expect(again).toMatchObject({
        status: 409,
        body: { code: "duplicate_email", matches: [{ id: c.id, is_archived: true }] },
      });
      const forced = await call(a.key, "POST", "clients", { name: "Again", email, allow_duplicate: true });
      expect(forced.status).toBe(201);
    });

    it("applies a project template", async () => {
      const c = await newClient();
      const p = await call(a.key, "POST", "projects", { client_id: c.id, name: "Site", template_id: a.template.id });
      const tasks = await db.projectTask.findMany({ where: { projectId: p.body.data.id }, orderBy: { sortOrder: "asc" } });
      expect(tasks.map((t) => t.name)).toEqual(["Design", "Mockup"]);
      expect(tasks[1].parentId).toBe(tasks[0].id);
    });

    it("refuses a stale PATCH, and of two at once saves one", async () => {
      const c = await newClient();
      const edits = await Promise.all(
        ["One", "Two"].map((name) => call(a.key, "PATCH", `clients/${c.id}`, { updated_at: c.updated_at, name })),
      );
      expect(edits.map((r) => r.status).sort()).toEqual([200, 409]);
      const stale = edits.find((r) => r.status === 409)!;
      const saved = edits.find((r) => r.status === 200)!;
      expect(stale.body).toMatchObject({ code: "stale_record", current_updated_at: saved.body.data.updated_at });

      const cleared = await call(a.key, "PATCH", `clients/${c.id}`, {
        updated_at: saved.body.data.updated_at,
        email: null,
        tags: ["vip"],
      });
      expect(cleared.body.data).toMatchObject({ email: null, tags: ["vip"], name: saved.body.data.name });
    });

    it("won't put a project under another client's invoice", async () => {
      const [c1, c2] = [await newClient(), await newClient()];
      const p = (await call(a.key, "POST", "projects", { client_id: c1.id, name: "Site" })).body.data;
      expect(await call(a.key, "POST", "invoices", deposit(c2.id, { project_id: p.id }))).toMatchObject({
        status: 400,
        body: { code: "project_client_mismatch" },
      });
    });

    it("names the key in the activity log", async () => {
      const c = await newClient();
      const log = await db.auditLog.findFirstOrThrow({ where: { entityId: c.id } });
      expect(log).toMatchObject({ action: "CREATED", entityType: "Client", userLabel: "API key: Handoff", userId: null });
    });

    it("deleting a record takes its reference with it", async () => {
      const ref = { source: "handoff", id: unique("eng") };
      const c = await newClient(a, { external_ref: ref });
      await a.screen.clients.delete({ id: c.id });
      expect(await db.externalRef.count({ where: { externalId: ref.id } })).toBe(0);
    });

    it("the database refuses a reference that doesn't match its type", async () => {
      const c = await newClient();
      const row = { organizationId: a.id, source: "x", externalId: unique("bad"), clientId: c.id };
      await expect(db.externalRef.create({ data: { ...row, type: "INVOICE" } })).rejects.toThrow();
      await expect(db.externalRef.create({ data: { ...row, clientId: null, type: "CLIENT" } })).rejects.toThrow();
    });
  });

  // Last: these look back at everything above.
  it("4, looking back: every invoice the API made is still an unpaid, unsent draft", async () => {
    const rows = await db.invoice.findMany({
      where: { id: { in: [...madeInvoices] } },
      select: { status: true, lastSent: true, payments: true, creditApplied: true },
    });
    expect(rows.length).toBe(madeInvoices.size);
    expect(rows.length).toBeGreaterThan(10);
    for (const r of rows) {
      expect(r).toMatchObject({ status: "DRAFT", lastSent: null, payments: [] });
      expect(r.creditApplied.toNumber()).toBe(0);
    }
  });

  it("7. no answer held a portal token, tax id, passphrase or key hash", async () => {
    // Give one client every secret, then read it every way there is.
    const c = await newClient(a, { external_ref: { source: "handoff", id: unique("eng") } });
    await db.client.update({
      where: { id: c.id },
      data: { taxId: "SECRET-TAX-ID", notes: "SECRET-NOTES", portalPassphraseHash: "SECRET-PASSPHRASE", stripeCustomerId: "cus_SECRET" },
    });
    const i = (await call(a.key, "POST", "invoices", deposit(c.id))).body.data;
    for (const path of [
      `clients/${c.id}`,
      "clients?per_page=100",
      `clients?email=${encodeURIComponent(c.email)}`,
      `invoices/${i.id}`,
      "invoices?per_page=100",
      "projects?per_page=100",
    ]) {
      expect((await call(a.key, "GET", path)).status).toBe(200);
    }
    await call(a.key, "POST", "clients", { name: "Dup", email: c.email });

    const where = { organizationId: { in: [a.id, b.id] } };
    const [clientRows, invoiceRows, keyRows] = await Promise.all([
      db.client.findMany({ where, select: { portalToken: true, emailPreferencesToken: true } }),
      db.invoice.findMany({ where, select: { portalToken: true } }),
      db.apiKey.findMany({ where, select: { hash: true } }),
    ]);
    const secrets = [
      ...clientRows.flatMap((r) => [r.portalToken, r.emailPreferencesToken]),
      ...invoiceRows.map((r) => r.portalToken),
      ...keyRows.map((r) => r.hash),
      a.key,
      b.key,
    ];
    const everything = answers.join("\n");
    expect(answers.length).toBeGreaterThan(100);
    expect(secrets.filter((s) => everything.includes(s))).toEqual([]);
    // Compared as booleans and names, so a failure doesn't print every answer.
    expect(everything.includes("SECRET")).toBe(false);
    const fieldNames = [...new Set([...everything.matchAll(/"(\w+)":/g)].map((m) => m[1]))];
    expect(fieldNames.filter((n) => /portal|token|passphrase|tax_?id$|hash|stripe|credit|sign/i.test(n))).toEqual([]);

    // The saved answers are the same bodies; check what's stored too.
    const stored = await db.apiIdempotencyKey.findMany({ where: { apiKey: where }, select: { answer: true } });
    const storedText = JSON.stringify(stored);
    expect(secrets.filter((x) => storedText.includes(x))).toEqual([]);
    expect(storedText.includes("SECRET")).toBe(false);
  });
});
