import { NextResponse } from "next/server";
import { db } from "@/server/db";
import { GatewayType } from "@/generated/prisma";
import { decryptJson } from "@/server/services/encryption";
import {
  createCheckoutSession,
  getStripeClient,
} from "@/server/services/stripe";
import { headers } from "next/headers";
import { createRateLimiter } from "@/lib/rate-limit";
import { safeErrorResponse } from "@/lib/api-errors";
import { resolveEarlyPayOffer } from "@/server/services/early-payment-discount";
import { resolvePartialPaymentAmount } from "@/server/services/partial-payments";
import {
  cappedInstallmentAmount,
  invoiceOutstanding,
  outstandingInclude,
} from "@/server/services/invoice-outstanding";
import { resolveAppUrlFromHeaders } from "@/lib/app-url";
import { cookies } from "next/headers";
import { getPortalSessionSecret, verifyPortalSession } from "@/lib/portal-session";

// 10 payment attempts per token per 5 minutes
const payLimiter = createRateLimiter({ limit: 10, windowMs: 5 * 60_000 });

const PAYABLE_STATUSES = ["SENT", "PARTIALLY_PAID", "OVERDUE"] as const;

type StripeConfig = {
  secretKey: string;
  publishableKey: string;
  webhookSecret: string;
  achDebitEnabled?: boolean;
  sepaDebitEnabled?: boolean;
};

export async function GET(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params;
  const url = new URL(request.url);
  const partialPaymentId = url.searchParams.get("partialPaymentId");
  // ?method=bank starts a bank-debit (ACH/SEPA) session with its own
  // surcharge; anything else is a card session.
  const paymentMethod = url.searchParams.get("method") === "bank" ? "bank_debit" as const : "card" as const;

  if (payLimiter.isLimited(token)) {
    return NextResponse.json(
      { error: "Too many payment attempts. Please try again later." },
      { status: 429 },
    );
  }

  const invoice = await db.invoice.findFirst({
    where: { portalToken: token },
    include: {
      currency: true,
      ...outstandingInclude,
      partialPayments: true,
      client: { select: { email: true, name: true, stripeCustomerId: true, portalPassphraseHash: true } },
    },
  });

  if (!invoice || !PAYABLE_STATUSES.includes(invoice.status as (typeof PAYABLE_STATUSES)[number])) {
    return NextResponse.json(
      { error: "Invoice not found or not payable" },
      { status: 404 },
    );
  }

  // If the client set a portal passphrase, starting a checkout session must
  // require the portal session cookie the page layout checks; no passphrase
  // leaves the link as the sole credential (unchanged behaviour).
  const storedHash = invoice.client?.portalPassphraseHash ?? null;
  if (storedHash) {
    const cookieStore = await cookies();
    const cookieVal = cookieStore.get(`portal_auth_${token}`)?.value;
    if (!cookieVal || !verifyPortalSession(cookieVal, token, getPortalSessionSecret(), storedHash)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  const gatewaySetting = await db.gatewaySetting.findFirst({
    where: {
      organizationId: invoice.organizationId,
      gatewayType: GatewayType.STRIPE,
      isEnabled: true,
    },
  });

  if (!gatewaySetting) {
    return NextResponse.json(
      { error: "Stripe payment gateway is not configured" },
      { status: 400 },
    );
  }

  let config: StripeConfig;
  let stripeClient: ReturnType<typeof getStripeClient>;
  try {
    config = decryptJson<StripeConfig>(gatewaySetting.configJson);
    stripeClient = getStripeClient(config.secretKey);
  } catch (err) {
    return safeErrorResponse("Payment gateway unavailable", 500, {
      route: "pay/[token]/stripe",
      cause: err,
      meta: { orgId: invoice.organizationId },
    });
  }

  // What the client still owes: total less payments, client credit, credit
  // notes and retainer drawdowns already applied. Never the bare total.
  const remaining = invoiceOutstanding(invoice);

  const hdrs = await headers();
  const appUrl = getAppUrl(hdrs);

  if (remaining <= 0) {
    return NextResponse.redirect(new URL(`/pay/${token}`, appUrl), 303);
  }

  // Determine payment amount: installment or full remaining
  let payAmount = remaining;
  let extraMetadata: Record<string, string> | undefined;
  if (partialPaymentId) {
    const pp = invoice.partialPayments.find((p) => p.id === partialPaymentId);
    // A stale or already-paid installment id (old bookmark, double click)
    // must not fall through to charging the full balance: the id would still
    // be stamped into the Checkout Session metadata, and the webhook's
    // installment branch returns early for a paid/missing installment — so
    // the money would be captured with no Payment row recorded. Send the
    // payer back to the pay page to pick a current option instead.
    if (!pp || pp.isPaid) {
      return NextResponse.redirect(new URL(`/pay/${token}`, appUrl), 303);
    }
    payAmount = cappedInstallmentAmount(
      resolvePartialPaymentAmount(pp, invoice.total),
      remaining,
    );
  } else {
    // Same early-pay discount the portal checkout applies — both pay
    // surfaces must charge identically inside the window.
    const offer = resolveEarlyPayOffer({
      percent: invoice.earlyPayDiscountPercent?.toNumber(),
      days: invoice.earlyPayDiscountDays,
      invoiceDate: invoice.date,
      status: invoice.status,
      total: remaining,
      paidSoFar: 0,
      hasInstallments: invoice.partialPayments.some((pp) => !pp.isPaid),
      redeemedAt: invoice.earlyPayDiscountRedeemedAt,
      now: new Date(),
    });
    if (offer) {
      payAmount = offer.discountedBalance;
      extraMetadata = { earlyPayDiscountAmount: offer.discountAmount.toFixed(2) };
    }
  }

  let checkoutUrl: string;
  try {
    const session = await createCheckoutSession({
      stripeClient,
      invoice: {
        id: invoice.id,
        number: invoice.number,
        total: invoice.total,
        currency: invoice.currency,
        portalToken: invoice.portalToken!,
        organizationId: invoice.organizationId,
        clientId: invoice.clientId,
      },
      surcharge:
        paymentMethod === "bank_debit"
          ? gatewaySetting.bankDebitSurcharge.toNumber()
          : gatewaySetting.surcharge.toNumber(),
      appUrl,
      partialPaymentId: partialPaymentId ?? undefined,
      amountOverride: payAmount,
      successUrl: `${appUrl}/pay/${token}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${appUrl}/pay/${token}`,
      clientEmail: invoice.client?.email,
      clientName: invoice.client?.name,
      stripeCustomerId: invoice.client?.stripeCustomerId,
      paymentMethod,
      achDebitEnabled: config.achDebitEnabled,
      sepaDebitEnabled: config.sepaDebitEnabled,
      extraMetadata,
    });
    checkoutUrl = session.url;
  } catch (err) {
    return safeErrorResponse("Could not start payment session", 502, {
      route: "pay/[token]/stripe",
      cause: err,
      meta: { invoiceId: invoice.id },
    });
  }

  return NextResponse.redirect(checkoutUrl, 303);
}

function getAppUrl(hdrs: Headers): string {
  return resolveAppUrlFromHeaders(hdrs);
}
