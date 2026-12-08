import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { displayName } from "./lib/auth";
import { sign, SIGNATURE_HEADER, TIMESTAMP_HEADER } from "./lib/signing";


// Outbox pattern: the loan mutation writes a "pending" automation event in the
// same transaction as the status change, then schedules delivery. If delivery
// fails, the action retries with backoff; after MAX_ATTEMPTS the event is marked
// "failed" and stays visible on the loan instead of failing silently.

const MAX_ATTEMPTS = 5;
type LoanEvent = Doc<"loans">["status"];

export async function enqueueLoanNotification(
  ctx: MutationCtx,
  loanId: Id<"loans">,
  event: LoanEvent,
): Promise<void> {
  const idempotencyKey = `notify:${loanId}:${event}`;
  const existing = await ctx.db
    .query("automationEvents")
    .withIndex("by_key", (q) => q.eq("idempotencyKey", idempotencyKey))
    .unique();
  if (existing) return; // already queued or delivered
  const eventId = await ctx.db.insert("automationEvents", {
    loanId,
    kind: "request_notification",
    status: "pending",
    idempotencyKey,
    attempts: 0,
    updatedAt: Date.now(),
  });
  await ctx.scheduler.runAfter(0, internal.automation.deliverNotification, { eventId });
}

/**
 * Builds the minimal payload n8n needs to notify one person: who to tell, what
 * happened, which tool and when. No other user's email or profile data is sent.
 */
export const notificationPayload = internalQuery({
  args: { eventId: v.id("automationEvents") },
  handler: async (ctx, { eventId }) => {
    const event = await ctx.db.get(eventId);
    if (!event || event.status === "sent") return null;
    const loan = await ctx.db.get(event.loanId);
    if (!loan) return null;
    const tool = await ctx.db.get(loan.toolId);
    const lender = await ctx.db.get(loan.lenderId);
    const borrower = await ctx.db.get(loan.borrowerId);
    const loanEvent = event.idempotencyKey.split(":")[2] as LoanEvent;
    // Requests and cancellations go to the lender; decisions and returns to the borrower.
    const recipient = loanEvent === "requested" || loanEvent === "cancelled" ? lender : borrower;
    const otherParty = recipient === lender ? borrower : lender;
    return {
      eventId,
      idempotencyKey: event.idempotencyKey,
      attempts: event.attempts,
      body: {
        idempotencyKey: event.idempotencyKey,
        event: loanEvent,
        loanId: loan._id,
        toolName: tool?.name ?? "a tool",
        startDate: loan.startDate,
        endDate: loan.endDate,
        recipient: { name: displayName(recipient), email: recipient?.email ?? null },
        otherPartyName: displayName(otherParty),
      },
    };
  },
});

export const recordDelivery = internalMutation({
  args: {
    eventId: v.id("automationEvents"),
    ok: v.boolean(),
    detail: v.optional(v.string()),
  },
  handler: async (ctx, { eventId, ok, detail }) => {
    const event = await ctx.db.get(eventId);
    if (!event || event.status === "sent") return { retry: false };
    const attempts = event.attempts + 1;
    if (ok) {
      await ctx.db.patch(eventId, { status: "sent", attempts, detail, updatedAt: Date.now() });
      return { retry: false };
    }
    const giveUp = attempts >= MAX_ATTEMPTS;
    await ctx.db.patch(eventId, {
      status: giveUp ? "failed" : "pending",
      attempts,
      detail: detail?.slice(0, 200),
      updatedAt: Date.now(),
    });
    if (!giveUp) {
      // 10s, 20s, 40s, 80s
      await ctx.scheduler.runAfter(10_000 * 2 ** (attempts - 1), internal.automation.deliverNotification, {
        eventId,
      });
    }
    return { retry: !giveUp };
  },
});

export const deliverNotification = internalAction({
  args: { eventId: v.id("automationEvents") },
  handler: async (ctx, { eventId }) => {
    const payload = await ctx.runQuery(internal.automation.notificationPayload, { eventId });
    if (!payload) return;
    const url = process.env.N8N_REQUEST_WEBHOOK_URL;
    const secret = process.env.LENDLOOP_WEBHOOK_SECRET;
    if (!url || !secret) {
      await ctx.runMutation(internal.automation.recordDelivery, {
        eventId,
        ok: false,
        detail: "N8N_REQUEST_WEBHOOK_URL or LENDLOOP_WEBHOOK_SECRET not set",
      });
      return;
    }
    const rawBody = JSON.stringify(payload.body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    let ok = false;
    let detail = "";
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [TIMESTAMP_HEADER]: timestamp,
          [SIGNATURE_HEADER]: await sign(secret, timestamp, rawBody),
          "idempotency-key": payload.idempotencyKey,
        },
        body: rawBody,
      });
      ok = res.ok;
      detail = ok ? "delivered to n8n" : `n8n responded ${res.status}`;
    } catch (err) {
      detail = `network error: ${err instanceof Error ? err.message : String(err)}`;
    }
    await ctx.runMutation(internal.automation.recordDelivery, { eventId, ok, detail });
  },
});

/** Approved loans whose end date has passed and that have no reminder logged for `asOf` yet. */
export const overdueLoans = internalQuery({
  args: { asOf: v.string() },
  handler: async (ctx, { asOf }) => {
    const loans = await ctx.db
      .query("loans")
      .withIndex("by_status_end", (q) => q.eq("status", "approved").lt("endDate", asOf))
      .collect();
    const result = [];
    for (const loan of loans) {
      const idempotencyKey = `overdue:${loan._id}:${asOf}`;
      const done = await ctx.db
        .query("automationEvents")
        .withIndex("by_key", (q) => q.eq("idempotencyKey", idempotencyKey))
        .unique();
      if (done?.status === "sent") continue;
      const [tool, borrower] = await Promise.all([ctx.db.get(loan.toolId), ctx.db.get(loan.borrowerId)]);
      const daysOverdue = Math.round(
        (Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${loan.endDate}T00:00:00Z`)) / 86_400_000,
      );
      result.push({
        loanId: loan._id,
        idempotencyKey,
        toolName: tool?.name ?? "a tool",
        endDate: loan.endDate,
        daysOverdue,
        borrower: { name: displayName(borrower), email: borrower?.email ?? null },
      });
    }
    return result;
  },
});

/**
 * Idempotent write-back from the overdue workflow. Re-sending the same
 * idempotencyKey (a retry) never creates a second record or a second "sent".
 */
export const recordReminder = internalMutation({
  args: {
    loanId: v.id("loans"),
    idempotencyKey: v.string(),
    status: v.union(v.literal("sent"), v.literal("failed")),
    detail: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!args.idempotencyKey.startsWith(`overdue:${args.loanId}:`)) {
      return { ok: false as const, reason: "idempotencyKey does not match loanId" };
    }
    const loan = await ctx.db.get(args.loanId);
    if (!loan) return { ok: false as const, reason: "loan not found" };
    const existing = await ctx.db
      .query("automationEvents")
      .withIndex("by_key", (q) => q.eq("idempotencyKey", args.idempotencyKey))
      .unique();
    const now = Date.now();
    if (existing) {
      if (existing.status === "sent") return { ok: true as const, duplicate: true };
      await ctx.db.patch(existing._id, {
        status: args.status,
        attempts: existing.attempts + 1,
        detail: args.detail?.slice(0, 200),
        updatedAt: now,
      });
      return { ok: true as const, duplicate: false };
    }
    await ctx.db.insert("automationEvents", {
      loanId: args.loanId,
      kind: "overdue_reminder",
      status: args.status,
      idempotencyKey: args.idempotencyKey,
      attempts: 1,
      detail: args.detail?.slice(0, 200),
      updatedAt: now,
    });
    return { ok: true as const, duplicate: false };
  },
});

