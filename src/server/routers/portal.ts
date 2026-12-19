import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, publicProcedure } from "../trpc";
import { sendEmail } from "@/server/services/email-sender";
import { GatewayType, InvoiceStatus, InvoiceType } from "@/generated/prisma";
import { decryptJson } from "../services/encryption";
import { getStripeClient, createCheckoutSession } from "../services/stripe";
import { resolvePartialPaymentAmount } from "../services/partial-payments";
import { resolveEarlyPayOffer } from "../services/early-payment-discount";
import { cappedInstallmentAmount, invoiceOutstanding } from "../services/invoice-outstanding";
import type { StripeConfig } from "../services/gateway-config";
import {
  dashboardSessionCookieName,
  getDashboardSession,
} from "../services/portal-dashboard";
import { cookies, headers } from "next/headers";
import { getClientIp } from "@/lib/client-ip";
import {
  hashDocument,
  hashSignature,
  validateSignatureData,
  encryptSignature,
} from "../services/signature";
import { getPortalSessionSecret, verifyPortalSession } from "@/lib/portal-session";
import { createRateLimiter } from "@/lib/rate-limit";
import { getAppUrl } from "@/lib/app-url";
import {
  MAX_MULTI_INVOICES,
  MultiInvoicePaymentError,
} from "../services/multi-invoice-payment-math";

// Each comment emails every org admin, so an unthrottled token holder could
// flood their inboxes. 10 comments per portal token per 15 minutes.
const commentLimiter = createRateLimiter({ limit: 10, windowMs: 15 * 60_000 });

// Each multi-invoice checkout calls Stripe several times (look up and expire
// earlier checkouts, create a customer and a session). 10 per client per 5 minutes.
const multiPayLimiter = createRateLimiter({ limit: 10, windowMs: 5 * 60_000 });

const MULTI_PAY_ERROR_CODES: Record<
  MultiInvoicePaymentError["code"],
  "NOT_FOUND" | "BAD_REQUEST" | "CONFLICT" | "PRECONDITION_FAILED"
> = {
  NOT_FOUND: "NOT_FOUND",
  DUPLICATE: "BAD_REQUEST",
  TOO_MANY: "BAD_REQUEST",
  NOT_PAYABLE: "BAD_REQUEST",
  NOTHING_DUE: "BAD_REQUEST",
  MIXED_CURRENCY: "BAD_REQUEST",
  PAYMENT_IN_PROGRESS: "CONFLICT",
  PAYMENT_JUST_MADE: "CONFLICT",
  GATEWAY_UNAVAILABLE: "PRECONDITION_FAILED",
  METHOD_UNAVAILABLE: "PRECONDITION_FAILED",
};

const PAYABLE_STATUSES: InvoiceStatus[] = [
  InvoiceStatus.SENT,
  InvoiceStatus.PARTIALLY_PAID,
  InvoiceStatus.OVERDUE,
];

// Org fields the portal renders directly (branding + address). Excludes
// internal settings like late-fee config, smart-reminder thresholds, and
// stripeTax* flags that the public portal never reads.
const portalOrgSelect = {
  id: true,
  name: true,
  logoUrl: true,
  brandColor: true,
  brandFont: true,
  hidePoweredBy: true,
  portalTagline: true,
  portalFooterText: true,
  invoiceTemplate: true,
  invoiceFontFamily: true,
  invoiceAccentColor: true,
  invoiceShowLogo: true,
  invoiceFooterText: true,
  phone: true,
  addressLine1: true,
  addressLine2: true,
  city: true,
  state: true,
  postalCode: true,
  country: true,
} as const;

// Client fields the portal-token flows (getInvoice, createStripeCheckout)
// actually use. This endpoint is unauthenticated (invoice-scoped token
// only), so it must never expose portalToken, portalPassphraseHash,
// portalPassphraseResetTokenHash, emailPreferencesToken, stripeCustomerId,
// or other client PII/settings beyond the invoice "bill to" display.
const portalClientSelect = {
  id: true,
  name: true,
  email: true,
} as const;

async function getInvoiceByToken(db: typeof import("../db").db, token: string) {
  const invoice = await db.invoice.findUnique({
    where: { portalToken: token },
    include: {
      client: { select: portalClientSelect },
      currency: true,
      organization: { select: portalOrgSelect },
      lines: {
        include: { taxes: { include: { tax: true } } },
        orderBy: { sort: "asc" },
      },
      payments: { orderBy: { paidAt: "asc" } },
      partialPayments: { orderBy: { sortOrder: "asc" } },
    },
  });
  if (!invoice) throw new TRPCError({ code: "NOT_FOUND" });
  return invoice;
}

/**
 * Live early-pay offer for a portal invoice, or null. The discount is taken
 * off what is still owed (`outstanding`), not off total less payments.
 */
function getInvoiceEarlyPayOffer(
  invoice: Awaited<ReturnType<typeof getInvoiceByToken>>,
  outstanding: number,
  now = new Date(),
) {
  return resolveEarlyPayOffer({
    percent: invoice.earlyPayDiscountPercent?.toNumber(),
    days: invoice.earlyPayDiscountDays,
    invoiceDate: invoice.date,
    status: invoice.status,
    total: outstanding,
    paidSoFar: 0,
    hasInstallments: (invoice.partialPayments ?? []).some((pp) => !pp.isPaid),
    redeemedAt: invoice.earlyPayDiscountRedeemedAt,
    now,
  });
}

/**
 * Guard for dashboard-scoped portal procedures: the caller must present a
 * valid dashboard session cookie (issued by the passphrase gate at
 * /api/portal/dashboard/[clientToken]/auth) — the portal link token alone
 * must not expose saved cards or retainer data when a passphrase is set.
 */
async function requireDashboardSession(
  db: typeof import("../db").db,
  clientToken: string,
) {
  const client = await db.client.findUnique({
    where: { portalToken: clientToken },
    select: { id: true, organizationId: true, stripeCustomerId: true },
  });
  if (!client) throw new TRPCError({ code: "NOT_FOUND" });

  const cookieStore = await cookies();
  const presented = cookieStore.get(dashboardSessionCookieName(clientToken))?.value;
  const session = presented ? await getDashboardSession(db, presented) : null;
  if (!session || session.clientId !== client.id) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }
  return client;
}

/**
 * Caller IP for the signature audit trail. headers() only resolves inside a
 * request scope; anywhere else (server-side callers, unit tests) fall back to
 * the same "unknown" getClientIp uses when no address header is present.
 */
async function requestIp(): Promise<string> {
  try {
    return getClientIp(await headers());
  } catch {
    return "unknown";
  }
}

/**
 * Conditional passphrase gate for invoice-token portal procedures. If the
 * invoice's client has set a portal passphrase, the caller must present a
 * valid portal_auth_<token> session cookie (the same cookie the page-level
 * layout checks). Clients with no passphrase leave the link as the sole
 * credential, exactly as the portal page layout does.
 *
 * These procedures are separate HTTP endpoints from the page tree, so the
 * layout's redirect() is not a security boundary for them — this must run
 * server-side here. Mirrors the hand-rolled checks in the estimate/pdf/
 * signProposal routes.
 */
async function requireInvoicePortalSession(
  db: typeof import("../db").db,
  token: string,
) {
  const invoice = await db.invoice.findUnique({
    where: { portalToken: token },
    select: { client: { select: { portalPassphraseHash: true } } },
  });
  const storedHash = invoice?.client?.portalPassphraseHash ?? null;
  if (!storedHash) return;

  const cookieStore = await cookies();
  const cookieVal = cookieStore.get(`portal_auth_${token}`)?.value;
  if (
    !cookieVal ||
    !verifyPortalSession(cookieVal, token, getPortalSessionSecret(), storedHash)
  ) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }
}

/**
 * getInvoiceByToken loads the invoice with a bare `include`, so every scalar
 * column comes back. The caller here may hold nothing stronger than the
 * emailed link, so drop the fields that are internal bookkeeping: staff
 * payment notes, gateway transaction ids and fees, the signer's IP, internal
 * CC lists, dunning state, Stripe Tax ids, and the time-entry/expense/task
 * ids a line was billed from.
 */
/* eslint-disable @typescript-eslint/no-unused-vars */
function redactInvoiceForPortal<
  T extends {
    payments: Array<Record<string, unknown>>;
    lines: Array<Record<string, unknown>>;
  },
>(invoice: T) {
  const {
    signedByIp,
    scheduledSendCc,
    dunningEscalatedAt,
    reminderSequenceId,
    stripeTaxCalculationId,
    stripeTaxTransactionId,
    ...safe
  } = invoice as T & Record<string, unknown>;
  return {
    ...(safe as Omit<
      T,
      | "signedByIp"
      | "scheduledSendCc"
      | "dunningEscalatedAt"
      | "reminderSequenceId"
      | "stripeTaxCalculationId"
      | "stripeTaxTransactionId"
      | "payments"
      | "lines"
    >),
    payments: invoice.payments.map(
      ({ notes, transactionId, gatewayFee, ...payment }) =>
        payment as Omit<T["payments"][number], "notes" | "transactionId" | "gatewayFee">,
    ),
    lines: invoice.lines.map(
      ({ sourceTable, sourceId, ...line }) =>
        line as Omit<T["lines"][number], "sourceTable" | "sourceId">,
    ),
  };
}
/* eslint-enable @typescript-eslint/no-unused-vars */

export const portalRouter = router({
  getInvoice: publicProcedure
    .input(z.object({ token: z.string() }))
    .query(async ({ ctx, input }) => {
      await requireInvoicePortalSession(ctx.db, input.token);
      const invoice = await getInvoiceByToken(ctx.db, input.token);

      // Load enabled gateways (safe — no secrets)
      const gateways = await ctx.db.gatewaySetting.findMany({
        where: { organizationId: invoice.organizationId, isEnabled: true },
        select: { gatewayType: true, surcharge: true, label: true },
      });

      // Load public comments (non-private only)
      const comments = await ctx.db.comment.findMany({
        where: { invoiceId: invoice.id, isPrivate: false },
        orderBy: { createdAt: "asc" },
        select: { id: true, body: true, authorName: true, createdAt: true },
      });

      return { invoice: redactInvoiceForPortal(invoice), gateways, comments };
    }),

  listInvoices: publicProcedure
    .input(z.object({ token: z.string() }))
    .query(async ({ ctx, input }) => {
      await requireInvoicePortalSession(ctx.db, input.token);
      // Use the portal token to find the invoice and determine the client
      const invoice = await ctx.db.invoice.findUnique({
        where: { portalToken: input.token },
        select: { id: true, clientId: true, organizationId: true },
      });
      if (!invoice) throw new TRPCError({ code: "NOT_FOUND" });

      const invoices = await ctx.db.invoice.findMany({
        where: {
          clientId: invoice.clientId,
          organizationId: invoice.organizationId,
          isArchived: false,
          // Drafts are unsent work in progress — never show them to the client.
          status: { not: InvoiceStatus.DRAFT },
        },
        select: {
          id: true,
          number: true,
          status: true,
          date: true,
          dueDate: true,
          total: true,
          currency: { select: { code: true, symbol: true, symbolPosition: true } },
        },
        orderBy: { date: "desc" },
      });

      // A single invoice token only proves ownership of that one invoice --
      // never hand back the portalToken of a sibling invoice/estimate (that
      // would let a holder of one token harvest bearer tokens for every
      // other invoice belonging to the same client). Only the invoice the
      // caller actually authenticated with may carry its own token back.
      return invoices.map((inv) => ({
        ...inv,
        portalToken: inv.id === invoice.id ? input.token : null,
      }));
    }),

  createStripeCheckout: publicProcedure
    .input(
      z.object({
        token: z.string(),
        partialPaymentId: z.string().optional(),
        payFullBalance: z.boolean().optional(),
        // Card and bank debit are separate sessions with separate surcharges.
        paymentMethod: z.enum(["card", "bank_debit"]).default("card"),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await requireInvoicePortalSession(ctx.db, input.token);
      const invoice = await getInvoiceByToken(ctx.db, input.token);

      if (!PAYABLE_STATUSES.includes(invoice.status)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invoice is not payable" });
      }

      // What the client still owes: total less payments, client credit,
      // credit notes and retainer drawdowns. Every amount below is derived
      // from it, so no path charges the bare invoice total. Credit-note
      // applications are read here rather than in getInvoiceByToken so they
      // never ride along in the getInvoice response.
      const creditNotesReceived = await ctx.db.creditNoteApplication.findMany({
        where: { invoiceId: invoice.id, organizationId: invoice.organizationId },
        select: { amount: true },
      });
      const outstanding = invoiceOutstanding({ ...invoice, creditNotesReceived });
      if (outstanding <= 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invoice already fully paid" });
      }

      // Default (and payFullBalance): the whole outstanding balance.
      let amountOverride = outstanding;
      let partialPaymentId: string | undefined;
      let extraMetadata: Record<string, string> | undefined;

      // Early-pay discount: any full-balance charge initiated within the
      // window is charged the discounted balance. The webhook reads the
      // metadata back and books the discount when the session settles.
      const earlyPayOffer = input.partialPaymentId
        ? null
        : getInvoiceEarlyPayOffer(invoice, outstanding);
      if (earlyPayOffer) {
        amountOverride = earlyPayOffer.discountedBalance;
        extraMetadata = {
          earlyPayDiscountAmount: earlyPayOffer.discountAmount.toFixed(2),
        };
      }

      if (input.partialPaymentId) {
        const partial = await ctx.db.partialPayment.findUnique({
          where: { id: input.partialPaymentId },
        });
        if (!partial || partial.invoiceId !== invoice.id) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid installment" });
        }
        if (partial.isPaid) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Installment already paid" });
        }
        // Capped at what is still owed, so credit applied after the schedule
        // was set never makes the installments add up to more than the balance.
        amountOverride = cappedInstallmentAmount(
          resolvePartialPaymentAmount(partial, invoice.total),
          outstanding,
        );
        partialPaymentId = partial.id;
      }

      const gateway = await ctx.db.gatewaySetting.findUnique({
        where: {
          organizationId_gatewayType: {
            organizationId: invoice.organizationId,
            gatewayType: GatewayType.STRIPE,
          },
        },
      });
      if (!gateway?.isEnabled) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Stripe is not enabled" });
      }

      const config = decryptJson<StripeConfig>(gateway.configJson);
      const stripeClient = getStripeClient(config.secretKey);

      // stripeCustomerId is deliberately not part of portalClientSelect
      // (it must never be serialized back to an unauthenticated portal
      // caller via getInvoice) — fetch it separately for server-side use
      // when creating the Stripe checkout session.
      const clientStripeInfo = await ctx.db.client.findUnique({
        where: { id: invoice.clientId },
        select: { stripeCustomerId: true },
      });

      const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
      const { url } = await createCheckoutSession({
        stripeClient,
        invoice: {
          id: invoice.id,
          number: invoice.number,
          total: invoice.total,
          currency: invoice.currency,
          portalToken: invoice.portalToken,
          organizationId: invoice.organizationId,
          clientId: invoice.clientId,
        },
        surcharge:
          input.paymentMethod === "bank_debit"
            ? gateway.bankDebitSurcharge.toNumber()
            : gateway.surcharge.toNumber(),
        appUrl,
        partialPaymentId,
        amountOverride,
        clientEmail: invoice.client.email,
        clientName: invoice.client.name,
        stripeCustomerId: clientStripeInfo?.stripeCustomerId ?? null,
        paymentMethod: input.paymentMethod,
        achDebitEnabled: config.achDebitEnabled,
        sepaDebitEnabled: config.sepaDebitEnabled,
        extraMetadata,
      });

      return { url };
    }),

  addComment: publicProcedure
    .input(
      z.object({
        token: z.string(),
        body: z.string().min(1).max(2000),
        authorName: z.string().min(1).max(100),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await requireInvoicePortalSession(ctx.db, input.token);
      if (commentLimiter.isLimited(input.token)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many comments. Please try again later.",
        });
      }
      const invoice = await ctx.db.invoice.findUnique({
        where: { portalToken: input.token },
        select: {
          id: true,
          number: true,
          organizationId: true,
          client: { select: { name: true } },
          organization: {
            select: {
              name: true,
              logoUrl: true,
              members: { select: { role: true, user: { select: { email: true } } } },
            },
          },
        },
      });
      if (!invoice) throw new TRPCError({ code: "NOT_FOUND" });

      const comment = await ctx.db.comment.create({
        data: {
          body: input.body,
          isPrivate: false,
          authorName: input.authorName,
          invoiceId: invoice.id,
          organizationId: invoice.organizationId,
        },
        select: { id: true, body: true, authorName: true, createdAt: true },
      });

      // Fire-and-forget notifications (non-fatal)
      try {
        const { render } = await import("@react-email/render");
        const { InvoiceCommentEmail } = await import("@/emails/InvoiceCommentEmail");
        const { notifyOrgAdmins } = await import("@/server/services/notifications");

        const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
        const invoiceLink = `${appUrl}/invoices/${invoice.id}`;

        const html = await render(
          InvoiceCommentEmail({
            invoiceNumber: invoice.number,
            clientName: invoice.client.name,
            authorName: input.authorName,
            commentBody: input.body,
            orgName: invoice.organization.name,
            invoiceLink,
            logoUrl: invoice.organization.logoUrl ?? undefined,
          }),
        );

        const adminEmails = invoice.organization.members
          .filter((m) => m.user.email && m.role === "ADMIN")
          .map((m) => m.user.email as string);

        if (adminEmails.length > 0) {
          await sendEmail({
            organizationId: invoice.organizationId,
            to: adminEmails,
            subject: `New comment on Invoice #${invoice.number} from ${input.authorName}`,
            html,
          });
        }

        await notifyOrgAdmins(invoice.organizationId, {
          type: "INVOICE_COMMENT",
          title: `New comment on Invoice #${invoice.number}`,
          body: `${input.authorName}: ${input.body.slice(0, 100)}${input.body.length > 100 ? "…" : ""}`,
          link: `/invoices/${invoice.id}`,
        });
      } catch {
        // Notification failure is non-fatal
      }

      return comment;
    }),

  listHoursRetainers: publicProcedure
    .input(z.object({ clientToken: z.string() }))
    .query(async ({ ctx, input }) => {
      const client = await requireDashboardSession(ctx.db, input.clientToken);

      const { listPortalRetainers } = await import(
        "@/server/services/portal-hours-retainers"
      );
      return listPortalRetainers(ctx.db, client.id);
    }),

  /**
   * Pay several of the signed-in client's invoices with one Stripe Checkout.
   * Dashboard session only: the client comes from the session, the request
   * names invoice ids, and every amount is computed server-side.
   */
  payInvoices: publicProcedure
    .input(
      z.object({
        clientToken: z.string().min(1).max(200),
        invoiceIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_MULTI_INVOICES),
        paymentMethod: z.enum(["card", "bank_debit"]).default("card"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const client = await requireDashboardSession(ctx.db, input.clientToken);
      if (multiPayLimiter.isLimited(client.id)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many payment attempts. Please try again in a few minutes.",
        });
      }

      const { createMultiInvoiceCheckout } = await import(
        "../services/multi-invoice-payment"
      );
      try {
        const { url } = await createMultiInvoiceCheckout({
          db: ctx.db,
          clientId: client.id,
          organizationId: client.organizationId,
          clientToken: input.clientToken,
          invoiceIds: input.invoiceIds,
          paymentMethod: input.paymentMethod,
          appUrl: await getAppUrl(),
        });
        return { url };
      } catch (err) {
        if (err instanceof MultiInvoicePaymentError) {
          throw new TRPCError({ code: MULTI_PAY_ERROR_CODES[err.code], message: err.message });
        }
        // Stripe and database errors can carry account or internal detail.
        console.error("[portal.payInvoices] checkout failed:", err);
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Could not start the payment. Please try again.",
        });
      }
    }),

  savedCards: publicProcedure
    .input(z.object({ clientToken: z.string() }))
    .query(async ({ ctx, input }) => {
      const client = await requireDashboardSession(ctx.db, input.clientToken);

      return ctx.db.savedPaymentMethod.findMany({
        where: { clientId: client.id, organizationId: client.organizationId },
        select: {
          id: true,
          last4: true,
          brand: true,
          expiresMonth: true,
          expiresYear: true,
          isDefault: true,
        },
        orderBy: { isDefault: "desc" },
      });
    }),

  removeCard: publicProcedure
    .input(z.object({ clientToken: z.string(), cardId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const client = await requireDashboardSession(ctx.db, input.clientToken);

      const card = await ctx.db.savedPaymentMethod.findFirst({
        where: { id: input.cardId, clientId: client.id, organizationId: client.organizationId },
      });
      if (!card) throw new TRPCError({ code: "NOT_FOUND" });

      // Detach from Stripe if possible
      if (client.stripeCustomerId) {
        try {
          const gw = await ctx.db.gatewaySetting.findFirst({
            where: { organizationId: client.organizationId, gatewayType: "STRIPE", isEnabled: true },
          });
          if (gw) {
            const { decryptJson } = await import("@/server/services/encryption");
            const { getStripeClient } = await import("@/server/services/stripe");
            const config = decryptJson<{ secretKey: string }>(gw.configJson);
            const stripe = getStripeClient(config.secretKey);
            await stripe.paymentMethods.detach(card.stripePaymentMethodId);
          }
        } catch (err) {
          console.error("Failed to detach card from Stripe:", err);
        }
      }

      await ctx.db.savedPaymentMethod.delete({ where: { id: card.id } });
      return { success: true };
    }),

  signProposal: publicProcedure
    .input(
      z.object({
        token: z.string(),
        signedByName: z.string().min(1).max(200),
        signedByEmail: z.string().email(),
        signatureData: z.string(),
        legalConsent: z.literal(true),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Validate signature data format
      if (!validateSignatureData(input.signatureData)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Invalid signature data",
        });
      }

      // Find invoice by portal token
      const invoice = await ctx.db.invoice.findUnique({
        where: { portalToken: input.token },
        include: {
          proposalContent: true,
          client: { select: { name: true, portalPassphraseHash: true } },
          organization: {
            select: {
              name: true,
              members: { select: { role: true, user: { select: { email: true } } } },
            },
          },
        },
      });

      if (!invoice) {
        throw new TRPCError({ code: "NOT_FOUND" });
      }

      // Must be an ESTIMATE type
      if (invoice.type !== InvoiceType.ESTIMATE) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only estimates/proposals can be signed",
        });
      }

      // If the client's portal is passphrase-protected, require a valid
      // portal-auth session for this token before recording a legally
      // binding signature (mirrors /api/portal/[token]/estimate/route.ts).
      const storedPassphraseHash = invoice.client?.portalPassphraseHash ?? null;
      if (storedPassphraseHash) {
        const cookieStore = await cookies();
        const authCookie = cookieStore.get(`portal_auth_${input.token}`);
        if (
          !authCookie ||
          !verifyPortalSession(authCookie.value, input.token, getPortalSessionSecret(), storedPassphraseHash)
        ) {
          throw new TRPCError({ code: "UNAUTHORIZED" });
        }
      }

      // Must not already be signed
      if (invoice.signedAt) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This proposal has already been signed",
        });
      }

      // Hash document sections and signature
      const sections = (invoice.proposalContent?.sections as Array<{
        key: string;
        title: string;
        content: string;
      }>) ?? [];
      const documentHash = hashDocument(sections);
      const signatureHash = hashSignature(input.signatureData);

      // Encrypt signature data for storage
      const encryptedSignature = encryptSignature(input.signatureData);

      const now = new Date();
      const signedByIp = await requestIp();

      // Update invoice with signature fields and ACCEPTED status
      const updated = await ctx.db.invoice.update({
        where: { id: invoice.id },
        data: {
          signedAt: now,
          signedByName: input.signedByName,
          signedByEmail: input.signedByEmail,
          signedByIp,
          signatureData: encryptedSignature,
          status: InvoiceStatus.ACCEPTED,
        },
      });

      // Create signature audit log
      await ctx.db.signatureAuditLog.create({
        data: {
          invoiceId: invoice.id,
          organizationId: invoice.organizationId,
          signedByName: input.signedByName,
          signedByEmail: input.signedByEmail,
          signedByIp,
          documentHash,
          signatureHash,
        },
      });

      // Fire notification (non-fatal)
      try {
        const { notifyOrgAdmins } = await import("@/server/services/notifications");
        await notifyOrgAdmins(invoice.organizationId, {
          type: "ESTIMATE_ACCEPTED",
          title: `Proposal #${invoice.number} signed`,
          body: `${input.signedByName} signed the proposal`,
          link: `/invoices/${invoice.id}`,
        });
      } catch {
        // Notification failure is non-fatal
      }

      // Send email notification (non-fatal)
      try {
        const { render } = await import("@react-email/render");
        const { ProposalSignedEmail } = await import("@/emails/ProposalSignedEmail");

        const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
        const invoiceLink = `${appUrl}/invoices/${invoice.id}`;

        const html = await render(
          ProposalSignedEmail({
            invoiceNumber: invoice.number,
            clientName: invoice.client.name,
            signedByName: input.signedByName,
            signedByEmail: input.signedByEmail,
            signedAt: now.toLocaleDateString("en-US", {
              year: "numeric",
              month: "long",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            }),
            orgName: invoice.organization.name,
            invoiceLink,
            proposalPdfLink: `${appUrl}/api/portal/${input.token}/proposal-pdf`,
          }),
        );

        const adminEmails = invoice.organization.members
          .filter((m) => m.user.email && m.role === "ADMIN")
          .map((m) => m.user.email as string);

        if (adminEmails.length > 0) {
          await sendEmail({
            organizationId: invoice.organizationId,
            to: adminEmails,
            subject: `Proposal #${invoice.number} signed by ${input.signedByName}`,
            html,
          });
        }
      } catch {
        // Email failure is non-fatal
      }

      return { status: updated.status, signedAt: updated.signedAt };
    }),
});
