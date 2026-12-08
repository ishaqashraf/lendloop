"use client";

import Link from "next/link";
import { SignInButton, SignedIn, SignedOut, UserButton } from "@clerk/nextjs";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";

export default function Home() {
  const tools = useQuery(api.tools.listPublic);

  return (
    <main className="container">
      <header className="topbar">
        <span className="brand">LendLoop</span>
        <SignedIn>
          <Link href="/app" className="button">Open my dashboard</Link>
          <UserButton />
        </SignedIn>
      </header>

      <section className="hero">
        <h1>LendLoop</h1>
        <p className="tagline">Borrow what you need. Lend what you don&apos;t.</p>
        <SignedOut>
          <SignInButton mode="modal" forceRedirectUrl="/app">
            <button className="button primary">Sign in to lend or borrow</button>
          </SignInButton>
        </SignedOut>
      </section>

      <section>
        <h2>Available now</h2>
        {tools === undefined ? (
          <p className="muted">Loading tools...</p>
        ) : tools.length === 0 ? (
          <p className="muted">No tools listed yet. Be the first to lend one.</p>
        ) : (
          <ul className="grid">
            {tools.map((t) => (
              <li key={t._id} className="card">
                <strong>{t.name}</strong>
                <span className="pill">{t.category}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
