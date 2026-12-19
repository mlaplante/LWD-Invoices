/**
 * Multi-invoice portal payment: starting the checkout.
 *
 * A signed-in client picks several of their open invoices on the portal
 * dashboard and pays them with one Stripe Checkout. The security model is the
 * dashboard's: the client comes only from the dashboard session, and every
 * invoice must belong to that client and organization. The request names
 * invoices and nothing else; every amount is computed here from the invoice
 * rows and stored in MultiInvoicePayment / MultiInvoicePaymentAllocation
 * before Stripe is called, so the webhook books exactly what was priced.
 *
 * Settlement lives in multi-invoice-payment-settlement.ts.
 */
import type Stripe from "stripe";
import type { PrismaClient } from "@/generated/prisma";
import { GatewayType, MultiInvoicePaymentStatus, Prisma } from "@/generated/prisma";
import { decryptJson } from "./encryption";
import type { StripeConfig } from "./gateway-config";
import { getStripeClient, resolvePaymentMethodTypes } from "./stripe";
import {
  MAX_MULTI_INVOICES,
  MultiInvoicePaymentError,
  fromCents,
  planShares,
  splitSurcharge,
  type ShareInput,
} from "./multi-invoice-payment-math";

export { MAX_MULTI_INVOICES, MultiInvoicePaymentError } from "./multi-invoice-payment-math";

/** PaymentIntent metadata marker. Not in the webhook's backstop list, so only the checkout handler records it. */
export const MULTI_INVOICE_SOURCE = "portal_multi";

type Db = PrismaClient;

/** Prisma select for everything planShares needs from an invoice. */
export const multiInvoiceShareSelect = {
  id: true,
  number: true,
  status: true,
  type: true,
  date: true,
  total: true,
  creditApplied: true,
  retainerApplied: true,
  bankPaymentProcessingAt: true,
  earlyPayDiscountPercent: true,
  earlyPayDiscountDays: true,
  earlyPayDiscountRedeemedAt: true,
  isArchived: true,
  currency: { select: { code: true, symbol: true, symbolPosition: true } },
  payments: { select: { amount: true, method: true } },
  creditNotesReceived: { select: { amount: true } },
  partialPayments: { select: { isPaid: true } },
} satisfies Prisma.InvoiceSelect;

type ShareRow = Prisma.InvoiceGetPayload<{ select: typeof multiInvoiceShareSelect }>;

export function toShareInput(inv: ShareRow): ShareInput {
  return {
    id: inv.id,
    number: inv.number,
    status: inv.status,
    type: inv.type,
    currencyCode: inv.currency.code,
    total: Number(inv.total),
    payments: inv.payments.map((p) => ({ amount: Number(p.amount), method: p.method })),
    creditApplied: Number(inv.creditApplied),
    creditNotesApplied: inv.creditNotesReceived.reduce((s, c) => s + Number(c.amount), 0),
    retainerApplied: Number(inv.retainerApplied),
    bankPaymentProcessingAt: inv.bankPaymentProcessingAt,
    hasUnpaidInstallments: inv.partialPayments.some((pp) => !pp.isPaid),
    invoiceDate: inv.date,
    earlyPayDiscountPercent:
      inv.earlyPayDiscountPercent == null ? null : Number(inv.earlyPayDiscountPercent),
    earlyPayDiscountDays: inv.earlyPayDiscountDays,
    earlyPayDiscountRedeemedAt: inv.earlyPayDiscountRedeemedAt,
  };
}

/**
 * Load the client's invoices by id, scoped to the client and organization.
 * An id that is unknown, someone else's, a draft or archived is refused with
 * the same answer, so the endpoint can't be used to probe for invoices.
 */
async function loadClientInvoices(
  db: Db,
  opts: { clientId: string; organizationId: string; invoiceIds: string[] },
): Promise<ShareRow[]> {
  const rows = await db.invoice.findMany({
    where: {
      id: { in: opts.invoiceIds },
      clientId: opts.clientId,
      organizationId: opts.organizationId,
      isArchived: false,
      status: { not: "DRAFT" },
    },
    select: multiInvoiceShareSelect,
  });
  if (rows.length !== opts.invoiceIds.length) {
    throw new MultiInvoicePaymentError("NOT_FOUND", "One of these invoices couldn't be found.");
  }
  // Keep the client's selection order for the Stripe line items.
  const byId = new Map(rows.map((r) => [r.id, r]));
  return opts.invoiceIds.map((id) => byId.get(id)!);
}

/**
 * Close earlier, unpaid multi-invoice checkouts that cover any of these
 * invoices, so the client can't pay the same invoice twice from two tabs.
 * A checkout that is clearing (bank debit) or was just paid blocks a new one.
 */
async function retirePriorCheckouts(
  db: Db,
  stripe: Stripe,
  opts: { clientId: string; organizationId: string; invoiceIds: string[] },
): Promise<void> {
  const priors = await db.multiInvoicePayment.findMany({
    where: {
      clientId: opts.clientId,
      organizationId: opts.organizationId,
      status: { in: [MultiInvoicePaymentStatus.PENDING, MultiInvoicePaymentStatus.PROCESSING] },
      allocations: { some: { invoiceId: { in: opts.invoiceIds } } },
    },
    select: { id: true, status: true, stripeSessionId: true },
  });

  for (const prior of priors) {
    if (prior.status === MultiInvoicePaymentStatus.PROCESSING) {
      throw new MultiInvoicePaymentError(
        "PAYMENT_IN_PROGRESS",
        "A bank payment for one of these invoices is still clearing.",
      );
    }
    if (!prior.stripeSessionId) {
      // Creation failed before Stripe answered; nothing can be paid on it.
      await expire(db, prior.id);
      continue;
    }
    const session = await stripe.checkout.sessions.retrieve(prior.stripeSessionId);
    if (session.status === "open") {
      await stripe.checkout.sessions.expire(prior.stripeSessionId);
      await expire(db, prior.id);
    } else if (session.status === "expired") {
      await expire(db, prior.id);
    } else {
      // Complete: the money is in, and the webhook will record it.
      throw new MultiInvoicePaymentError(
        "PAYMENT_JUST_MADE",
        "A payment for one of these invoices was just made. Refresh the page to see what's still due.",
      );
    }
  }
}

async function expire(db: Db, id: string) {
  await db.multiInvoicePayment.updateMany({
    where: { id, status: MultiInvoicePaymentStatus.PENDING },
    data: { status: MultiInvoicePaymentStatus.EXPIRED },
  });
}

export async function createMultiInvoiceCheckout(opts: {
  db: Db;
  clientId: string;
  organizationId: string;
  /** The client's own dashboard token, for the return URLs. */
  clientToken: string;
  invoiceIds: string[];
  paymentMethod: "card" | "bank_debit";
  appUrl: string;
  now?: Date;
  /** Test seam; defaults to the org's configured Stripe account. */
  stripeClient?: Stripe;
}): Promise<{ url: string; multiInvoicePaymentId: string }> {
  const { db, clientId, organizationId } = opts;
  const invoiceIds = opts.invoiceIds;

  if (new Set(invoiceIds).size !== invoiceIds.length) {
    throw new MultiInvoicePaymentError("DUPLICATE", "Each invoice can be selected once.");
  }
  if (invoiceIds.length > MAX_MULTI_INVOICES) {
    throw new MultiInvoicePaymentError(
      "TOO_MANY",
      `You can pay up to ${MAX_MULTI_INVOICES} invoices at once.`,
    );
  }

  const client = await db.client.findFirst({
    where: { id: clientId, organizationId },
    select: { id: true, email: true, name: true, stripeCustomerId: true },
  });
  if (!client) throw new MultiInvoicePaymentError("NOT_FOUND", "Client not found.");

  const rows = await loadClientInvoices(db, { clientId, organizationId, invoiceIds });
  const { shares, currencyCode } = planShares(rows.map(toShareInput), opts.now ?? new Date());

  const gateway = await db.gatewaySetting.findFirst({
    where: { organizationId, gatewayType: GatewayType.STRIPE, isEnabled: true },
  });
  if (!gateway) {
    throw new MultiInvoicePaymentError("GATEWAY_UNAVAILABLE", "Online payment is not available.");
  }
  let config: StripeConfig;
  let stripe: Stripe;
  try {
    config = decryptJson<StripeConfig>(gateway.configJson);
    stripe = opts.stripeClient ?? getStripeClient(config.secretKey);
  } catch {
    throw new MultiInvoicePaymentError("GATEWAY_UNAVAILABLE", "Online payment is not available.");
  }

  const allowedTypes = resolvePaymentMethodTypes({
    paymentMethod: opts.paymentMethod,
    currencyCode,
    achDebitEnabled: config.achDebitEnabled ?? false,
    sepaDebitEnabled: config.sepaDebitEnabled ?? false,
  });
  if (allowedTypes.length === 0) {
    throw new MultiInvoicePaymentError(
      "METHOD_UNAVAILABLE",
      "Bank payment isn't available for these invoices.",
    );
  }

  await retirePriorCheckouts(db, stripe, { clientId, organizationId, invoiceIds });

  const surchargePercent =
    opts.paymentMethod === "bank_debit"
      ? Number(gateway.bankDebitSurcharge)
      : Number(gateway.surcharge);
  const surcharges = splitSurcharge(
    shares.map((s) => s.amountCents),
    surchargePercent,
  );
  const baseCents = shares.reduce((s, sh) => s + sh.amountCents, 0);
  const surchargeCents = surcharges.reduce((s, c) => s + c, 0);

  const record = await db.multiInvoicePayment.create({
    data: {
      status: MultiInvoicePaymentStatus.PENDING,
      currencyCode,
      paymentMethod: opts.paymentMethod,
      baseAmount: new Prisma.Decimal(fromCents(baseCents)),
      surchargeAmount: new Prisma.Decimal(fromCents(surchargeCents)),
      totalAmount: new Prisma.Decimal(fromCents(baseCents + surchargeCents)),
      clientId,
      organizationId,
      allocations: {
        create: shares.map((s, i) => ({
          invoiceId: s.invoiceId,
          amount: new Prisma.Decimal(fromCents(s.amountCents)),
          surchargeAmount: new Prisma.Decimal(fromCents(surcharges[i])),
          earlyPayDiscount: new Prisma.Decimal(fromCents(s.earlyPayDiscountCents)),
        })),
      },
    },
    select: { id: true },
  });

  try {
    let customer = client.stripeCustomerId ?? undefined;
    if (!customer && client.email) {
      const created = await stripe.customers.create(
        { email: client.email, name: client.name, metadata: { orgId: organizationId } },
        { idempotencyKey: `multi-invoice-customer-${record.id}` },
      );
      customer = created.id;
      // Keep it, so repeated checkouts reuse one Stripe customer.
      await db.client.updateMany({
        where: { id: clientId, organizationId, stripeCustomerId: null },
        data: { stripeCustomerId: customer },
      });
    }

    const metadata = {
      orgId: organizationId,
      clientId,
      multiInvoicePaymentId: record.id,
    };
    const returnBase = `${opts.appUrl}/portal/dashboard/${encodeURIComponent(opts.clientToken)}`;
    const session = await stripe.checkout.sessions.create(
      {
        mode: "payment",
        allowed_payment_method_types: allowedTypes,
        ...(customer ? { customer } : {}),
        line_items: shares.map((s, i) => ({
          quantity: 1,
          price_data: {
            currency: currencyCode.toLowerCase(),
            unit_amount: s.amountCents + surcharges[i],
            product_data: { name: `Invoice #${s.number}` },
          },
        })),
        payment_intent_data: {
          setup_future_usage: "off_session",
          description: `Invoices ${shares.map((s) => `#${s.number}`).join(", ")}`.slice(0, 500),
          metadata: { ...metadata, source: MULTI_INVOICE_SOURCE },
        },
        metadata,
        success_url: `${returnBase}?payment=success`,
        cancel_url: `${returnBase}?payment=cancelled`,
      },
      { idempotencyKey: `multi-invoice-session-${record.id}` },
    );
    if (!session.url) throw new Error("Stripe session URL missing");

    await db.multiInvoicePayment.update({
      where: { id: record.id },
      data: { stripeSessionId: session.id },
    });
    return { url: session.url, multiInvoicePaymentId: record.id };
  } catch (err) {
    await expire(db, record.id).catch(() => {});
    throw err;
  }
}
