import { describe, it, expect, beforeEach, vi } from "vitest";

const cookieGet = vi.fn();
vi.mock("next/headers", () => ({
  cookies: vi.fn().mockImplementation(async () => ({ get: cookieGet })),
  headers: vi.fn().mockImplementation(async () => new Headers({ host: "localhost:3000" })),
}));
vi.mock("bcryptjs", () => ({ default: { compare: vi.fn() } }));
vi.mock("@/server/services/portal-dashboard", () => ({
  dashboardSessionCookieName: (t: string) => `portal_dashboard_${t}`,
  getDashboardSession: vi.fn(),
  generateSessionToken: vi.fn(),
  SESSION_DURATION_MS: 1,
  isSessionExpired: vi.fn(),
}));
vi.mock("@/server/services/encryption", () => ({ encryptJson: vi.fn(), decryptJson: vi.fn() }));
vi.mock("@/server/services/stripe", () => ({ getStripeClient: vi.fn(), createCheckoutSession: vi.fn() }));
vi.mock("@/server/services/notifications", () => ({ notifyOrgAdmins: vi.fn() }));
vi.mock("@/server/services/multi-invoice-payment", () => ({ createMultiInvoiceCheckout: vi.fn() }));

import { portalRouter } from "@/server/routers/portal";
import { createMockContext } from "./mocks/trpc-context";
import { getDashboardSession } from "@/server/services/portal-dashboard";
import { createMultiInvoiceCheckout } from "@/server/services/multi-invoice-payment";
import { MultiInvoicePaymentError } from "@/server/services/multi-invoice-payment-math";
import { pickRefundPayment } from "@/server/services/refunds";

describe("portal.payInvoices", () => {
  let ctx: ReturnType<typeof createMockContext>;
  let caller: ReturnType<typeof portalRouter.createCaller>;

  beforeEach(() => {
    vi.clearAllMocks();
    ctx = createMockContext();
    caller = portalRouter.createCaller(ctx as never);
    (ctx.db.client.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "client-1",
      organizationId: "org-1",
      stripeCustomerId: null,
    });
  });

  it("refuses without a dashboard session", async () => {
    cookieGet.mockReturnValue(undefined);
    await expect(
      caller.payInvoices({ clientToken: "ct", invoiceIds: ["a", "b"] }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(createMultiInvoiceCheckout).not.toHaveBeenCalled();
  });

  it("refuses a session that belongs to another client", async () => {
    cookieGet.mockReturnValue({ value: "sess" });
    vi.mocked(getDashboardSession).mockResolvedValue({ clientId: "client-2", expiresAt: new Date(Date.now() + 1e6) });
    await expect(
      caller.payInvoices({ clientToken: "ct", invoiceIds: ["a"] }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(createMultiInvoiceCheckout).not.toHaveBeenCalled();
  });

  it("passes only the session's client and the invoice ids to the checkout", async () => {
    cookieGet.mockReturnValue({ value: "sess" });
    vi.mocked(getDashboardSession).mockResolvedValue({ clientId: "client-1", expiresAt: new Date(Date.now() + 1e6) });
    vi.mocked(createMultiInvoiceCheckout).mockResolvedValue({ url: "https://checkout.stripe.test/x", multiInvoicePaymentId: "m" });

    const res = await caller.payInvoices({ clientToken: "ct", invoiceIds: ["a", "b"], paymentMethod: "card" });
    expect(res).toEqual({ url: "https://checkout.stripe.test/x" });
    expect(vi.mocked(createMultiInvoiceCheckout).mock.calls[0][0]).toMatchObject({
      clientId: "client-1",
      organizationId: "org-1",
      clientToken: "ct",
      invoiceIds: ["a", "b"],
      paymentMethod: "card",
    });
  });

  it("rejects extra fields like amounts at the schema", async () => {
    cookieGet.mockReturnValue({ value: "sess" });
    vi.mocked(getDashboardSession).mockResolvedValue({ clientId: "client-1", expiresAt: new Date(Date.now() + 1e6) });
    vi.mocked(createMultiInvoiceCheckout).mockResolvedValue({ url: "u", multiInvoicePaymentId: "m" });
    await caller.payInvoices({ clientToken: "ct", invoiceIds: ["a"], amount: 1 } as never);
    // zod strips unknown keys: nothing but ids reaches the service.
    expect(vi.mocked(createMultiInvoiceCheckout).mock.calls[0][0]).not.toHaveProperty("amount");
  });

  it("turns refusals into client-safe errors and hides internal ones", async () => {
    cookieGet.mockReturnValue({ value: "sess" });
    vi.mocked(getDashboardSession).mockResolvedValue({ clientId: "client-1", expiresAt: new Date(Date.now() + 1e6) });
    vi.mocked(createMultiInvoiceCheckout).mockRejectedValueOnce(
      new MultiInvoicePaymentError("MIXED_CURRENCY", "Select invoices in one currency at a time."),
    );
    await expect(caller.payInvoices({ clientToken: "ct", invoiceIds: ["a", "b"] })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Select invoices in one currency at a time.",
    });

    vi.mocked(createMultiInvoiceCheckout).mockRejectedValueOnce(new Error("No such customer: cus_secret"));
    const err = await caller.payInvoices({ clientToken: "ct", invoiceIds: ["a", "b"] }).catch((e) => e);
    expect(err.code).toBe("INTERNAL_SERVER_ERROR");
    expect(err.message).not.toContain("cus_secret");
  });

  it("caps the selection size", async () => {
    cookieGet.mockReturnValue({ value: "sess" });
    vi.mocked(getDashboardSession).mockResolvedValue({ clientId: "client-1", expiresAt: new Date(Date.now() + 1e6) });
    const ids = Array.from({ length: 26 }, (_, i) => `i${i}`);
    await expect(caller.payInvoices({ clientToken: "ct", invoiceIds: ids })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("pickRefundPayment", () => {
  const a = { id: "pay-a" };
  const b = { id: "pay-b" };

  it("uses the only payment on a single-invoice charge", () => {
    expect(pickRefundPayment([a], { metadata: {} })).toBe(a);
  });

  it("uses the payment an app-issued refund names on a shared charge", () => {
    expect(pickRefundPayment([a, b], { metadata: { paymentId: "pay-b" } })).toBe(b);
  });

  it("treats a multi-invoice charge as shared even with one payment row", () => {
    const only = { id: "pay-a", multiInvoicePaymentId: "mip-1" };
    expect(pickRefundPayment([only], { metadata: {} })).toBeNull();
    expect(pickRefundPayment([only], { metadata: { paymentId: "pay-a" } })).toBe(only);
  });

  it("doesn't guess for a dashboard refund on a shared charge", () => {
    expect(pickRefundPayment([a, b], { metadata: {} })).toBeNull();
    expect(pickRefundPayment([a, b], { metadata: { paymentId: "pay-other" } })).toBeNull();
  });
});
