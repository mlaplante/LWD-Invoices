import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, requireRole, protectedProcedure } from "../trpc";
import { validateDeposit, validateDrawdown } from "../services/retainers";
import { invoiceOutstanding } from "../services/invoice-outstanding";
import { Prisma } from "@/generated/prisma";
import { computeMoneyBurndown } from "@/server/services/retainer-burndown";
import { assertInOrg } from "../lib/get-for-org";

export const retainersRouter = router({
  /**
   * Get the retainer for a client. Creates one if it doesn't exist yet.
   * Returns the retainer with its transaction history.
   */
  getForClient: requireRole("OWNER", "ADMIN", "ACCOUNTANT", "VIEWER")
    .input(z.object({ clientId: z.string() }))
    .query(async ({ ctx, input }) => {
      // Same guard as deposit: Retainer.clientId is globally unique, so an
      // upsert keyed on a foreign clientId would create a row that "claims"
      // another org's client and blocks that org from ever creating its own.
      await assertInOrg(ctx.db.client, input.clientId, ctx.orgId, { entityName: "Client" });
      // Upsert the retainer (create if not exists)
      const retainer = await ctx.db.retainer.upsert({
        where: {
          clientId_organizationId: {
            clientId: input.clientId,
            organizationId: ctx.orgId,
          },
        },
        create: {
          clientId: input.clientId,
          organizationId: ctx.orgId,
        },
        update: {},
        include: {
          transactions: {
            orderBy: { createdAt: "desc" },
            include: {
              invoice: { select: { id: true, number: true } },
            },
          },
        },
      });

      return retainer;
    }),

  /**
   * Record a deposit into a client's retainer.
   */
  deposit: requireRole("OWNER", "ADMIN", "ACCOUNTANT")
    .input(
      z.object({
        clientId: z.string(),
        amount: z.number().positive(),
        method: z.string().optional(),
        description: z.string().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const error = validateDeposit({
        amount: input.amount,
        method: input.method,
      });
      if (error) throw new TRPCError({ code: "BAD_REQUEST", message: error });

      // Retainer.clientId is globally unique (not scoped to organizationId),
      // so the upsert below would otherwise let a caller "claim" another
      // org's client's retainer by id. Verify the client belongs to this
      // org before touching the retainer.
      await assertInOrg(ctx.db.client, input.clientId, ctx.orgId, { entityName: "Client" });

      return ctx.db.$transaction(async (tx) => {
        // Upsert retainer
        const retainer = await tx.retainer.upsert({
          where: {
            clientId_organizationId: {
              clientId: input.clientId,
              organizationId: ctx.orgId,
            },
          },
          create: {
            clientId: input.clientId,
            organizationId: ctx.orgId,
          },
          update: {},
        });

        // Create transaction
        await tx.retainerTransaction.create({
          data: {
            type: "deposit",
            amount: input.amount,
            method: input.method,
            description: input.description,
            retainerId: retainer.id,
          },
        });

        // Increment balance
        return tx.retainer.update({
          where: { id: retainer.id },
          data: {
            balance: { increment: input.amount },
          },
          include: {
            transactions: {
              orderBy: { createdAt: "desc" },
              include: {
                invoice: { select: { id: true, number: true } },
              },
            },
          },
        });
      });
    }),

  /**
   * Apply retainer funds to an invoice (drawdown).
   * Auto-marks the invoice PAID if fully covered.
   */
  applyToInvoice: requireRole("OWNER", "ADMIN", "ACCOUNTANT")
    .input(
      z.object({
        clientId: z.string(),
        invoiceId: z.string(),
        amount: z.number().positive(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return ctx.db.$transaction(
        async (tx) => {
          // Fetch retainer
          const retainer = await tx.retainer.findUnique({
            where: {
              clientId_organizationId: {
                clientId: input.clientId,
                organizationId: ctx.orgId,
              },
            },
          });
          if (!retainer) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "No retainer found for this client",
            });
          }

          // Fetch invoice
          const invoice = await tx.invoice.findFirst({
            where: { id: input.invoiceId, organizationId: ctx.orgId },
            include: {
              payments: { select: { amount: true, method: true } },
              creditNotesReceived: { select: { amount: true } },
            },
          });
          if (!invoice) {
            throw new TRPCError({ code: "NOT_FOUND", message: "Invoice not found" });
          }

          // Everything already covering the invoice counts (payments, client
          // credit, credit notes, earlier drawdowns), so a drawdown can't take
          // more than is still owed and PAID reflects the real balance.
          const outstanding = invoiceOutstanding(invoice);

          const drawdownError = validateDrawdown({
            retainerBalance: Number(retainer.balance),
            invoiceTotal: outstanding,
            invoicePaid: 0,
            retainerAlreadyApplied: 0,
            requestedAmount: input.amount,
          });
          if (drawdownError) {
            throw new TRPCError({ code: "BAD_REQUEST", message: drawdownError });
          }

          // Create drawdown transaction
          await tx.retainerTransaction.create({
            data: {
              type: "drawdown",
              amount: input.amount,
              description: `Applied to invoice #${invoice.number}`,
              retainerId: retainer.id,
              invoiceId: invoice.id,
            },
          });

          // Decrement retainer balance
          await tx.retainer.update({
            where: { id: retainer.id },
            data: { balance: { decrement: input.amount } },
          });

          // Update invoice retainerApplied
          const isFullyPaid = outstanding - input.amount <= 0.005;

          await tx.invoice.update({
            where: { id: invoice.id },
            data: {
              retainerApplied: { increment: input.amount },
              ...(isFullyPaid ? { status: "PAID" } : {}),
            },
          });

          return { success: true, newBalance: Number(retainer.balance) - input.amount, invoiceMarkedPaid: isFullyPaid };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    }),

  burndown: protectedProcedure.query(async ({ ctx }) => {
    const retainers = await ctx.db.retainer.findMany({
      where: { organizationId: ctx.orgId },
      include: {
        client: { select: { id: true, name: true } },
        transactions: { select: { type: true, amount: true, createdAt: true } },
      },
    });
    const now = new Date();
    const windowStart = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    return retainers
      .map((r) => {
        let totalDeposits = 0, totalDrawdowns = 0, windowDrawdowns = 0;
        for (const t of r.transactions) {
          const amt = t.amount.toNumber();
          if (t.type === "deposit") totalDeposits += amt;
          if (t.type === "drawdown") {
            totalDrawdowns += amt;
            if (t.createdAt >= windowStart) windowDrawdowns += amt;
          }
        }
        return computeMoneyBurndown(
          {
            retainerId: r.id, clientId: r.clientId, clientName: r.client.name,
            balance: r.balance.toNumber(), totalDeposits, totalDrawdowns,
            windowDrawdowns, windowDays: 90,
          },
          now,
        );
      })
      .filter((r) => r.total > 0 || r.remaining > 0)
      .sort((a, b) => b.pctUsed - a.pctUsed);
  }),
});
