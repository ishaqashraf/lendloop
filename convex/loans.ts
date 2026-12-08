import { v, ConvexError } from "convex/values";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { requireUser, requireAdmin, displayName } from "./lib/auth";
import { isIsoDate, rangesOverlap, todayUtc } from "./lib/dates";
import { enqueueLoanNotification } from "./automation";

const MAX_LOAN_DAYS = 30;

function daysBetween(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000);
}

/** Borrower asks to borrow a tool for an inclusive date range. */
export const request = mutation({
  args: { toolId: v.id("tools"), startDate: v.string(), endDate: v.string() },
  handler: async (ctx, { toolId, startDate, endDate }) => {
    const me = await requireUser(ctx);
    const tool = await ctx.db.get(toolId);
    if (!tool) throw new ConvexError("Tool not found.");
    if (tool.ownerId === me._id) throw new ConvexError("You can't borrow your own tool.");
    if (!isIsoDate(startDate) || !isIsoDate(endDate)) throw new ConvexError("Use valid dates.");
    if (startDate < todayUtc()) throw new ConvexError("The start date can't be in the past.");
    if (endDate < startDate) throw new ConvexError("The end date must be on or after the start date.");
    if (daysBetween(startDate, endDate) > MAX_LOAN_DAYS) {
      throw new ConvexError(`Loans are limited to ${MAX_LOAN_DAYS} days.`);
    }

    const approved = await ctx.db
      .query("loans")
      .withIndex("by_tool_status", (q) => q.eq("toolId", toolId).eq("status", "approved"))
      .collect();
    if (approved.some((l) => rangesOverlap(l.startDate, l.endDate, startDate, endDate))) {
      throw new ConvexError("The tool is already booked for some of those dates.");
    }
    const mine = await ctx.db
      .query("loans")
      .withIndex("by_tool_status", (q) => q.eq("toolId", toolId).eq("status", "requested"))
      .collect();
    if (mine.some((l) => l.borrowerId === me._id)) {
      throw new ConvexError("You already have a pending request for this tool.");
    }

    const loanId = await ctx.db.insert("loans", {
      toolId,
      lenderId: tool.ownerId,
      borrowerId: me._id,
      startDate,
      endDate,
      status: "requested",
    });
    await enqueueLoanNotification(ctx, loanId, "requested");
    return loanId;
  },
});

async function loadLoan(ctx: QueryCtx, loanId: Doc<"loans">["_id"]): Promise<Doc<"loans">> {
  const loan = await ctx.db.get(loanId);
  if (!loan) throw new ConvexError("Loan not found.");
  return loan;
}

/** Lender approves or declines a pending request on their own tool. */
export const respond = mutation({
  args: { loanId: v.id("loans"), approve: v.boolean() },
  handler: async (ctx, { loanId, approve }) => {
    const me = await requireUser(ctx);
    const loan = await loadLoan(ctx, loanId);
    if (loan.lenderId !== me._id) throw new ConvexError("Only the tool's owner can respond.");
    if (loan.status !== "requested") throw new ConvexError("This request was already handled.");

    if (approve) {
      const approved = await ctx.db
        .query("loans")
        .withIndex("by_tool_status", (q) => q.eq("toolId", loan.toolId).eq("status", "approved"))
        .collect();
      if (approved.some((l) => rangesOverlap(l.startDate, l.endDate, loan.startDate, loan.endDate))) {
        throw new ConvexError("Another loan already covers these dates.");
      }
    }
    const status = approve ? "approved" : "declined";
    await ctx.db.patch(loanId, { status, decidedAt: Date.now() });
    await enqueueLoanNotification(ctx, loanId, status);
  },
});

/** Borrower withdraws their own pending request. */
export const cancel = mutation({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const me = await requireUser(ctx);
    const loan = await loadLoan(ctx, loanId);
    if (loan.borrowerId !== me._id) throw new ConvexError("Only the borrower can cancel a request.");
    if (loan.status !== "requested") throw new ConvexError("Only pending requests can be cancelled.");
    await ctx.db.patch(loanId, { status: "cancelled", decidedAt: Date.now() });
    await enqueueLoanNotification(ctx, loanId, "cancelled");
  },
});

/** Lender confirms the tool came back. */
export const markReturned = mutation({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const me = await requireUser(ctx);
    const loan = await loadLoan(ctx, loanId);
    if (loan.lenderId !== me._id) throw new ConvexError("Only the tool's owner can mark it returned.");
    if (loan.status !== "approved") throw new ConvexError("Only approved loans can be returned.");
    await ctx.db.patch(loanId, { status: "returned", returnedAt: Date.now() });
    await enqueueLoanNotification(ctx, loanId, "returned");
  },
});

async function describeLoans(ctx: QueryCtx, loans: Doc<"loans">[], viewer: "borrower" | "lender" | "admin") {
  const today = todayUtc();
  return await Promise.all(
    loans.map(async (loan) => {
      const [tool, lender, borrower, events] = await Promise.all([
        ctx.db.get(loan.toolId),
        ctx.db.get(loan.lenderId),
        ctx.db.get(loan.borrowerId),
        ctx.db
          .query("automationEvents")
          .withIndex("by_loan", (q) => q.eq("loanId", loan._id))
          .order("desc")
          .take(3),
      ]);
      return {
        _id: loan._id,
        toolName: tool?.name ?? "Removed tool",
        startDate: loan.startDate,
        endDate: loan.endDate,
        status: loan.status,
        overdue: loan.status === "approved" && loan.endDate < today,
        lenderName: displayName(lender),
        borrowerName: displayName(borrower),
        lenderTrusted: lender?.trustedLender ?? false,
        viewer,
        activity: events.map((e) => ({
          kind: e.kind,
          status: e.status,
          at: e.updatedAt,
        })),
      };
    }),
  );
}

export const myRequests = query({
  args: {},
  handler: async (ctx) => {
    const me = await requireUser(ctx);
    const loans = await ctx.db
      .query("loans")
      .withIndex("by_borrower", (q) => q.eq("borrowerId", me._id))
      .order("desc")
      .collect();
    return await describeLoans(ctx, loans, "borrower");
  },
});

export const incoming = query({
  args: {},
  handler: async (ctx) => {
    const me = await requireUser(ctx);
    const loans = await ctx.db
      .query("loans")
      .withIndex("by_lender", (q) => q.eq("lenderId", me._id))
      .order("desc")
      .collect();
    return await describeLoans(ctx, loans, "lender");
  },
});

/** Admin: every loan. */
export const listAll = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const loans = await ctx.db.query("loans").order("desc").take(500);
    return await describeLoans(ctx, loans, "admin");
  },
});
