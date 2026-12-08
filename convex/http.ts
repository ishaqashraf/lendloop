import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { verify, SIGNATURE_HEADER, TIMESTAMP_HEADER } from "./lib/signing";
import { isIsoDate } from "./lib/dates";

// Endpoints called by n8n. Every request must carry a valid HMAC signature over
// `${timestamp}.${rawBody}` and a timestamp within 5 minutes. Responses never
// include more than the workflow needs.

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function readSigned(request: Request): Promise<{ body: unknown } | Response> {
  const rawBody = await request.text();
  const check = await verify(
    process.env.LENDLOOP_WEBHOOK_SECRET ?? "",
    request.headers.get(TIMESTAMP_HEADER),
    request.headers.get(SIGNATURE_HEADER),
    rawBody,
  );
  if (!check.ok) return json(401, { error: "unauthorized" }); // reason not leaked to caller
  try {
    return { body: JSON.parse(rawBody) };
  } catch {
    return json(400, { error: "invalid JSON" });
  }
}

const http = httpRouter();

http.route({
  path: "/n8n/overdue-loans",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const parsed = await readSigned(request);
    if (parsed instanceof Response) return parsed;
    const { asOf } = parsed.body as { asOf?: unknown };
    if (typeof asOf !== "string" || !isIsoDate(asOf)) return json(400, { error: "asOf must be YYYY-MM-DD" });
    const loans = await ctx.runQuery(internal.automation.overdueLoans, { asOf });
    return json(200, { asOf, loans });
  }),
});

http.route({
  path: "/n8n/reminder-status",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const parsed = await readSigned(request);
    if (parsed instanceof Response) return parsed;
    const b = parsed.body as Record<string, unknown>;
    if (
      typeof b.loanId !== "string" ||
      typeof b.idempotencyKey !== "string" ||
      (b.status !== "sent" && b.status !== "failed")
    ) {
      return json(400, { error: "expected loanId, idempotencyKey and status (sent|failed)" });
    }
    try {
      const result = await ctx.runMutation(internal.automation.recordReminder, {
        loanId: b.loanId as Id<"loans">,
        idempotencyKey: b.idempotencyKey,
        status: b.status,
        detail: typeof b.detail === "string" ? b.detail : undefined,
      });
      return json(result.ok ? 200 : 422, result);
    } catch {
      return json(400, { error: "invalid loanId" });
    }
  }),
});

export default http;
