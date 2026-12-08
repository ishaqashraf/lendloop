import { internalMutation } from "./_generated/server";
import { enqueueLoanNotification } from "./automation";
import { todayUtc } from "./lib/dates";

/**
 * Demo data for local testing: `npx convex run seed:demo`.
 * Internal only, so it cannot be called from the browser.
 */
export const demo = internalMutation({
  args: {},
  handler: async (ctx) => {
    const day = (offset: number) => todayUtc(Date.now() + offset * 86_400_000);
    const ada = await ctx.db.insert("users", {
      tokenIdentifier: "demo|ada", name: "Ada Lender", email: "ada@example.com", role: "user", trustedLender: true,
    });
    const ben = await ctx.db.insert("users", {
      tokenIdentifier: "demo|ben", name: "Ben Borrower", email: "ben@example.com", role: "user", trustedLender: false,
    });
    const drill = await ctx.db.insert("tools", {
      ownerId: ada, name: "Cordless drill", category: "power tools", condition: "good", description: "18V, two batteries.",
    });
    const tent = await ctx.db.insert("tools", {
      ownerId: ada, name: "4-person tent", category: "camping", condition: "fair", description: "Easy setup.",
    });
    await ctx.db.insert("tools", {
      ownerId: ben, name: "Hedge trimmer", category: "garden", condition: "new", description: "Electric.",
    });
    // An overdue loan for the reminder workflow.
    const overdue = await ctx.db.insert("loans", {
      toolId: drill, lenderId: ada, borrowerId: ben, startDate: day(-6), endDate: day(-2), status: "approved", decidedAt: Date.now(),
    });
    // A fresh request, which triggers the request-notification workflow.
    const pending = await ctx.db.insert("loans", {
      toolId: tent, lenderId: ada, borrowerId: ben, startDate: day(3), endDate: day(5), status: "requested",
    });
    await enqueueLoanNotification(ctx, pending, "requested");
    return { overdue, pending };
  },
});
