import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { sign, verify, timingSafeEqual } from "../convex/lib/signing.ts";
import { isIsoDate, rangesOverlap } from "../convex/lib/dates.ts";

const secret = "test-secret";
const body = JSON.stringify({ asOf: "2026-12-08" });

test("signature matches the n8n Code node (Node crypto HMAC)", async () => {
  const ts = "1765180800";
  const n8nStyle = "sha256=" + createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
  assert.equal(await sign(secret, ts, body), n8nStyle);
});

test("valid signature within the window is accepted", async () => {
  const now = 1_765_180_800;
  const ts = String(now);
  const sig = await sign(secret, ts, body);
  assert.deepEqual(await verify(secret, ts, sig, body, now + 60), { ok: true });
});

test("tampered body is rejected", async () => {
  const now = 1_765_180_800;
  const sig = await sign(secret, String(now), body);
  const result = await verify(secret, String(now), sig, body.replace("08", "09"), now);
  assert.equal(result.ok, false);
});

test("wrong secret is rejected", async () => {
  const now = 1_765_180_800;
  const sig = await sign("other-secret", String(now), body);
  assert.equal((await verify(secret, String(now), sig, body, now)).ok, false);
});

test("stale timestamp is rejected (replay)", async () => {
  const now = 1_765_180_800;
  const sig = await sign(secret, String(now - 301), body);
  assert.equal((await verify(secret, String(now - 301), sig, body, now)).ok, false);
});

test("missing headers or secret are rejected", async () => {
  assert.equal((await verify(secret, null, null, body)).ok, false);
  assert.equal((await verify("", "1", "sha256=x", body)).ok, false);
});

test("timingSafeEqual", () => {
  assert.equal(timingSafeEqual("abc", "abc"), true);
  assert.equal(timingSafeEqual("abc", "abd"), false);
  assert.equal(timingSafeEqual("abc", "abcd"), false);
});

test("date helpers", () => {
  assert.equal(isIsoDate("2026-02-28"), true);
  assert.equal(isIsoDate("2026-02-30"), false);
  assert.equal(isIsoDate("28-02-2026"), false);
  assert.equal(rangesOverlap("2026-01-01", "2026-01-05", "2026-01-05", "2026-01-07"), true);
  assert.equal(rangesOverlap("2026-01-01", "2026-01-04", "2026-01-05", "2026-01-07"), false);
});
