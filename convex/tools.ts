import { v, ConvexError } from "convex/values";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUser, displayName } from "./lib/auth";
import { todayUtc } from "./lib/dates";
import { category, condition } from "./schema";

type Availability = "available" | "on loan";

async function availabilityOf(ctx: QueryCtx, toolId: Id<"tools">): Promise<Availability> {
  const today = todayUtc();
  const active = await ctx.db
    .query("loans")
    .withIndex("by_tool_status", (q) => q.eq("toolId", toolId).eq("status", "approved"))
    .collect();
  return active.some((l) => l.startDate <= today) ? "on loan" : "available";
}

function clean(text: string, field: string, max: number): string {
  const value = text.trim();
  if (!value) throw new ConvexError(`${field} is required.`);
  if (value.length > max) throw new ConvexError(`${field} must be at most ${max} characters.`);
  return value;
}

/**
 * Public, unauthenticated: available tools with name and category only.
 * No owner, condition or description leaves the server here (data minimisation).
 */
export const listPublic = query({
  args: {},
  handler: async (ctx) => {
    const tools = await ctx.db.query("tools").order("desc").take(200);
    const rows = await Promise.all(
      tools.map(async (t) => ({ t, availability: await availabilityOf(ctx, t._id) })),
    );
    return rows
      .filter((r) => r.availability === "available")
      .map(({ t }) => ({ _id: t._id, name: t.name, category: t.category }));
  },
});

/** Signed-in browse view: all tools with availability, filterable by category. */
export const list = query({
  args: { category: v.optional(category) },
  handler: async (ctx, args) => {
    const me = await requireUser(ctx);
    const tools = args.category
      ? await ctx.db
          .query("tools")
          .withIndex("by_category", (q) => q.eq("category", args.category!))
          .collect()
      : await ctx.db.query("tools").order("desc").collect();
    return await Promise.all(
      tools.map(async (t) => {
        const owner = await ctx.db.get(t.ownerId);
        return {
          _id: t._id,
          name: t.name,
          category: t.category,
          condition: t.condition,
          description: t.description,
          availability: await availabilityOf(ctx, t._id),
          ownerName: displayName(owner),
          ownerTrusted: owner?.trustedLender ?? false,
          isMine: t.ownerId === me._id,
        };
      }),
    );
  },
});

export const myListings = query({
  args: {},
  handler: async (ctx) => {
    const me = await requireUser(ctx);
    const tools = await ctx.db
      .query("tools")
      .withIndex("by_owner", (q) => q.eq("ownerId", me._id))
      .collect();
    return await Promise.all(
      tools.map(async (t) => ({ ...t, availability: await availabilityOf(ctx, t._id) })),
    );
  },
});

const toolFields = {
  name: v.string(),
  category,
  condition,
  description: v.string(),
};

export const create = mutation({
  args: toolFields,
  handler: async (ctx, args) => {
    const me = await requireUser(ctx);
    return await ctx.db.insert("tools", {
      ownerId: me._id,
      name: clean(args.name, "Name", 80),
      category: args.category,
      condition: args.condition,
      description: clean(args.description, "Description", 500),
    });
  },
});

async function loadOwnedTool(
  ctx: Parameters<typeof requireUser>[0],
  toolId: Id<"tools">,
  me: Doc<"users">,
  allowAdmin: boolean,
): Promise<Doc<"tools">> {
  const tool = await ctx.db.get(toolId);
  if (!tool) throw new ConvexError("Tool not found.");
  const isOwner = tool.ownerId === me._id;
  if (!isOwner && !(allowAdmin && me.role === "admin")) {
    throw new ConvexError("You can only change your own listings.");
  }
  return tool;
}

/** Owners edit their own listings. Admins cannot edit other people's listings, only remove them. */
export const update = mutation({
  args: { toolId: v.id("tools"), ...toolFields },
  handler: async (ctx, { toolId, ...fields }) => {
    const me = await requireUser(ctx);
    await loadOwnedTool(ctx, toolId, me, false);
    await ctx.db.patch(toolId, {
      name: clean(fields.name, "Name", 80),
      category: fields.category,
      condition: fields.condition,
      description: clean(fields.description, "Description", 500),
    });
  },
});

/** Owners delete their own listings; admins can remove any listing. */
export const remove = mutation({
  args: { toolId: v.id("tools") },
  handler: async (ctx, { toolId }) => {
    const me = await requireUser(ctx);
    await loadOwnedTool(ctx, toolId, me, true);
    const approved = await ctx.db
      .query("loans")
      .withIndex("by_tool_status", (q) => q.eq("toolId", toolId).eq("status", "approved"))
      .first();
    if (approved) throw new ConvexError("This tool has an active loan. Mark it returned first.");
    const pending = await ctx.db
      .query("loans")
      .withIndex("by_tool_status", (q) => q.eq("toolId", toolId).eq("status", "requested"))
      .collect();
    for (const loan of pending) {
      await ctx.db.patch(loan._id, { status: "cancelled", decidedAt: Date.now() });
    }
    await ctx.db.delete(toolId);
  },
});
