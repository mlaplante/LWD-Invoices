import { NextRequest } from "next/server";
import { webhookJson } from "@/lib/webhook-response";
import { db } from "@/server/db";
import { InvoiceStatus, InvoiceType } from "@/generated/prisma";
import type Stripe from "stripe";
import { logAudit } from "@/server/services/audit";
import { sendPaymentReceiptEmail } from "@/server/services/payment-receipt-email";
import { saveStripeCard } from "@/server/services/save-stripe-card";
import {
  cappedInstallmentAmount,
  invoiceOutstanding,
  readBaseAmountCents,
  splitCapturedAmount,
} from "@/server/services/invoice-outstanding";
import { getStripeClient } from "@/server/services/stripe";
import { validateStripeWebhook } from "@/server/services/stripe-webhook-validator";
import { markProcessed, wasProcessed } from "@/server/services/webhook-dedup";
import {
  earlyPayDiscountLabel,
} from "@/server/services/early-payment-discount";
import {
  applyMultiInvoiceCheckoutEvent,
  multiInvoicePaymentInvoices,
} from "@/server/services/multi-invoice-payment-settlement";
import type { StripeConfig } from "@/server/services/gateway-config";

// Track processed Stripe event IDs to prevent duplicate processing.
// Entries auto-expire after 24 hours. The in-memory map is the fast path for
// same-instance retries; the WebhookDelivery table (webhook-dedup service)
// makes the skip hold across replicas. The DB transaction below remains
// idempotent as the last line of defense.
const processedEvents = new Map<string, number>();
const EVENT_TTL_MS = 24 * 60 * 60_000;

// PaymentIntent metadata marker written at every creation site (see
// createCheckoutSession, charge-saved, attemptOffSessionCharge). Only
// off-session sources are eligible for the payment_intent.succeeded backstop
// below. An absent or unrecognised marker is skipped rather than recorded:
// failing to record leaves a visible, recoverable gap, whereas wrongly
// recording a checkout intent is silent data corruption.
const BACKSTOP_SOURCES = new Set(["charge_saved", "off_session"]);

function cleanExpiredEvents() {
  const now = Date.now();
  for (const [id, ts] of processedEvents) {
    if (now - ts > EVENT_TTL_MS) processedEvents.delete(id);
  }
}

// Record a fully-processed event in memory + the cross-instance ledger, and
// ack to Stripe. Marking happens only after processing so a handler that threw
// gets re-run on Stripe's retry.
async function ackProcessed(eventId: string) {
  processedEvents.set(eventId, Date.now());
  await markProcessed(db, "stripe", eventId);
  return webhookJson({ received: true });
}

export async function POST(req: NextRequest) {
  const validated = await validateStripeWebhook(req);
  if (!validated.ok) return validated.response;
  const { event, orgId, config } = validated;

  // Idempotency: skip already-processed events (this instance, then any instance)
  cleanExpiredEvents();
  if (processedEvents.has(event.id) || (await wasProcessed(db, "stripe", event.id))) {
    return webhookJson({ received: true });
  }

  // A client-portal checkout that paid several invoices at once. Its session
  // carries multiInvoicePaymentId instead of invoiceId; the amounts to book
  // are read from the MultiInvoicePayment rows, not from the event.
  if (event.type.startsWith("checkout.session.")) {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.metadata?.multiInvoicePaymentId) {
      await handleMultiInvoiceCheckout(event.type, session, orgId, config);
      return ackProcessed(event.id);
    }
  }

  // Refunds: reverse the recorded payment, audit, downgrade invoice status
  // if it was fully paid via this charge. Stripe sends one charge.refunded
  // event per refund, including partials.
  if (event.type === "charge.refunded") {
    const charge = event.data.object as Stripe.Charge;
    const paymentIntentId = typeof charge.payment_intent === "string"
      ? charge.payment_intent
      : charge.payment_intent?.id;
    if (!paymentIntentId) {
      return ackProcessed(event.id);
    }
    // One row per invoice the charge paid: usually one, several when a
    // client paid multiple invoices in one portal checkout.
    const payments = await db.payment.findMany({
      where: { transactionId: paymentIntentId, organizationId: orgId },
      include: { invoice: true },
    });
    const refundedTotal = (charge.amount_refunded ?? 0) / 100;
    const fullyRefunded = (charge.amount_refunded ?? 0) >= (charge.amount ?? 0);
    for (const payment of payments) {
      await logAudit({
        action: "STATUS_CHANGED",
        entityType: "Invoice",
        entityId: payment.invoiceId,
        entityLabel: `Invoice #${payment.invoice.number}`,
        diff: {
          event: "stripe_refund",
          amountRefunded: refundedTotal,
          transactionId: paymentIntentId,
          ...(payments.length > 1 ? { sharedCharge: true, invoicesOnCharge: payments.length } : {}),
        },
        organizationId: orgId,
      });
      // If the full charge has been refunded, flip the invoice back to SENT
      // so the org sees it as outstanding again. Partial refunds leave status
      // alone — accounting can issue a credit note instead.
      if (fullyRefunded && payment.invoice.status === InvoiceStatus.PAID) {
        await db.invoice.update({
          where: { id: payment.invoiceId },
          data: { status: InvoiceStatus.SENT },
        });
      }
    }
    // Sync first-class Refund rows (app-issued + dashboard-issued). Non-fatal.
    try {
      const { reconcileChargeRefunds, unattributedSharedRefund } = await import("@/server/services/refunds");
      await reconcileChargeRefunds(db, orgId, charge);
      // A refund made in the Stripe dashboard on a charge that paid several
      // invoices can't be pinned to one invoice automatically.
      const gap = await unattributedSharedRefund(db, orgId, charge);
      if (gap) {
        const { notifyOrgAdmins } = await import("@/server/services/notifications");
        const numbers = payments.map((p) => `#${p.invoice.number}`).join(", ");
        await notifyOrgAdmins(orgId, {
          type: "INVOICE_PAID",
          title: "A refund in Stripe needs recording",
          body: `${gap.amount.toFixed(2)} ${(charge.currency ?? "").toUpperCase()} was refunded in Stripe on one payment that covered invoices ${numbers}. Stripe doesn't say which invoice it was for, so record it on the right invoice.`,
          link: "/invoices",
        });
      }
    } catch (err) {
      console.error("[stripe-webhook] Refund reconcile failed:", err);
    }
    return ackProcessed(event.id);
  }

  // Disputes: never auto-mutate the invoice — disputes can be lost and
  // re-charged. Mirror the dispute into the Dispute table so it shows up in the
  // dispute management surface, and notify admins when it's new or changes state.
  if (
    event.type === "charge.dispute.created" ||
    event.type === "charge.dispute.updated" ||
    event.type === "charge.dispute.closed" ||
    event.type === "charge.dispute.funds_withdrawn" ||
    event.type === "charge.dispute.funds_reinstated"
  ) {
    const dispute = event.data.object as Stripe.Dispute;
    try {
      const { upsertDisputeFromStripe } = await import("@/server/services/disputes");
      const result = await upsertDisputeFromStripe(db, orgId, dispute);

      if (result.invoiceId) {
        await logAudit({
          action: "STATUS_CHANGED",
          entityType: "Invoice",
          entityId: result.invoiceId,
          entityLabel: result.invoiceNumber ? `Invoice #${result.invoiceNumber}` : "Invoice",
          diff: {
            event: event.type,
            reason: dispute.reason,
            amount: (dispute.amount ?? 0) / 100,
            disputeId: dispute.id,
            status: dispute.status,
          },
          organizationId: orgId,
        }).catch(() => {});
      }

      const { notifyOrgAdmins } = await import("@/server/services/notifications");
      const clientLabel = result.clientName ? `${result.clientName}'s ` : "";
      await notifyOrgAdmins(orgId, {
        type: result.isNew ? "DISPUTE_CREATED" : "DISPUTE_UPDATED",
        title: result.isNew
          ? `New dispute on ${clientLabel}payment`
          : `Dispute ${dispute.status.replace(/_/g, " ")}`,
        body: result.isNew
          ? `A ${((dispute.amount ?? 0) / 100).toFixed(2)} ${(dispute.currency ?? "usd").toUpperCase()} dispute was opened${result.invoiceNumber ? ` on invoice #${result.invoiceNumber}` : ""}. Respond before the evidence deadline.`
          : `Dispute${result.invoiceNumber ? ` on invoice #${result.invoiceNumber}` : ""} is now "${dispute.status.replace(/_/g, " ")}".`,
        link: `/disputes`,
      }).catch(() => {});
    } catch (err) {
      console.error("[stripe-webhook] Dispute upsert failed:", err);
    }
    return ackProcessed(event.id);
  }

  // Payment failed / canceled: log so the org sees why a checkout didn't
  // result in a payment. No invoice status change — a draft/sent invoice
  // stays unpaid until a successful charge lands.
  if (event.type === "payment_intent.payment_failed" || event.type === "payment_intent.canceled") {
    const intent = event.data.object as Stripe.PaymentIntent;
    const invoiceId = intent.metadata?.invoiceId;
    const multiInvoicePaymentId = intent.metadata?.multiInvoicePaymentId;
    if (multiInvoicePaymentId && !invoiceId) {
      const covered = await multiInvoicePaymentInvoices(db, orgId, multiInvoicePaymentId);
      for (const inv of covered) {
        await logAudit({
          action: "STATUS_CHANGED",
          entityType: "Invoice",
          entityId: inv.id,
          entityLabel: `Invoice #${inv.number}`,
          diff: {
            event: event.type,
            multiInvoicePaymentId,
            failureMessage: intent.last_payment_error?.message ?? null,
            failureCode: intent.last_payment_error?.code ?? null,
          },
          organizationId: orgId,
        });
      }
    }
    if (invoiceId) {
      const invoice = await db.invoice.findFirst({
        where: { id: invoiceId, organizationId: orgId },
        select: { number: true },
      });
      if (invoice) {
        await logAudit({
          action: "STATUS_CHANGED",
          entityType: "Invoice",
          entityId: invoiceId,
          entityLabel: `Invoice #${invoice.number}`,
          diff: {
            event: event.type,
            failureMessage: intent.last_payment_error?.message ?? null,
            failureCode: intent.last_payment_error?.code ?? null,
          },
          organizationId: orgId,
        });
      }
    }
    return ackProcessed(event.id);
  }

  // Off-session charges (saved card on the portal, installment autopay, dunning
  // retries) record the payment inline, immediately after Stripe confirms the
  // charge. If that inline write fails — a DB blip, a timed-out Lambda — Stripe
  // has the money and nothing in the app will ever record it. This is the
  // backstop for that gap.
  //
  // It deliberately ignores checkout-originated intents. The
  // checkout.session.completed handler does strictly more than a PaymentIntent
  // event can reconstruct (early-pay discount redemption, deposit credit
  // balance, card save, Stripe Tax promotion) because the discount amount and
  // portal token live on the Session, not the Intent. Stripe does not guarantee
  // event ordering, so if this branch won the race it would mark the invoice
  // PAID and make the session handler short-circuit at its already-PAID check,
  // silently dropping all of that.
  if (event.type === "payment_intent.succeeded") {
    const intent = event.data.object as Stripe.PaymentIntent;
    const invoiceId = intent.metadata?.invoiceId;
    const source = intent.metadata?.source;

    if (!invoiceId || !BACKSTOP_SOURCES.has(source ?? "")) {
      return ackProcessed(event.id);
    }

    // The inline path writes transactionId = the PaymentIntent id, so this is
    // the authoritative "already handled" check regardless of arrival order.
    const alreadyRecorded = await db.payment.findFirst({
      where: { transactionId: intent.id, organizationId: orgId },
      select: { id: true },
    });
    if (alreadyRecorded) {
      return ackProcessed(event.id);
    }

    const invoice = await db.invoice.findUnique({
      where: { id: invoiceId, organizationId: orgId },
      include: {
        partialPayments: true,
        payments: true,
        creditNotesReceived: { select: { amount: true } },
      },
    });
    if (!invoice) {
      return webhookJson({ error: "Invoice not found" }, { status: 404 });
    }

    const chargedAmount = (intent.amount_received ?? intent.amount ?? 0) / 100;
    const invoiceTotal = invoice.total.toNumber();
    // Owed before this charge: total less payments, client credit, credit
    // notes and retainer drawdowns (the same figure the charge was priced on).
    const outstandingBefore = invoiceOutstanding(invoice);
    const partialPaymentId = intent.metadata?.partialPaymentId;

    // The base the charge was priced on (before surcharge), when the charge
    // path recorded it. Lets the split below tell surcharge from overpayment.
    const pricedBaseCents = readBaseAmountCents(intent.metadata);

    let owedCents: number;
    if (partialPaymentId) {
      const installment = invoice.partialPayments.find(
        (pp) => pp.id === partialPaymentId,
      );
      if (!installment || installment.isPaid) {
        return ackProcessed(event.id);
      }
      const scheduledAmount = installment.isPercentage
        ? (installment.amount.toNumber() / 100) * invoiceTotal
        : installment.amount.toNumber();
      // The charge paths cap an installment at what is still owed.
      owedCents = Math.round(
        (outstandingBefore > 0 || pricedBaseCents != null
          ? cappedInstallmentAmount(scheduledAmount, outstandingBefore)
          : scheduledAmount) * 100,
      );
    } else {
      // Never credit more than Stripe actually captured. A charge smaller than
      // the outstanding balance means something the Intent doesn't carry shrank
      // it (an early-pay discount, booked by the inline path that failed), so
      // the invoice lands PARTIALLY_PAID and the notification below asks a human
      // to reconcile rather than this guessing at the discount.
      owedCents = Math.round(outstandingBefore * 100);
    }
    const split = splitCapturedAmount({
      capturedCents: intent.amount_received ?? intent.amount ?? 0,
      owedCents,
      pricedBaseCents,
    });
    const paymentAmount = split.paymentCents / 100;
    const surchargeAmount = split.surchargeCents / 100;
    const overpaymentAmount = split.overpaymentCents / 100;
    const settlesInvoice = outstandingBefore - paymentAmount <= 0.005;

    try {
      await db.$transaction(async (tx) => {
        await tx.payment.create({
          data: {
            amount: paymentAmount,
            surchargeAmount,
            method: "stripe",
            transactionId: intent.id,
            invoiceId,
            organizationId: orgId,
            ...(overpaymentAmount > 0 ? { notes: overpaymentNote(overpaymentAmount) } : {}),
          },
        });

        if (partialPaymentId) {
          await tx.partialPayment.update({
            where: { id: partialPaymentId },
            data: {
              isPaid: true,
              paidAt: new Date(),
              paymentMethod: "stripe",
              transactionId: intent.id,
            },
          });
          const allPartials = await tx.partialPayment.findMany({ where: { invoiceId } });
          await tx.invoice.update({
            where: { id: invoiceId, organizationId: orgId },
            data: {
              status: allPartials.every((pp) => pp.isPaid) || settlesInvoice
                ? InvoiceStatus.PAID
                : InvoiceStatus.PARTIALLY_PAID,
            },
          });
        } else {
          await tx.invoice.update({
            where: { id: invoiceId, organizationId: orgId },
            data: {
              status: settlesInvoice
                ? InvoiceStatus.PAID
                : InvoiceStatus.PARTIALLY_PAID,
            },
          });
        }
      });
    } catch (err) {
      // Lost the race with the inline path between the existence check above and
      // the insert: the (organizationId, transactionId, invoiceId) unique index rejected the
      // duplicate, which means the payment IS recorded. Ack so Stripe stops
      // retrying an event that has nothing left to do.
      if ((err as { code?: string })?.code === "P2002") {
        return ackProcessed(event.id);
      }
      throw err;
    }

    await logAudit({
      action: "PAYMENT_RECEIVED",
      entityType: "Invoice",
      entityId: invoiceId,
      entityLabel: `Invoice #${invoice.number}`,
      diff: {
        method: "stripe",
        amount: paymentAmount,
        surchargeAmount,
        transactionId: intent.id,
        recoveredBy: "payment_intent_backstop",
        source,
        ...(partialPaymentId ? { partialPaymentId } : {}),
      },
      organizationId: orgId,
    }).catch(() => {});

    // Always tell a human: reaching this branch means an inline write failed,
    // which is worth investigating even though the money is now recorded.
    try {
      const { notifyOrgAdmins } = await import("@/server/services/notifications");
      await notifyOrgAdmins(orgId, {
        type: "INVOICE_PAID",
        title: `Recovered an unrecorded payment on Invoice #${invoice.number}`,
        body: `A ${chargedAmount.toFixed(2)} charge succeeded in Stripe but was never recorded by the app. It has been recorded now — please confirm the invoice balance is correct.${overpaymentAmount > 0 ? ` ${overpaymentAmount.toFixed(2)} of it is more than the invoice owed; refund it or apply it as credit.` : ""}`,
        link: `/invoices/${invoiceId}`,
      });
    } catch (err) {
      console.error("[stripe-webhook] Backstop notify failed:", err);
    }

    try {
      await sendPaymentReceiptEmail({
        invoiceId,
        amountPaid: chargedAmount,
        organizationId: orgId,
        partialPaymentId: partialPaymentId ?? undefined,
      });
    } catch (err) {
      console.error("[stripe-webhook] Backstop receipt email failed:", err);
    }

    return ackProcessed(event.id);
  }

  // A bank-debit checkout (ACH / SEPA) completes before funds settle. Stripe
  // then sends async_payment_succeeded (record the payment) or
  // async_payment_failed (surface to admins) days later.
  if (event.type === "checkout.session.async_payment_failed") {
    const session = event.data.object as Stripe.Checkout.Session;
    const invoiceId = session.metadata?.invoiceId;
    if (invoiceId) {
      const invoice = await db.invoice.findFirst({
        where: { id: invoiceId, organizationId: orgId },
        select: { number: true, client: { select: { name: true } } },
      });
      if (invoice) {
        await db.invoice.update({
          where: { id: invoiceId, organizationId: orgId },
          data: { bankPaymentProcessingAt: null },
        });
        await logAudit({
          action: "STATUS_CHANGED",
          entityType: "Invoice",
          entityId: invoiceId,
          entityLabel: `Invoice #${invoice.number}`,
          diff: { event: event.type, sessionId: session.id },
          organizationId: orgId,
        });
        try {
          const { notifyOrgAdmins } = await import("@/server/services/notifications");
          await notifyOrgAdmins(orgId, {
            type: "INVOICE_OVERDUE",
            title: `Bank debit failed for Invoice #${invoice.number}`,
            body: `${invoice.client?.name ?? "The client"}'s bank payment did not clear. The invoice remains unpaid.`,
            link: `/invoices/${invoiceId}`,
          });
        } catch (err) {
          console.error("[stripe-webhook] async payment failure notify failed:", err);
        }
      }
    }
    return ackProcessed(event.id);
  }

  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    const session = event.data.object as Stripe.Checkout.Session;
    const invoiceId = session.metadata?.invoiceId;

    if (!invoiceId) {
      return webhookJson({ error: "Missing invoiceId" }, { status: 400 });
    }

    const invoice = await db.invoice.findUnique({
      where: { id: invoiceId, organizationId: orgId },
      include: {
        partialPayments: true,
        payments: true,
        creditNotesReceived: { select: { amount: true } },
      },
    });

    if (!invoice) {
      return webhookJson({ error: "Invoice not found" }, { status: 404 });
    }

    // Delayed-notification method still processing: don't record a payment
    // yet — async_payment_succeeded will land later and run the paid path.
    if (event.type === "checkout.session.completed" && session.payment_status === "unpaid") {
      await db.invoice.update({
        where: { id: invoiceId, organizationId: orgId },
        data: { bankPaymentProcessingAt: new Date() },
      });
      await logAudit({
        action: "STATUS_CHANGED",
        entityType: "Invoice",
        entityId: invoiceId,
        entityLabel: `Invoice #${invoice.number}`,
        diff: { event: "bank_debit_processing", sessionId: session.id },
        organizationId: orgId,
      });
      return ackProcessed(event.id);
    }

    const partialPaymentId = session.metadata?.partialPaymentId;

    // Idempotency: skip if fully paid AND no specific installment targeted
    if (invoice.status === InvoiceStatus.PAID && !partialPaymentId) {
      const capturedId = (session.payment_intent as string | undefined) ?? session.id;
      const recorded = await db.payment.findFirst({
        where: { transactionId: capturedId, invoiceId, organizationId: orgId },
        select: { id: true },
      });
      if (recorded || session.payment_status !== "paid") {
        return webhookJson({ received: true });
      }
      // Paid by another route (e.g. a multi-invoice portal checkout) while
      // this session was open: Stripe has the money and nothing records it.
      // Book it on the invoice so it can be refunded from the app; the
      // (organizationId, transactionId) key makes a retry a no-op.
      try {
        await db.payment.create({
          data: {
            amount: (session.amount_total ?? 0) / 100,
            method: "stripe",
            transactionId: capturedId,
            invoiceId,
            organizationId: orgId,
            notes: "Overpayment: the invoice was already paid when this checkout completed",
          },
        });
      } catch (err) {
        if ((err as { code?: string })?.code !== "P2002") throw err;
        return ackProcessed(event.id);
      }
      try {
        const { notifyOrgAdmins } = await import("@/server/services/notifications");
        await notifyOrgAdmins(orgId, {
          type: "INVOICE_PAID",
          title: `Invoice #${invoice.number} was paid twice`,
          body: `A ${((session.amount_total ?? 0) / 100).toFixed(2)} card or bank payment landed after the invoice was already paid. It's recorded on the invoice as an overpayment; refund it or apply it as credit.`,
          link: `/invoices/${invoiceId}`,
        });
      } catch (err) {
        console.error("[stripe-webhook] overpayment notify failed:", err);
      }
      return ackProcessed(event.id);
    }

    const amountTotal = session.amount_total ?? 0;
    const chargedAmount = amountTotal / 100; // convert from cents
    const invoiceTotal = invoice.total.toNumber();
    const transactionId =
      (session.payment_intent as string | undefined) ?? session.id;
    // The base the session was priced on (before surcharge), when recorded.
    const pricedBaseCents = readBaseAmountCents(session.metadata);
    // Set inside the transaction when the client paid more than was owed.
    let overpaymentAmount = 0;

    await db.$transaction(async (tx) => {
      if (partialPaymentId) {
        // --- Installment payment ---
        const installment = invoice.partialPayments.find(
          (pp) => pp.id === partialPaymentId
        );
        if (!installment || installment.isPaid) {
          return; // idempotency or not found
        }

        // The checkout capped the installment at what was still owed (credit,
        // credit notes and retainer drawdowns count), so book against the
        // same cap. A legacy session (no recorded base) with nothing owed any
        // more falls back to the schedule so the captured money is still
        // recorded as payment rather than called surcharge.
        const outstandingBefore = invoiceOutstanding(invoice);
        const rawScheduled = installment.isPercentage
          ? (installment.amount.toNumber() / 100) * invoiceTotal
          : installment.amount.toNumber();
        const scheduledAmount = outstandingBefore > 0 || pricedBaseCents != null
          ? cappedInstallmentAmount(rawScheduled, outstandingBefore)
          : rawScheduled;
        // Never book more than Stripe captured. The installment is re-read
        // from the current row, so an edit made while the Checkout Session
        // was open (up to 24h) could otherwise record a larger payment than
        // the money actually collected.
        const split = splitCapturedAmount({
          capturedCents: amountTotal,
          owedCents: Math.round(scheduledAmount * 100),
          pricedBaseCents,
        });
        const installmentAmount = split.paymentCents / 100;
        const surchargeAmount = split.surchargeCents / 100;
        overpaymentAmount = split.overpaymentCents / 100;
        if (split.shortCents > 0) {
          console.error(
            `[stripe-webhook] installment ${partialPaymentId} on invoice ${invoiceId}: captured ${chargedAmount} is less than scheduled ${scheduledAmount}; booked the captured amount — needs reconciliation`,
          );
        }

        await tx.payment.create({
          data: {
            amount: installmentAmount,
            surchargeAmount,
            method: "stripe",
            transactionId,
            invoiceId,
            organizationId: orgId,
            ...(overpaymentAmount > 0 ? { notes: overpaymentNote(overpaymentAmount) } : {}),
          },
        });

        await tx.partialPayment.update({
          where: { id: partialPaymentId },
          data: {
            isPaid: true,
            paidAt: new Date(),
            paymentMethod: "stripe",
            transactionId,
          },
        });

        // Check if ALL partial payments are now paid
        const allPartials = await tx.partialPayment.findMany({
          where: { invoiceId },
        });
        // Also PAID once the balance is cleared, even if later installments
        // are still on the schedule (credit applied after it was set can
        // cover them).
        const allPaid =
          allPartials.every((pp) => pp.isPaid) ||
          outstandingBefore - installmentAmount <= 0.005;

        await tx.invoice.update({
          where: { id: invoiceId, organizationId: orgId },
          data: {
            status: allPaid
              ? InvoiceStatus.PAID
              : InvoiceStatus.PARTIALLY_PAID,
            bankPaymentProcessingAt: null,
          },
        });
      } else {
        // --- Full payment / pay full balance ---
        // What the client owed before this payment: total less payments,
        // client credit, credit notes and retainer drawdowns. Using payments
        // alone made a correct (smaller) charge look like an underpayment and
        // overstated the discounted payment row.
        const outstandingBefore = invoiceOutstanding(invoice);

        // Early-pay discount redemption: the checkout charged the discounted
        // balance (metadata written by createStripeCheckout). Book the
        // discount post-tax — append a FIXED_DISCOUNT line and shrink the
        // cached totals — so payments reconcile against the new total.
        const metaDiscount = parseFloat(session.metadata?.earlyPayDiscountAmount ?? "");
        const earlyPayDiscount =
          Number.isFinite(metaDiscount) &&
          metaDiscount > 0 &&
          !invoice.earlyPayDiscountRedeemedAt &&
          invoice.earlyPayDiscountPercent
            ? Math.min(metaDiscount, outstandingBefore)
            : 0;

        if (earlyPayDiscount > 0) {
          const percent = invoice.earlyPayDiscountPercent?.toNumber() ?? 0;
          const days = invoice.earlyPayDiscountDays ?? 0;
          await tx.invoiceLine.create({
            data: {
              invoiceId,
              lineType: "FIXED_DISCOUNT",
              name: earlyPayDiscountLabel(percent, days),
              qty: 1,
              rate: earlyPayDiscount,
              sort: 9999,
              subtotal: -earlyPayDiscount,
              taxTotal: 0,
              total: -earlyPayDiscount,
            },
          });
        }

        // Never book more than Stripe captured, and tell surcharge from
        // overpayment by the base the session was priced on. If the balance
        // was raised while the session was open, the charge covers only part
        // of it and the invoice stays PARTIALLY_PAID.
        const split = splitCapturedAmount({
          capturedCents: amountTotal,
          owedCents: Math.round((outstandingBefore - earlyPayDiscount) * 100),
          pricedBaseCents,
        });
        const paymentAmount = split.paymentCents / 100;
        const surchargeAmount = split.surchargeCents / 100;
        overpaymentAmount = split.overpaymentCents / 100;
        const underpaid = split.shortCents > 0;
        if (underpaid) {
          console.error(
            `[stripe-webhook] invoice ${invoiceId}: captured ${chargedAmount} is less than balance ${outstandingBefore - earlyPayDiscount}; booked as a partial payment`,
          );
        }

        await tx.payment.create({
          data: {
            amount: paymentAmount,
            surchargeAmount,
            method: "stripe",
            transactionId,
            invoiceId,
            organizationId: orgId,
            ...(overpaymentAmount > 0 ? { notes: overpaymentNote(overpaymentAmount) } : {}),
          },
        });

        // Mark all unpaid partial payments as paid — unless the charge fell
        // short of the balance, in which case the invoice stays open.
        if (!underpaid) {
          await tx.partialPayment.updateMany({
            where: { invoiceId, isPaid: false },
            data: {
              isPaid: true,
              paidAt: new Date(),
              paymentMethod: "stripe",
              transactionId,
            },
          });
        }

        await tx.invoice.update({
          where: { id: invoiceId, organizationId: orgId },
          data: {
            status: underpaid
              ? InvoiceStatus.PARTIALLY_PAID
              : InvoiceStatus.PAID,
            bankPaymentProcessingAt: null,
            ...(earlyPayDiscount > 0
              ? {
                  discountTotal: { increment: earlyPayDiscount },
                  total: { decrement: earlyPayDiscount },
                  earlyPayDiscountRedeemedAt: new Date(),
                  earlyPayDiscountAmount: earlyPayDiscount,
                }
              : {}),
          },
        });
      }
    });

    // The invoice changed while the client was paying (or the session was
    // priced before credit was applied): the extra is on the payment row with
    // a note; make sure a person decides whether to refund it or keep it as
    // credit.
    if (overpaymentAmount > 0) {
      try {
        const { notifyOrgAdmins } = await import("@/server/services/notifications");
        await notifyOrgAdmins(orgId, {
          type: "INVOICE_PAID",
          title: `Invoice #${invoice.number} was overpaid`,
          body: `A client payment came to ${overpaymentAmount.toFixed(2)} more than the invoice still owed (its balance changed while they were paying). It's recorded on the invoice; refund it or apply it as credit.`,
          link: `/invoices/${invoiceId}`,
        });
      } catch (err) {
        console.error("[stripe-webhook] overpayment notify failed:", err);
      }
    }

    // Credit client balance for deposit invoices (full payment only)
    if (!partialPaymentId && invoice.type === InvoiceType.DEPOSIT) {
      await db.client.update({
        where: { id: invoice.clientId },
        data: { creditBalance: { increment: invoice.total } },
      });
    }

    // Save Stripe Customer ID on the client for future auto-charges.
    // The invoice's current client is authoritative: a checkout started before
    // two clients were merged carries the deleted duplicate's id in metadata.
    const clientId = invoice.clientId || session.metadata?.clientId;
    const customerId = session.customer as string | null;
    if (clientId && customerId) {
      await db.client.update({
        where: { id: clientId, organizationId: orgId },
        data: { stripeCustomerId: customerId },
      });
    }

    // Save card details to SavedPaymentMethod for display on the pay page
    try {
      const paymentIntentId = typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id;
      if (paymentIntentId && clientId) {
        const stripeClient = getStripeClient(config.secretKey);
        await saveStripeCard({
          stripeClient,
          paymentIntentId,
          clientId,
          organizationId: orgId,
        });
      }
    } catch (err) {
      console.error("Failed to save card details:", err);
      // Non-critical — don't fail the webhook
    }

    await logAudit({
      action: "PAYMENT_RECEIVED",
      entityType: "Invoice",
      entityId: invoiceId,
      entityLabel: `Invoice #${invoice.number}`,
      diff: {
        method: "stripe",
        amount: chargedAmount,
        transactionId,
        ...(partialPaymentId ? { partialPaymentId } : {}),
      },
      organizationId: orgId,
    });

    // Send payment receipt email
    try {
      await sendPaymentReceiptEmail({
        invoiceId,
        amountPaid: chargedAmount,
        organizationId: orgId,
        partialPaymentId: partialPaymentId ?? undefined,
      });
    } catch (err) {
      console.error("[stripe-webhook] Failed to send payment receipt email:", err);
    }

    // Promote Stripe Tax calculation → transaction so the tax shows in
    // Stripe's filing reports. Idempotent and non-fatal: a failed promotion
    // doesn't unwind the payment we just recorded.
    try {
      const { promoteStripeTaxCalculation } = await import(
        "@/server/services/stripe-tax-transaction"
      );
      const stripeClient = getStripeClient(config.secretKey);
      const result = await promoteStripeTaxCalculation({
        db,
        stripe: stripeClient,
        invoiceId,
        reference: invoice.number,
      });
      if (!result.transactionId && result.reason) {
        console.error("[stripe-webhook] Tax promotion skipped:", result.reason);
      }
    } catch (err) {
      console.error("[stripe-webhook] Tax promotion threw:", err);
    }

    // Fire automation event for payment received
    try {
      const { inngest: inngestClient } = await import("@/inngest/client");
      await inngestClient.send({
        name: "invoice/payment.received",
        data: { invoiceId, trigger: "PAYMENT_RECEIVED" },
      });
    } catch {
      // Non-fatal
    }
  }

  // Mark event as processed
  return ackProcessed(event.id);
}

/**
 * Multi-invoice portal checkout events. The settlement service books the
 * payments in one transaction; everything here is follow-up that must not
 * unwind it (each step is non-fatal), mirroring the single-invoice path.
 */
async function handleMultiInvoiceCheckout(
  eventType: string,
  session: Stripe.Checkout.Session,
  orgId: string,
  config: StripeConfig,
): Promise<void> {
  const outcome = await applyMultiInvoiceCheckoutEvent(db, { orgId, eventType, session });
  const multiInvoicePaymentId = session.metadata?.multiInvoicePaymentId;

  const notify = async (input: { title: string; body: string; link: string; type: "INVOICE_PAID" | "INVOICE_OVERDUE" }) => {
    try {
      const { notifyOrgAdmins } = await import("@/server/services/notifications");
      await notifyOrgAdmins(orgId, input);
    } catch (err) {
      console.error("[stripe-webhook] multi-invoice notify failed:", err);
    }
  };

  if (outcome.kind === "mismatch") {
    // Signed by this org's Stripe account but not what we priced. Book
    // nothing and make sure a person looks at it.
    console.error(
      `[stripe-webhook] multi-invoice payment ${multiInvoicePaymentId} session ${session.id}: ${outcome.reason}`,
    );
    if (eventType === "checkout.session.completed" || eventType === "checkout.session.async_payment_succeeded") {
      await notify({
        type: "INVOICE_PAID",
        title: "A client-portal payment needs checking",
        body: `Stripe reported a ${((session.amount_total ?? 0) / 100).toFixed(2)} ${(session.currency ?? "").toUpperCase()} payment for several invoices that didn't match what the portal priced, so it wasn't recorded. Check it in Stripe and record it by hand.`,
        link: "/invoices",
      });
    }
    return;
  }

  if (outcome.kind === "processing" || outcome.kind === "failed") {
    const invoices = await db.invoice.findMany({
      where: { id: { in: outcome.invoiceIds }, organizationId: orgId },
      select: { id: true, number: true },
    });
    for (const inv of invoices) {
      await logAudit({
        action: "STATUS_CHANGED",
        entityType: "Invoice",
        entityId: inv.id,
        entityLabel: `Invoice #${inv.number}`,
        diff: {
          event: outcome.kind === "processing" ? "bank_debit_processing" : eventType,
          sessionId: session.id,
          multiInvoicePaymentId,
        },
        organizationId: orgId,
      }).catch(() => {});
    }
    if (outcome.kind === "failed") {
      await notify({
        type: "INVOICE_OVERDUE",
        title: `Bank debit failed for ${invoices.length} invoices`,
        body: `A client's bank payment for invoices ${invoices.map((i) => `#${i.number}`).join(", ")} did not clear. The invoices remain unpaid.`,
        link: "/invoices",
      });
    }
    return;
  }

  if (outcome.kind !== "settled") return;

  // Save the Stripe customer and card for future auto-charges, against the
  // client the checkout was created for.
  const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id;
  if (customerId) {
    await db.client
      .update({ where: { id: outcome.clientId, organizationId: orgId }, data: { stripeCustomerId: customerId } })
      .catch((err) => console.error("[stripe-webhook] Failed to save customer:", err));
  }
  const stripeClient = getStripeClient(config.secretKey);
  if (outcome.paymentIntentId.startsWith("pi_")) {
    try {
      await saveStripeCard({
        stripeClient,
        paymentIntentId: outcome.paymentIntentId,
        clientId: outcome.clientId,
        organizationId: orgId,
      });
    } catch (err) {
      console.error("Failed to save card details:", err);
    }
  }

  for (const inv of outcome.invoices) {
    await logAudit({
      action: "PAYMENT_RECEIVED",
      entityType: "Invoice",
      entityId: inv.invoiceId,
      entityLabel: `Invoice #${inv.number}`,
      diff: {
        method: "stripe",
        amount: inv.paymentCents / 100,
        transactionId: outcome.paymentIntentId,
        multiInvoicePaymentId,
        invoicesOnCharge: outcome.invoices.length,
      },
      organizationId: orgId,
    }).catch(() => {});

    if (inv.paymentCents > 0) {
      try {
        await sendPaymentReceiptEmail({
          invoiceId: inv.invoiceId,
          amountPaid: inv.paymentCents / 100,
          organizationId: orgId,
        });
      } catch (err) {
        console.error("[stripe-webhook] Failed to send payment receipt email:", err);
      }
    }

    if (inv.paidInFull) {
      try {
        const { promoteStripeTaxCalculation } = await import("@/server/services/stripe-tax-transaction");
        const result = await promoteStripeTaxCalculation({
          db,
          stripe: stripeClient,
          invoiceId: inv.invoiceId,
          reference: inv.number,
        });
        if (!result.transactionId && result.reason) {
          console.error("[stripe-webhook] Tax promotion skipped:", result.reason);
        }
      } catch (err) {
        console.error("[stripe-webhook] Tax promotion threw:", err);
      }
    }

    try {
      const { inngest: inngestClient } = await import("@/inngest/client");
      await inngestClient.send({
        name: "invoice/payment.received",
        data: { invoiceId: inv.invoiceId, trigger: "PAYMENT_RECEIVED" },
      });
    } catch {
      // Non-fatal
    }
  }

  if (outcome.excessCents > 0) {
    await notify({
      type: "INVOICE_PAID",
      title: "A client-portal payment was more than was owed",
      body: `A client paid ${(outcome.chargedCents / 100).toFixed(2)} for ${outcome.invoices.length} invoices, but ${(outcome.excessCents / 100).toFixed(2)} of it no longer applied to them (an invoice was paid or changed while the client was checking out). That amount was added to the client's credit balance. If you refund it in Stripe instead, lower the client's credit balance by the same amount.`,
      link: `/clients/${outcome.clientId}`,
    });
  }
}

/** Note on a payment row whose amount includes more than the invoice owed. */
function overpaymentNote(amount: number): string {
  return `Includes an overpayment of ${amount.toFixed(2)}: the invoice balance changed while this payment was in progress`;
}
