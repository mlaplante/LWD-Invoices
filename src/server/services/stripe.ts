import Stripe from "stripe";
import type { Prisma } from "@/generated/prisma";
import { BASE_AMOUNT_METADATA_KEY } from "./invoice-outstanding";
type Decimal = Prisma.Decimal;

// No explicit `apiVersion`: stripe-node defaults to the API version its types
// were generated for (DEFAULT_API_VERSION in stripe.core.js), which is exactly
// what a literal would have to equal to type-check. Passing the literal just
// made every Stripe bump fail `tsc` with a `LatestApiVersion` mismatch.
export function getStripeClient(secretKey: string): Stripe {
  return new Stripe(secretKey);
}

export async function createCheckoutSession(opts: {
  stripeClient: Stripe;
  invoice: {
    id: string;
    number: string;
    total: Decimal;
    currency: { code: string };
    portalToken: string;
    organizationId: string;
    clientId: string;
  };
  surcharge: number;
  appUrl: string;
  partialPaymentId?: string;
  amountOverride?: number;
  successUrl?: string;
  cancelUrl?: string;
  clientEmail?: string | null;
  clientName?: string;
  stripeCustomerId?: string | null;
  /**
   * Which payment method family this session offers. Card and bank debit are
   * separate sessions (not one session with both) because each carries its own
   * surcharge — Stripe Checkout can't price methods differently within a
   * session. Defaults to card.
   */
  paymentMethod?: "card" | "bank_debit";
  /** Org-level bank-debit toggles from StripeConfig; currency-gated below. */
  achDebitEnabled?: boolean;
  sepaDebitEnabled?: boolean;
  /**
   * Extra session metadata (e.g. the early-pay discount the webhook must
   * apply when this session settles). Values must be strings per Stripe.
   */
  extraMetadata?: Record<string, string>;
}): Promise<{ url: string; sessionId: string; customerId: string | undefined }> {
  const { stripeClient, invoice, surcharge, appUrl, partialPaymentId, amountOverride, successUrl, cancelUrl } = opts;

  const baseAmount = amountOverride ?? invoice.total.toNumber();
  // Recorded on the Session and Intent so the webhook can tell the surcharge
  // from an overpayment when the invoice changes while checkout is open.
  const baseAmountCents = String(Math.round(baseAmount * 100));
  const chargedAmount = baseAmount * (1 + surcharge / 100);
  // Stripe expects amount in smallest currency unit (cents)
  const amountCents = Math.round(chargedAmount * 100);

  const itemName = partialPaymentId
    ? `Invoice #${invoice.number} — Installment`
    : `Invoice #${invoice.number}`;

  let customer: string | undefined;
  if (opts.stripeCustomerId) {
    customer = opts.stripeCustomerId;
  } else if (opts.clientEmail) {
    const newCustomer = await stripeClient.customers.create({
      email: opts.clientEmail,
      name: opts.clientName,
      metadata: { orgId: invoice.organizationId },
    });
    customer = newCustomer.id;
  }

  // Bank debits cut fees on large invoices but each only works in its home
  // currency: us_bank_account (ACH) requires USD, sepa_debit requires EUR.
  // Both are delayed-notification methods — the webhook defers marking the
  // invoice paid until checkout.session.async_payment_succeeded.
  // API 2026-09-30 (stripe-node v23) removed `payment_method_types` from
  // Session create; `allowed_payment_method_types` filters the account's
  // dynamically eligible methods, so each type must also be enabled in the
  // Stripe Dashboard's payment method settings to be offered.
  const paymentMethodTypes = resolvePaymentMethodTypes({
    paymentMethod: opts.paymentMethod ?? "card",
    currencyCode: invoice.currency.code,
    achDebitEnabled: opts.achDebitEnabled ?? false,
    sepaDebitEnabled: opts.sepaDebitEnabled ?? false,
  });
  if (paymentMethodTypes.length === 0) {
    throw new Error("Bank debit is not available for this invoice's currency or gateway settings");
  }

  const session = await stripeClient.checkout.sessions.create({
    mode: "payment",
    allowed_payment_method_types: paymentMethodTypes,
    ...(customer ? { customer } : {}),
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: invoice.currency.code.toLowerCase(),
          unit_amount: amountCents,
          product_data: {
            name: itemName,
          },
        },
      },
    ],
    payment_intent_data: {
      setup_future_usage: "off_session",
      // Carry attribution onto the PaymentIntent + Charge so dispute/refund
      // webhooks (whose objects lack our metadata) can be traced back to the org.
      // `source` tells the payment_intent.succeeded backstop to keep its hands
      // off: this Intent's payment is recorded by the checkout.session handler,
      // which also books the early-pay discount, deposit credit, saved card and
      // tax promotion that only the Session carries.
      metadata: {
        invoiceId: invoice.id,
        orgId: invoice.organizationId,
        clientId: invoice.clientId,
        source: "checkout",
        ...(partialPaymentId ? { partialPaymentId } : {}),
        [BASE_AMOUNT_METADATA_KEY]: baseAmountCents,
      },
    },
    metadata: {
      invoiceId: invoice.id,
      orgId: invoice.organizationId,
      portalToken: invoice.portalToken,
      clientId: invoice.clientId,
      ...(partialPaymentId ? { partialPaymentId } : {}),
      ...(opts.extraMetadata ?? {}),
      [BASE_AMOUNT_METADATA_KEY]: baseAmountCents,
    },
    success_url: successUrl ?? `${appUrl}/portal/${invoice.portalToken}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: cancelUrl ?? `${appUrl}/portal/${invoice.portalToken}`,
  });

  if (!session.url) throw new Error("Stripe session URL missing");

  return { url: session.url, sessionId: session.id, customerId: customer };
}

/**
 * Map a method family to concrete Stripe allowed_payment_method_types for the
 * invoice's currency. Exported for the pay surfaces, which use it to decide
 * whether to render a bank-debit button at all (empty result = not offered).
 */
export function resolvePaymentMethodTypes(opts: {
  paymentMethod: "card" | "bank_debit";
  currencyCode: string;
  achDebitEnabled: boolean;
  sepaDebitEnabled: boolean;
}): Stripe.Checkout.SessionCreateParams.AllowedPaymentMethodType[] {
  if (opts.paymentMethod === "card") return ["card"];
  const currencyCode = opts.currencyCode.toLowerCase();
  const types: Stripe.Checkout.SessionCreateParams.AllowedPaymentMethodType[] = [];
  if (opts.achDebitEnabled && currencyCode === "usd") types.push("us_bank_account");
  if (opts.sepaDebitEnabled && currencyCode === "eur") types.push("sepa_debit");
  return types;
}

export function constructStripeEvent(
  payload: string,
  sig: string,
  secret: string
): Stripe.Event {
  return Stripe.webhooks.constructEvent(payload, sig, secret);
}
