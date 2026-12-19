import { serve } from "inngest/next";
import { inngest } from "@/inngest/client";
import { processRecurringInvoices } from "@/inngest/functions/recurring-invoices";
import { processOverdueInvoices } from "@/inngest/functions/overdue-invoices";
import { processPaymentReminders } from "@/inngest/functions/payment-reminders";
import { processRecurringExpenses } from "@/inngest/functions/recurring-expenses";
import { processEmailAutomations } from "@/inngest/functions/email-automations";
import { handleAutomationEvent } from "@/inngest/functions/email-automation-events";
import { processLateFees } from "@/inngest/functions/late-fees";
import { processScheduledReports } from "@/inngest/functions/scheduled-reports";
import { processReminderSequences } from "@/inngest/functions/reminder-sequences";
import { recalculateInvoiceTotals } from "@/inngest/functions/recalculate-invoice-totals";
import { processRetentionCheckIns } from "@/inngest/functions/retention-checkins";
import { processProposalNudges } from "@/inngest/functions/proposal-nudges";
import { processWeeklyBriefing } from "@/inngest/functions/weekly-briefing";
import { processCreditHoldEvaluation } from "@/inngest/functions/credit-hold-evaluation";
import { handleAutomationRuleEvent, processAutomationRules } from "@/inngest/functions/automation-rules";
import { processScheduledInvoiceSends } from "@/inngest/functions/scheduled-invoice-sends";
import { processDunningRetries } from "@/inngest/functions/dunning-retries";
import { processProjectBudgetAlerts } from "@/inngest/functions/project-budget-alerts";
import { processForecastSnapshots } from "@/inngest/functions/forecast-snapshots";
import { processEstimatedTaxReminders } from "@/inngest/functions/estimated-tax-reminders";
import { processYearEndExport } from "@/inngest/functions/year-end-export";
import { triageInboundReply } from "@/inngest/functions/client-reply-triage";
import { processInstallmentAutopay } from "@/inngest/functions/installment-autopay";
import { fanOutOutboundWebhooks, deliverOutboundWebhook, pruneOutboundWebhookDeliveries } from "@/inngest/functions/outbound-webhooks";

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [processRecurringInvoices, processOverdueInvoices, processPaymentReminders, processRecurringExpenses, processEmailAutomations, handleAutomationEvent, processLateFees, processScheduledReports, processReminderSequences, recalculateInvoiceTotals, processRetentionCheckIns, processProposalNudges, processWeeklyBriefing, processCreditHoldEvaluation, handleAutomationRuleEvent, processAutomationRules, processScheduledInvoiceSends, processDunningRetries, processProjectBudgetAlerts, processForecastSnapshots, processEstimatedTaxReminders, processYearEndExport, triageInboundReply, processInstallmentAutopay, fanOutOutboundWebhooks, deliverOutboundWebhook, pruneOutboundWebhookDeliveries],
});
