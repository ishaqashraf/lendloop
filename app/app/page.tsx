"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { UserButton } from "@clerk/nextjs";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

const CATEGORIES = ["power tools", "hand tools", "garden", "kitchen", "camping", "cleaning", "other"] as const;
const CONDITIONS = ["new", "good", "fair", "worn"] as const;
type Category = (typeof CATEGORIES)[number];
type Condition = (typeof CONDITIONS)[number];
type Tab = "browse" | "listings" | "requests" | "incoming" | "admin";

function errorText(err: unknown): string {
  if (err instanceof ConvexError) return String(err.data);
  return "Something went wrong. Please try again.";
}

function useAction<A>(fn: (args: A) => Promise<unknown>) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (args: A) => {
    setBusy(true);
    setError(null);
    try {
      await fn(args);
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { run, error, busy };
}

function timeAgo(ms: number): string {
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

export default function Dashboard() {
  const { isAuthenticated, isLoading } = useConvexAuth();
  const store = useMutation(api.users.store);
  const [ready, setReady] = useState(false);
  const [tab, setTab] = useState<Tab>("browse");

  useEffect(() => {
    if (!isAuthenticated) return;
    store({}).then(() => setReady(true));
  }, [isAuthenticated, store]);

  const me = useQuery(api.users.me, ready ? {} : "skip");

  if (isLoading || !ready || me === undefined) return <main className="container"><p className="muted">Loading...</p></main>;
  if (!me) return <main className="container"><p>Please sign in again.</p></main>;

  const tabs: [Tab, string][] = [
    ["browse", "All tools"],
    ["listings", "My listings"],
    ["requests", "My requests"],
    ["incoming", "Incoming requests"],
  ];
  if (me.role === "admin") tabs.push(["admin", "Admin"]);

  return (
    <main className="container">
      <header className="topbar">
        <Link href="/" className="brand">LendLoop</Link>
        <span className="muted">
          {me.name}
          {me.role === "admin" && <span className="pill">admin</span>}
          {me.trustedLender && <span className="pill trusted">Trusted Lender</span>}
        </span>
        <UserButton />
      </header>
      <nav className="tabs">
        {tabs.map(([id, label]) => (
          <button key={id} className={tab === id ? "tab active" : "tab"} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </nav>
      {tab === "browse" && <Browse />}
      {tab === "listings" && <MyListings />}
      {tab === "requests" && <LoanList kind="requests" />}
      {tab === "incoming" && <LoanList kind="incoming" />}
      {tab === "admin" && me.role === "admin" && <Admin />}
    </main>
  );
}

function Browse() {
  const [category, setCategory] = useState<Category | "">("");
  const tools = useQuery(api.tools.list, category ? { category } : {});
  const [requesting, setRequesting] = useState<Id<"tools"> | null>(null);

  return (
    <section>
      <label className="filter">
        Category{" "}
        <select value={category} onChange={(e) => setCategory(e.target.value as Category | "")}>
          <option value="">All</option>
          {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
      </label>
      {tools === undefined ? (
        <p className="muted">Loading...</p>
      ) : tools.length === 0 ? (
        <p className="muted">No tools in this category yet.</p>
      ) : (
        <ul className="list">
          {tools.map((t) => (
            <li key={t._id} className="card row">
              <div>
                <strong>{t.name}</strong> <span className="pill">{t.category}</span>{" "}
                <span className={t.availability === "available" ? "pill ok" : "pill warn"}>{t.availability}</span>
                <p className="muted">
                  {t.condition} condition, lent by {t.isMine ? "you" : t.ownerName}
                  {t.ownerTrusted && <span className="pill trusted">Trusted Lender</span>}
                </p>
                <p>{t.description}</p>
              </div>
              {!t.isMine && (
                requesting === t._id ? (
                  <RequestForm toolId={t._id} onDone={() => setRequesting(null)} />
                ) : (
                  <button className="button" onClick={() => setRequesting(t._id)}>Request to borrow</button>
                )
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RequestForm({ toolId, onDone }: { toolId: Id<"tools">; onDone: () => void }) {
  const today = new Date().toISOString().slice(0, 10);
  const [startDate, setStart] = useState(today);
  const [endDate, setEnd] = useState(today);
  const { run, error, busy } = useAction(useMutation(api.loans.request));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await run({ toolId, startDate, endDate })) onDone();
  };

  return (
    <form onSubmit={submit} className="inline-form">
      <label>From <input type="date" value={startDate} min={today} onChange={(e) => setStart(e.target.value)} required /></label>
      <label>To <input type="date" value={endDate} min={startDate} onChange={(e) => setEnd(e.target.value)} required /></label>
      <button className="button primary" disabled={busy}>Send request</button>
      <button type="button" className="button" onClick={onDone}>Cancel</button>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

type ToolDraft = { name: string; category: Category; condition: Condition; description: string };
const emptyDraft: ToolDraft = { name: "", category: "power tools", condition: "good", description: "" };

function ToolForm({ initial, onSubmit, submitLabel, onCancel }: {
  initial: ToolDraft;
  onSubmit: (d: ToolDraft) => Promise<boolean>;
  submitLabel: string;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await onSubmit(draft) && !onCancel) setDraft(emptyDraft);
  };
  return (
    <form onSubmit={submit} className="stack">
      <label>Name <input value={draft.name} maxLength={80} onChange={(e) => setDraft({ ...draft, name: e.target.value })} required /></label>
      <label>Category
        <select value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value as Category })}>
          {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
      </label>
      <label>Condition
        <select value={draft.condition} onChange={(e) => setDraft({ ...draft, condition: e.target.value as Condition })}>
          {CONDITIONS.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
      </label>
      <label>Short description <textarea value={draft.description} maxLength={500} onChange={(e) => setDraft({ ...draft, description: e.target.value })} required /></label>
      <div className="row-buttons">
        <button className="button primary">{submitLabel}</button>
        {onCancel && <button type="button" className="button" onClick={onCancel}>Cancel</button>}
      </div>
    </form>
  );
}

function MyListings() {
  const tools = useQuery(api.tools.myListings);
  const create = useAction(useMutation(api.tools.create));
  const update = useAction(useMutation(api.tools.update));
  const remove = useAction(useMutation(api.tools.remove));
  const [editing, setEditing] = useState<Id<"tools"> | null>(null);

  return (
    <section className="two-col">
      <div className="card">
        <h2>List a tool</h2>
        <ToolForm initial={emptyDraft} submitLabel="Add listing" onSubmit={(d) => create.run(d)} />
        {create.error && <p className="error">{create.error}</p>}
      </div>
      <div>
        <h2>My listings</h2>
        {(update.error || remove.error) && <p className="error">{update.error ?? remove.error}</p>}
        {tools === undefined ? <p className="muted">Loading...</p> : tools.length === 0 ? (
          <p className="muted">You haven&apos;t listed anything yet.</p>
        ) : (
          <ul className="list">
            {tools.map((t) => (
              <li key={t._id} className="card">
                {editing === t._id ? (
                  <ToolForm
                    initial={{ name: t.name, category: t.category, condition: t.condition, description: t.description }}
                    submitLabel="Save"
                    onCancel={() => setEditing(null)}
                    onSubmit={async (d) => {
                      const ok = await update.run({ toolId: t._id, ...d });
                      if (ok) setEditing(null);
                      return ok;
                    }}
                  />
                ) : (
                  <div className="row">
                    <div>
                      <strong>{t.name}</strong> <span className="pill">{t.category}</span>{" "}
                      <span className={t.availability === "available" ? "pill ok" : "pill warn"}>{t.availability}</span>
                      <p className="muted">{t.condition} condition</p>
                    </div>
                    <div className="row-buttons">
                      <button className="button" onClick={() => setEditing(t._id)}>Edit</button>
                      <button className="button danger" onClick={() => remove.run({ toolId: t._id })}>Delete</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function Activity({ items }: { items: { kind: string; status: string; at: number }[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="activity">
      {items.map((a, i) => (
        <li key={i} className={a.status === "failed" ? "error" : "muted"}>
          {a.kind === "overdue_reminder" ? "Reminder" : "Notification"} {a.status} {timeAgo(a.at)}
        </li>
      ))}
    </ul>
  );
}

function LoanList({ kind }: { kind: "requests" | "incoming" }) {
  const loans = useQuery(kind === "requests" ? api.loans.myRequests : api.loans.incoming);
  const respond = useAction(useMutation(api.loans.respond));
  const cancel = useAction(useMutation(api.loans.cancel));
  const returned = useAction(useMutation(api.loans.markReturned));
  const error = respond.error ?? cancel.error ?? returned.error;

  return (
    <section>
      <h2>{kind === "requests" ? "My requests" : "Incoming requests"}</h2>
      {error && <p className="error">{error}</p>}
      {loans === undefined ? <p className="muted">Loading...</p> : loans.length === 0 ? (
        <p className="muted">Nothing here yet.</p>
      ) : (
        <ul className="list">
          {loans.map((l) => (
            <li key={l._id} className="card row">
              <div>
                <strong>{l.toolName}</strong> <span className={`pill status-${l.status}`}>{l.status}</span>
                {l.overdue && <span className="pill warn">overdue</span>}
                <p className="muted">
                  {l.startDate} to {l.endDate} ·{" "}
                  {kind === "requests" ? `from ${l.lenderName}` : `by ${l.borrowerName}`}
                </p>
                <Activity items={l.activity} />
              </div>
              <div className="row-buttons">
                {kind === "incoming" && l.status === "requested" && (
                  <>
                    <button className="button primary" onClick={() => respond.run({ loanId: l._id, approve: true })}>Approve</button>
                    <button className="button" onClick={() => respond.run({ loanId: l._id, approve: false })}>Decline</button>
                  </>
                )}
                {kind === "incoming" && l.status === "approved" && (
                  <button className="button" onClick={() => returned.run({ loanId: l._id })}>Mark returned</button>
                )}
                {kind === "requests" && l.status === "requested" && (
                  <button className="button" onClick={() => cancel.run({ loanId: l._id })}>Cancel request</button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Admin() {
  const loans = useQuery(api.loans.listAll);
  const users = useQuery(api.users.listForAdmin);
  const tools = useQuery(api.tools.list, {});
  const setTrusted = useAction(useMutation(api.users.setTrustedLender));
  const remove = useAction(useMutation(api.tools.remove));
  const error = setTrusted.error ?? remove.error;

  return (
    <section className="stack">
      {error && <p className="error">{error}</p>}
      <div>
        <h2>Members</h2>
        <table>
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Trusted Lender</th></tr></thead>
          <tbody>
            {users?.map((u) => (
              <tr key={u._id}>
                <td>{u.name}</td><td>{u.email ?? "-"}</td><td>{u.role}</td>
                <td>
                  <input type="checkbox" checked={u.trustedLender} aria-label={`Trusted Lender: ${u.name}`}
                    onChange={(e) => setTrusted.run({ userId: u._id, trusted: e.target.checked })} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div>
        <h2>All listings</h2>
        <ul className="list">
          {tools?.map((t) => (
            <li key={t._id} className="card row">
              <span><strong>{t.name}</strong> <span className="pill">{t.category}</span> by {t.isMine ? "you" : t.ownerName}</span>
              <button className="button danger" onClick={() => remove.run({ toolId: t._id })}>Remove</button>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h2>All loans</h2>
        <table>
          <thead><tr><th>Tool</th><th>Lender</th><th>Borrower</th><th>Dates</th><th>Status</th><th>Automation</th></tr></thead>
          <tbody>
            {loans?.map((l) => (
              <tr key={l._id}>
                <td>{l.toolName}</td><td>{l.lenderName}</td><td>{l.borrowerName}</td>
                <td>{l.startDate} to {l.endDate}</td>
                <td>{l.status}{l.overdue ? " (overdue)" : ""}</td>
                <td>{l.activity[0] ? `${l.activity[0].status} ${timeAgo(l.activity[0].at)}` : "-"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
