# LendLoop

**Borrow what you need. Lend what you don't.**

A neighborhood tool-lending board. Neighbors list tools, request to borrow them for a date range, and approve, decline and close loans. n8n sends notifications and daily overdue reminders.

Stack: Next.js 15 (App Router), Clerk (auth), Convex (data and backend logic), n8n (workflow automation), TypeScript.

## Features

**Public page (`/`):** tagline, a read-only list of *available* tools (name and category only, no owner details) from Convex, and a "Sign in to lend or borrow" button wired to Clerk.

**Signed-in dashboard (`/app`):**
- **All tools:** every tool with availability status ("available" / "on loan"), filterable by category, with a "Request to borrow" form for a date range.
- **My listings:** create, edit and delete your own tools (name, category, condition, short description).
- **My requests:** your borrow requests with status; cancel a pending request.
- **Incoming requests:** requests on your tools; approve, decline, and mark returned.
- **Automation activity** on each loan, for example "Notification sent 2 min ago" or "Reminder failed 1 h ago".
- **Admin tab** (admins only): remove any listing, view all loans, mark a member as **Trusted Lender**.

## Roles and access control

Two roles, `admin` and `user`, stored on the Convex `users` table.

- Every rule is enforced **inside the Convex functions** (`convex/lib/auth.ts`, `convex/tools.ts`, `convex/loans.ts`), using the identity Convex verified from the Clerk JWT. The UI only hides buttons as a convenience, and a hand-crafted call gets the same answer as the UI.
- A **user** can create, edit and delete only their own listings, approve, decline and close only loans on their own tools, and cancel only their own pending requests.
- An **admin** can remove any listing, list all loans and set Trusted Lender. Admins deliberately **cannot edit** other people's listings, only remove them.
- New accounts are always `user`. The client cannot choose or change a role: `users:setRole` is an **internal** mutation, so the only way to grant admin is from the Convex dashboard or CLI:
  ```bash
  npx convex run users:setRole '{"email":"you@example.com","role":"admin"}'
  ```
- Business rules are server-side too: you can't borrow your own tool, dates can't be in the past, loans are capped at 30 days, and approved loans can't overlap.

## Automation with n8n

Three workflows in `n8n/workflows/`:

| Workflow | Trigger | What it does |
|---|---|---|
| `request-notification.json` | Webhook, called by Convex | When a request is created or changes status (requested, approved, declined, cancelled, returned), it verifies the signature, de-duplicates, and notifies the right person (a logged mock notification). |
| `overdue-reminders.json` | Daily, 09:00 UTC | Fetches overdue loans from a signed Convex HTTP endpoint, sends a reminder to each borrower (mock), and writes each reminder's status back to Convex. |
| `error-handler.json` | n8n Error Trigger | Set as the error workflow of the two above. Every failed execution is logged with the workflow, node, message and execution link. |

### How the integration is secured

- **Signed in both directions.** Every request carries `x-lendloop-timestamp` and `x-lendloop-signature: sha256=<HMAC-SHA256(secret, "<timestamp>.<raw body>")>`. Convex signs the webhook calls it makes to n8n, and n8n signs its calls to the Convex HTTP endpoints. The receiver recomputes the HMAC over the **raw** body and compares in constant time.
- **Replay window.** Requests older than 5 minutes are rejected, and the endpoints answer a plain `401` without saying why.
- **Secrets stay out of code.** The shared secret lives in Convex environment variables (`npx convex env set`) and in n8n's environment (from `.env` via docker-compose). The exported workflow JSON contains no secrets.
- **Internal functions.** The HTTP endpoints call internal queries and mutations that the browser cannot reach.

### Reliability

- **Outbox pattern.** A loan's status change and its "pending" notification event are written in the same Convex transaction, so a notification is never lost and never sent for a change that rolled back.
- **Retries with backoff.** If n8n is down or returns an error, Convex retries at 10s, 20s, 40s and 80s. After 5 attempts it marks the event `failed`, and that shows on the loan in the UI. Nothing fails silently.
- **Idempotent write-backs.** Each reminder has an idempotency key `overdue:<loanId>:<date>`. Re-posting the same key returns `{"duplicate": true}` and creates no second record, and a key that doesn't match its loan is rejected. Notifications carry `notify:<loanId>:<status>`, and the n8n workflow remembers recent keys, so a Convex retry after a lost response doesn't notify anyone twice.
- **n8n retries.** The HTTP Request nodes retry 3 times. Anything that still fails goes to the error workflow.

### Data minimization

- The public page receives only tool name and category for available tools.
- Signed-in users see other members by **first name only**. Emails are never sent to the browser, except to admins on the members table.
- A notification payload contains only what that one message needs: the recipient's first name and email, the other party's first name, the tool name, dates and status. No user IDs from Clerk, no other emails, no descriptions.
- The overdue endpoint returns only loans that still need a reminder today, and only the borrower's first name and email.

## Local setup

Prerequisites: Node.js 20+, Docker, a free Clerk account and a free Convex account.

1. **Install**
   ```bash
   npm install
   ```
2. **Clerk.** Create an application. Under *JWT templates*, create the **Convex** template (it must be named `convex`, and keep the `email` and `name` claims). Copy the *Issuer* URL.
3. **Convex.** Run `npx convex dev`. It creates the deployment, writes `NEXT_PUBLIC_CONVEX_URL` to `.env.local`, and keeps syncing functions. Then, in a second terminal:
   ```bash
   npx convex env set CLERK_JWT_ISSUER_DOMAIN https://<your-instance>.clerk.accounts.dev
   npx convex env set LENDLOOP_WEBHOOK_SECRET "$(openssl rand -hex 32)"
   npx convex env set N8N_REQUEST_WEBHOOK_URL https://<public-n8n-url>/webhook/lendloop-loan-event
   ```
   Convex runs in the cloud, so it needs a public URL for n8n: n8n Cloud, or a tunnel to your local n8n (for example `cloudflared tunnel --url http://localhost:5678`).
4. **Next.js.** Add the Clerk keys to `.env.local` (see `.env.example`), then run `npm run dev` and open http://localhost:3000.
5. **n8n.** Create `.env` next to `docker-compose.yml` with `LENDLOOP_WEBHOOK_SECRET` (the **same** value as in Convex) and `LENDLOOP_CONVEX_SITE_URL` (your `https://<deployment>.convex.site` URL), then:
   ```bash
   docker compose up -d
   ```
   Open http://localhost:5678. Import the three files from `n8n/workflows/`. Open each of the other two workflows' **Settings → Error workflow** and select "LendLoop - Error handler". Then activate the two main workflows.
6. **Make yourself admin.** Sign in once, then run the `users:setRole` command above.

Optional demo data, which includes an overdue loan and a pending request:
```bash
npx convex run seed:demo
```

### Environment variables

| Where | Name | Purpose |
|---|---|---|
| `.env.local` (Next.js) | `NEXT_PUBLIC_CONVEX_URL` | Convex client URL (written by `npx convex dev`) |
| `.env.local` | `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | Clerk keys |
| Convex env | `CLERK_JWT_ISSUER_DOMAIN` | Clerk issuer, used by `convex/auth.config.ts` |
| Convex env | `LENDLOOP_WEBHOOK_SECRET` | HMAC secret shared with n8n |
| Convex env | `N8N_REQUEST_WEBHOOK_URL` | n8n webhook for request notifications |
| n8n `.env` | `LENDLOOP_WEBHOOK_SECRET` | Same HMAC secret |
| n8n `.env` | `LENDLOOP_CONVEX_SITE_URL` | Convex HTTP actions base URL (`.convex.site`) |

## Tests and checks

```bash
npm test          # HMAC signing and verification (incl. a match with n8n's Node crypto), replay window, date rules
npm run build     # Next.js production build + type check
npx tsc --noEmit -p convex
```

I also ran the Convex functions on a local Convex backend and exercised the signed endpoints end to end:
- A signed overdue fetch returned the overdue loan. A wrong secret and a 10-minute-old timestamp both got `401`.
- The first reminder write-back returned `duplicate: false`, and the retry returned `duplicate: true`. A key for the wrong loan returned `422`. The next fetch then returned no loans.
- A request notification reached a stand-in webhook with a valid signature. With the webhook down, the event retried with backoff and stayed visible as pending, then failed.

## Architecture

```
Browser (Next.js + Clerk) ──queries/mutations + Clerk JWT──▶ Convex
                                                               │ status change → automationEvents (pending) in the same transaction
                                                               │ scheduler → internal action
                                                               ▼
                                   signed POST ──▶ n8n "Request notification" ──▶ notify (mock)
n8n "Overdue reminders" (daily) ── signed POST /n8n/overdue-loans ──▶ Convex HTTP action ──▶ internal query
                                └─ signed POST /n8n/reminder-status ──▶ Convex HTTP action ──▶ idempotent internal mutation
Any n8n failure ──▶ "Error handler" workflow
```

Key files: `convex/schema.ts` (tables and indexes), `convex/lib/auth.ts` (identity and role checks), `convex/tools.ts`, `convex/loans.ts`, `convex/automation.ts` (outbox, delivery, retries, reminders), `convex/http.ts` (signed endpoints), `convex/lib/signing.ts` (HMAC), `app/` (UI).

## What I would change for production

- **Real delivery.** Replace the mock nodes with an email provider or Slack, with templates and per-user notification preferences and unsubscribe.
- **Secrets.** Use n8n credentials or an external secrets manager instead of environment variables, with **separate secrets per direction**, and support two active secrets during rotation.
- **Replay protection.** Store recently seen signatures or nonces server-side, not just the timestamp window. Move n8n's de-duplication from workflow static data to a durable store.
- **Clerk webhooks.** Sync users from Clerk webhooks (user deleted → anonymize their data) instead of only on sign-in, and add account deletion and data export.
- **Audit log.** Keep an append-only log of admin actions (removals, Trusted Lender changes) showing who did what and when.
- **Abuse limits.** Rate limiting on requests and listings, image uploads with moderation, and pagination instead of `collect()` on large tables.
- **Observability.** Sentry on the client and in Convex, alerts on the n8n error workflow and on `failed` automation events, and a dead-letter view for admins.
- **Time zones.** Store each user's time zone so "overdue" and reminder times are local, not UTC.
- **Testing.** Convex function tests with `convex-test` for every access rule, and Playwright tests for the main flows.
