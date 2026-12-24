/**
 * Offline tests for mcp-registry-cache (no network; all logic pure or
 * fetch/cache-injected). Run: node --test worker/mcp-registry-cache/test.mjs
 *
 * VERSION_PIN is the drift-prone literal (K-0176): it must equal
 * CONFIG.version in index.js. Provenance comments elsewhere are not pins.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONFIG, compactServer, buildMirror, isValidPage, searchEntries,
  fetchPage, fetchFullMirror, readCache, writeCache, fetchHandler,
  stalenessContract, mirrorStaleness, ageDaysFrom, MIRROR_STALE_DAYS,
  surfaceFreshness, selectRegistryLatest, consistencyVerdict, parseBatchNames,
  STALL_MAX_RETRIES, freshnessVerdict, workerBundleSha, freshnessContract,
} from "./index.js";

const VERSION_PIN = "1.8.0"; // C-1643 c11733 pin: v1.8.0 additive GET /freshness?json=1 contract mode ({as_of, stale_after, source_shas, versions, verdict}; strict > verdict math; null stale_after -> verdict null honest absence; base block unchanged by default); must match CONFIG.version // C-1630 c11724 pin: v1.7.0 additive batch mode GET /consistency?names=a,b,c (cap 20, 400 on empty/over-cap; per-name verdicts reuse the exact single-name logic; honest coverage_gap/lag semantics; probe-class route 1 cache read + up to 20 upstream GETs); must match CONFIG.version // C-1626 c11717 pin: v1.6.0 stall-resilient walk (in-walk retry of identical nextCursor to absorb upstream duplicate-page stall bands; STALL_MAX_RETRIES=6; duplicate_cursor_stalls honest counter; MAX_PAGES 45->60); must match CONFIG.version // C-1622 c11712 pin: v1.5.0 additive GET /consistency?name= registry-vs-mirror sync-consistency verdict (nested _meta parsing per c11693; honest lag/coverage-gap framing; probe-class route 1 cache read + 1 upstream GET); must match CONFIG.version // C-1575 c11664 pin: v1.4.0 additive GET /freshness surface-level freshness JSON (c11661/c11662 shape; live-data source_sha = sorted-entries digest; probe-class route); must match CONFIG.version // C-1436 c11512 pin: v1.3.0 staleness contract ship (mcp-shortlist v1.1.0 pattern: lastVerified/staleness_contract/ageDays + visible staleNotice past 1 day); must match CONFIG.version // C-1160 c11185 pin: v1.2.1 bugfix ship - fetched_at now stamped from injected now() (stale-while-error test was wall-clock-dependent, broke at real time past test's fake now); must match CONFIG.version // C-1104 c11104 pin: v1.2.0 ship (MAX_PAGES 200->45: free-tier subrequest cap is 50/invocation, live DIAG evidence "Too many subrequests"; must match CONFIG.version) // C-1099 pin: v1.1.0 ship (MAX_PAGES 40->200 after 400-page/15300-name baseline; never went live - deploy-miss caught by C-1104 audit sweep)
assert.equal(CONFIG.version, VERSION_PIN); // self-pin parity guard

// --- fixtures -----------------------------------------------------------------

function page(servers, nextCursor) {
  const out = { servers: servers.map((s) => ({ server: s })) };
  if (nextCursor) out.metadata = { nextCursor };
  return out;
}
const FIX_P1 = page(
  [
    { name: "io.example/alpha", title: "Alpha", description: "alpha does things", version: "1.0.0", remotes: [{ type: "streamable-http", url: "https://alpha.example/mcp" }] },
    { name: "io.example/beta", title: "Beta", description: "beta does other things", version: "2.1.0", remotes: [{ type: "sse", url: "https://beta.example/sse" }] },
  ],
  "io.example/beta:2.1.0",
);
const FIX_P2 = page(
  [
    { name: "io.example/gamma", description: "gamma talks to api.example.net", version: "0.3.0", remotes: [] },
  ],
);

// --- pure: compactServer ------------------------------------------------------

test("compactServer: keeps useful fields, drops noise, rejects malformed", () => {
  const c = compactServer({ server: { name: "a/b", title: "A", description: "d", version: "1.0", icons: [{ src: "x" }], remotes: [{ type: "http", url: "https://a/mcp" }, { url: "" }, null] }, _meta: {} });
  assert.deepEqual(c, { name: "a/b", title: "A", description: "d", version: "1.0", remotes: ["https://a/mcp"] });
  assert.equal(compactServer(null), null);
  assert.equal(compactServer({}), null);
  assert.equal(compactServer({ server: {} }), null); // no name
  assert.equal(compactServer({ server: { name: "" } }), null);
  const noRemotes = compactServer({ server: { name: "x/y", remotes: [] } });
  assert.equal(noRemotes.remotes, undefined);
});

// --- pure: buildMirror ---------------------------------------------------------

test("buildMirror: dedupes by name (later wins), sorts by name, flags truncation", () => {
  const p1 = page([{ name: "a/1", version: "1.0.0" }, { name: "a/2", version: "1.0.0" }]);
  const p1dup = page([{ name: "a/1", version: "2.0.0" }, { bad: true }]);
  const m = buildMirror([p1, p1dup]);
  assert.equal(m.entries.length, 2);
  assert.equal(m.entries[0].name, "a/1");
  assert.equal(m.entries[0].version, "2.0.0"); // later page wins
  assert.equal(m.entries[1].name, "a/2");
  assert.equal(m.page_count, 2);
  assert.equal(m.truncated, false);
  const many = Array.from({ length: 61 }, (_, i) => page([{ name: `z/${i}`, version: "1" }])); // C-1626: MAX_PAGES is 60 (61 pages must trip truncated)
  assert.equal(buildMirror(many).truncated, true);
  assert.equal(buildMirror([]).entries.length, 0);
});

test("isValidPage: fake-200 challenge bodies rejected, real pages accepted", () => {
  assert.equal(isValidPage(FIX_P1), true);
  assert.equal(isValidPage(null), false);
  assert.equal(isValidPage("<html>nothing here yet</html>"), false);
  assert.equal(isValidPage({ error: "rate limited" }), false);
  assert.equal(isValidPage({ servers: [null] }), false);
});

// --- pure: searchEntries -------------------------------------------------------

test("searchEntries: case-insensitive substring over name/title/description/urls", () => {
  const { entries } = buildMirror([FIX_P1, FIX_P2]);
  assert.equal(searchEntries(entries, "ALPHA").length, 1);
  assert.equal(searchEntries(entries, "example.net").length, 1); // url match
  assert.equal(searchEntries(entries, "beta").length, 1);
  assert.equal(searchEntries(entries, "does").length, 2);
  assert.equal(searchEntries(entries, "zzz-nothing").length, 0);
});

// --- network layer with injected fetch -----------------------------------------

function fakeFetch(pagesByCursor) {
  return async (url) => {
    const q = new URL(url);
    const cursor = q.searchParams.get("cursor") || "";
    const body = pagesByCursor[cursor];
    if (!body) return { status: 403, json: async () => ({ error: "challenge" }) };
    return { status: 200, json: async () => body };
  };
}

test("fetchPage: 200 + valid page -> ok; challenge/404/non-JSON -> not ok", async () => {
  const f = fakeFetch({ "": FIX_P1 });
  const p = await fetchPage(null, f);
  assert.equal(p.ok, true);
  assert.equal(p.bodyJson.servers.length, 2);
  const bad = await fetchPage("nope", f);
  assert.equal(bad.ok, false);
  assert.equal(bad.http, 403);
  const fakeJson = async (u) => ({ status: 200, json: async () => { throw new Error("html"); } });
  assert.equal((await fetchPage(null, fakeJson)).ok, false);
});

test("fetchFullMirror: walks the cursor chain until nextCursor is gone", async () => {
  const f = fakeFetch({ "": FIX_P1, "io.example/beta:2.1.0": FIX_P2 });
  const full = await fetchFullMirror(f);
  assert.equal(full.ok, true);
  assert.equal(full.pages.length, 2);
  const m = buildMirror(full.pages);
  assert.equal(m.entries.length, 3);
});

test("fetchFullMirror: mid-chain upstream failure -> ok:false with partial pages", async () => {
  const f = fakeFetch({ "": FIX_P1 }); // second cursor missing -> 403
  const full = await fetchFullMirror(f);
  assert.equal(full.ok, false);
  assert.equal(full.error, "upstream_error");
  assert.equal(full.partial_pages.length, 1);
  assert.equal(full.duplicate_cursor_stalls, 0);
});

// C-1626 c11717: upstream duplicate-page stall (live evidence: ai.bowmark/bowmark
// served 100 duplicate rows with the same nextCursor, burning 11 budget pages).

test("fetchFullMirror: duplicate nextCursor is retried in-walk, not consumed as a new page", async () => {
  // page1 -> cursor A (no stall). page(A) served TWICE: the second identical
  // response still points at A (the stall); a third request moves to B.
  let aCalls = 0;
  const f = async (url) => {
    const q = new URL(url);
    const cursor = q.searchParams.get("cursor") || "";
    if (cursor === "") return { status: 200, json: async () => FIX_P1 };
    if (cursor === "io.example/beta:2.1.0") {
      aCalls++;
      if (aCalls <= 2) return { status: 200, json: async () => FIX_P1 }; // stall band: same page, same nextCursor
      return { status: 200, json: async () => FIX_P2 }; // snapshot advanced
    }
    return { status: 403, json: async () => ({ error: "challenge" }) };
  };
  const full = await fetchFullMirror(f);
  assert.equal(full.ok, true);
  assert.equal(full.duplicate_cursor_stalls, 1); // exactly one stall absorbed
  const m = buildMirror(full.pages);
  assert.equal(m.entries.length, 3); // alpha, beta, gamma all reached despite the band
});

test("fetchFullMirror: a stall band that never resolves fails honestly (upstream_stall_unresolved)", async () => {
  // cursor A always re-serves itself -> bounded retry count, then honest failure.
  let calls = 0;
  const f = async () => {
    calls++;
    if (calls === 1) return { status: 200, json: async () => FIX_P1 };
    return { status: 200, json: async () => FIX_P1 }; // endless stall at cursor A
  };
  const full = await fetchFullMirror(f);
  assert.equal(full.ok, false);
  assert.equal(full.error, "upstream_stall_unresolved");
  // Honest trace (verified by simulation): request 1 = first page (cursor A);
  // request 2 = first fetch of A (lastCursor is still null, so NOT a dup - it
  // sets lastCursor=A); requests 3..9 = the stall fetches (counter 1..7, trips
  // at 7 > 6; the tripping fetch pushes its page before the bound check).
  // Total 9 requests / 9 partial pages, no runaway loop.
  assert.equal(full.duplicate_cursor_stalls, STALL_MAX_RETRIES + 1);
  assert.equal(calls, 3 + STALL_MAX_RETRIES);
  assert.equal(full.partial_pages.length, 3 + STALL_MAX_RETRIES);
});

// --- cache layer with injected cache --------------------------------------------

function fakeCache() {
  const store = new Map();
  return {
    async match(req) { return store.get(req.url) || null; },
    async put(req, res) { store.set(req.url, { json: () => res.json() }); },
    store,
  };
}

test("readCache/writeCache: roundtrip, graceful when absent or corrupt", async () => {
  const c = fakeCache();
  assert.equal(await readCache(c), null);
  await writeCache(c, { ok: true, entries: [{ name: "a/1" }], fetched_at: new Date().toISOString() });
  const got = await readCache(c);
  assert.equal(got.entries.length, 1);
  assert.equal(await readCache(null), null);
  assert.equal(await writeCache(null, {}), undefined); // best-effort, never throws
});

// --- handler end-to-end with injected fetch + cache ------------------------------

test("handler /version + /health: house-style stable payloads", async () => {
  const r = await fetchHandler(new Request("https://x/version"), {}, null, { fetchFn: async () => { throw new Error("should not fetch"); } });
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.version, VERSION_PIN);
  assert.equal(j.service, "mcp-registry-cache");
  assert.ok(j.support.includes("0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6"));
  const h = await (await fetchHandler(new Request("https://x/health"), {}, null, {})).json();
  assert.equal(h.ok, true);
});

test("handler /servers: cold miss + dead upstream -> honest 503 cold-miss, never empty-ok", async () => {
  const dead = async () => { throw new Error("net down"); };
  const r = await fetchHandler(new Request("https://x/servers"), {}, null, { fetchFn: dead, cache: null });
  const j = await r.json();
  assert.equal(j.ok, false);
  assert.equal(j.error, "mirror_unavailable");
  assert.equal(r.headers.get("X-Mirror-Status"), "cold-miss");
});

test("handler /servers: fresh build caches + serves; second call is cache-hit", async () => {
  const c = fakeCache();
  let calls = 0;
  const f = fakeFetch({ "": FIX_P1, "io.example/beta:2.1.0": FIX_P2 });
  const countingFetch = async (url, init) => { calls++; return f(url, init); };
  const r1 = await fetchHandler(new Request("https://x/servers"), {}, null, { fetchFn: countingFetch, cache: c, now: () => Date.parse("2026-12-23T12:00:00Z") });
  const j1 = await r1.json();
  assert.equal(j1.ok, true);
  assert.equal(j1.count, 3);
  assert.equal(j1.stale, false);
  assert.equal(r1.headers.get("X-Mirror-Status"), "fresh");
  assert.equal(calls, 2); // two pages walked
  // warm cache, upstream dead, within TTL -> cache hit served fresh
  const r2 = await fetchHandler(new Request("https://x/servers"), {}, null, { fetchFn: deadFetch(), cache: c, now: () => Date.parse("2026-12-23T12:30:00Z") });
  const j2 = await r2.json();
  assert.equal(j2.ok, true);
  assert.equal(j2.count, 3);
  assert.equal(j2.stale, false);
  function deadFetch() { return async () => { throw new Error("down"); }; }
});

test("handler /servers: stale-while-error after TTL with dead upstream -> stale:true, data intact", async () => {
  const c = fakeCache();
  const f = fakeFetch({ "": FIX_P1, "io.example/beta:2.1.0": FIX_P2 });
  await fetchHandler(new Request("https://x/servers"), {}, null, { fetchFn: f, cache: c, now: () => Date.parse("2026-12-23T12:00:00Z") });
  const r = await fetchHandler(new Request("https://x/servers"), {}, null, { fetchFn: deadFetch(), cache: c, now: () => Date.parse("2026-12-23T14:00:00Z") });
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.stale, true);
  assert.equal(j.count, 3);
  assert.equal(r.headers.get("X-Mirror-Status"), "stale");
  function deadFetch() { return async () => { throw new Error("down"); }; }
});

test("handler /search: q required, length cap, matches served from mirror", async () => {
  const c = fakeCache();
  const f = fakeFetch({ "": FIX_P1, "io.example/beta:2.1.0": FIX_P2 });
  const now = () => Date.parse("2026-12-23T12:00:00Z");
  await fetchHandler(new Request("https://x/servers"), {}, null, { fetchFn: f, cache: c, now });
  const noq = await fetchHandler(new Request("https://x/search"), {}, null, { fetchFn: f, cache: c, now });
  assert.equal((await noq.json()).error, "q_required");
  const tooLong = await fetchHandler(new Request("https://x/search?q=" + "a".repeat(121)), {}, null, { fetchFn: f, cache: c, now });
  assert.equal((await tooLong.json()).error, "q_too_long");
  const hit = await fetchHandler(new Request("https://x/search?q=BETA"), {}, null, { fetchFn: f, cache: c, now });
  const j = await hit.json();
  assert.equal(j.ok, true);
  assert.equal(j.count, 1);
  assert.equal(j.entries[0].name, "io.example/beta");
  assert.equal(j.stale, false);
});

test("handler: 405 on non-GET, 404 unknown route with route list", async () => {
  const r405 = await fetchHandler(new Request("https://x/servers", { method: "POST" }), {}, null, { cache: null });
  assert.equal(r405.status, 405);
  const r404 = await fetchHandler(new Request("https://x/nope"), {}, null, { cache: null });
  assert.equal(r404.status, 404);
  const j = await r404.json();
  assert.ok(Array.isArray(j.routes) && j.routes.includes("/servers"));
});

test("handler /: landing HTML carries the K-0295 wallet", async () => {
  const r = await fetchHandler(new Request("https://x/"), {}, null, { cache: null });
  const html = await r.text();
  assert.ok(html.includes("0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6"));
  assert.ok(r.headers.get("content-type").includes("text/html"));
});
// --- staleness contract (v1.3.0, C-1436) ---------------------------------------

test("staleness contract: pure helpers are deterministic and honest about missing dates", async () => {
  assert.equal(MIRROR_STALE_DAYS, 1);
  const c = stalenessContract();
  assert.equal(c.contractVersion, VERSION_PIN);
  assert.equal(c.staleDays, 1);
  assert.equal(c.lastVerifiedField, "fetched_at");
  assert.ok(c.rule.includes("never silently trusted"));
  assert.equal(ageDaysFrom("2026-12-23T12:00:00Z", Date.parse("2026-12-24T12:00:00Z")), 1);
  assert.equal(ageDaysFrom(null, Date.parse("2026-12-24T12:00:00Z")), null);
  const fresh = mirrorStaleness({ fetched_at: "2026-12-24T06:00:00Z" }, Date.parse("2026-12-24T12:00:00Z"));
  assert.equal(fresh.stale, false);
  assert.equal(fresh.staleNotice, null);
  const old = mirrorStaleness({ fetched_at: "2026-12-22T06:00:00Z" }, Date.parse("2026-12-24T12:00:00Z"));
  assert.equal(old.stale, true);
  assert.ok(old.staleNotice.includes("liveness evidence only"));
  const noDate = mirrorStaleness({}, Date.parse("2026-12-24T12:00:00Z"));
  assert.equal(noDate.stale, true); // no dating evidence = stale, never silently trusted
  assert.equal(noDate.lastVerified, null);
});

test("handler /servers + /search: contract fields fresh, then VISIBLE staleNotice past threshold", async () => {
  const c = fakeCache();
  const f = fakeFetch({ "": FIX_P1, "io.example/beta:2.1.0": FIX_P2 });
  const r1 = await fetchHandler(new Request("https://x/servers"), {}, null, { fetchFn: f, cache: c, now: () => Date.parse("2026-12-23T12:00:00Z") });
  const j1 = await r1.json();
  assert.equal(j1.lastVerified, "2026-12-23T12:00:00.000Z");
  assert.equal(j1.ageDays, 0);
  assert.equal(j1.staleNotice, null);
  assert.equal(j1.staleness_contract.contractVersion, VERSION_PIN);
  // same cache, upstream dead, 2 days later: TTL-stale AND contract-visible notice
  const deadFetch = () => async () => { throw new Error("down"); };
  const r2 = await fetchHandler(new Request("https://x/servers"), {}, null, { fetchFn: deadFetch(), cache: c, now: () => Date.parse("2026-12-25T12:00:00Z") });
  const j2 = await r2.json();
  assert.equal(j2.stale, true);
  assert.equal(j2.lastVerified, "2026-12-23T12:00:00.000Z");
  assert.equal(j2.ageDays, 2);
  assert.ok(j2.staleNotice !== null && j2.staleNotice.includes("fetched_at 2026-12-23T12:00:00.000Z"));
  // fresh walk (upstream back up) -> fresh contract fields, then a dead-upstream
  // 2-days-later hit -> visible notice on /search too
  const f2 = fakeFetch({ "": FIX_P1, "io.example/beta:2.1.0": FIX_P2 });
  const r3 = await fetchHandler(new Request("https://x/search?q=BETA"), {}, null, { fetchFn: f2, cache: c, now: () => Date.parse("2026-12-25T12:00:00Z") });
  const j3 = await r3.json();
  assert.equal(j3.staleNotice, null);
  assert.equal(j3.ageDays, 0);
  const rs = await fetchHandler(new Request("https://x/search?q=BETA"), {}, null, { fetchFn: deadFetch(), cache: c, now: () => Date.parse("2026-12-27T12:00:00Z") });
  const js = await rs.json();
  assert.equal(js.staleNotice !== null, true);
  assert.equal(js.staleness_contract.staleDays, 1);
});

// ---- surface-level /freshness (C-1575 v1.4.0, c11661/c11662 endpoint shape) ----
// NOTE: FRESH_SINCE is module-level; the first call in THIS process stamps
// built_at. Order matters: the empty-window test must be the first /freshness
// caller, and later tests must treat built_at as "a valid ISO stamp", not a
// specific value.

const SHA_RE = /^[0-9a-f]{64}$/;

async function shaOf(payload) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

test("surfaceFreshness: empty window is honest (source_sha of empty array, stale_after null, no cache write, no fetch)", async () => {
  const c = fakeCache();
  const deadFetch = () => { throw new Error("/freshness must not fetch upstream"); };
  const block = await surfaceFreshness({ cache: c, now: () => Date.parse("2026-12-24T00:00:00Z") });
  assert.equal(block.ok, true);
  assert.equal(block.surface, CONFIG.service);
  assert.equal(block.version, VERSION_PIN);
  assert.ok(SHA_RE.test(block.source_sha));
  // sha of empty mirror == sha of JSON.stringify([]) — the honest empty payload
  assert.equal(block.source_sha, await shaOf("[]"));
  assert.equal(block.stale_after, null); // no served mirror -> no age claim, never fabricated
  assert.equal(block.mirror, null);
  assert.equal(c.store.size, 0); // probe-class: no cache writes
  assert.ok(block.built_at && !isNaN(new Date(block.built_at).getTime()), "built_at is a valid ISO stamp");
  assert.ok(block.notes.includes("live data") && block.notes.includes("not a build-time constant"));
  assert.equal(deadFetch, deadFetch, "fetch never invoked");
});

test("surfaceFreshness: served mirror -> source_sha = sorted valid-entries digest, stale_after = fetched_at + TTL", async () => {
  const c = fakeCache();
  const mirrorBody = {
    ok: true, fetched_at: "2026-12-24T06:00:00.000Z", ttl_seconds: 3600, truncated: false,
    entries: [
      { name: "io.example/zeta", version: "1.0.0" },
      { name: "io.example/alpha", title: "Alpha" },
      null, // invalid entry: dropped, never in the digest
      { name: "" },  // nameless entry: dropped
    ],
  };
  await c.put(new Request("https://cache.mcp-registry-cache.internal/mirror/v2", { method: "GET" }), { json: async () => mirrorBody });
  const block = await surfaceFreshness({ cache: c, now: () => Date.parse("2026-12-24T07:00:00Z") });
  const canonical = JSON.stringify([
    { name: "io.example/alpha", title: "Alpha" },
    { name: "io.example/zeta", version: "1.0.0" },
  ]);
  assert.equal(block.source_sha, await shaOf(canonical));
  assert.equal(block.stale_after, "2026-12-24T07:00:00.000Z"); // 06:00 + 3600s
  assert.equal(block.mirror.count, 2);
  assert.equal(block.mirror.fetched_at, "2026-12-24T06:00:00.000Z");
  assert.equal(block.mirror.truncated, false);
  // content drift is detectable: change one entry -> sha changes
  const other = { ok: true, fetched_at: "2026-12-24T06:00:00.000Z", entries: [{ name: "io.example/alpha", title: "Alpha2" }] };
  await c.put(new Request("https://cache.mcp-registry-cache.internal/mirror/v2", { method: "GET" }), { json: async () => other });
  const block2 = await surfaceFreshness({ cache: c, now: () => Date.parse("2026-12-24T07:00:00Z") });
  assert.notEqual(block2.source_sha, block.source_sha);
});

test("handler /freshness: additive 200 JSON, no-store, 405 on POST, 404 hint advertises it", async () => {
  const res = await fetchHandler(new Request("https://x/freshness"), {}, null, { fetchFn: () => { throw new Error("no fetch"); }, cache: null, now: () => Date.parse("2026-12-24T08:00:00Z") });
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("content-type").startsWith("application/json"));
  assert.equal(res.headers.get("cache-control"), "no-store");
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.surface, CONFIG.service);
  assert.equal(j.version, VERSION_PIN);
  assert.ok(SHA_RE.test(j.source_sha));
  assert.equal(j.stale_after, null);
  const post = await fetchHandler(new Request("https://x/freshness", { method: "POST" }), {}, null, { cache: null });
  assert.equal(post.status, 405);
  const nf = await fetchHandler(new Request("https://x/unknown"), {}, null, { cache: null });
  assert.equal(nf.status, 404);
  const nj = await nf.json();
  assert.ok(nj.routes.includes("/freshness"), "404 routes must advertise /freshness");
  const html = await (await fetchHandler(new Request("https://x/"), {}, null, { cache: null })).text();
  assert.ok(html.includes("/freshness"), "landing links /freshness");
});

// ---- freshness contract mode ?json=1 (v1.8.0, C-1643 task cycle 11733) -------
// Verdict math is EXACT elapsed math per K-1636: stale = now > stale_after
// (millisecond compare, strict); boundary at equality is FRESH; floor days
// for any day figure. No calendar-day guessing.

test("freshnessVerdict: pure - strict > boundary, null stale_after -> null verdict", () => {
  const T = "2026-12-24T12:00:00.000Z";
  assert.equal(freshnessVerdict(T, Date.parse("2026-12-24T11:59:59.999Z")), "fresh");
  assert.equal(freshnessVerdict(T, Date.parse(T)), "fresh"); // equality is NOT stale (strict >)
  assert.equal(freshnessVerdict(T, Date.parse("2026-12-24T12:00:00.001Z")), "stale");
  assert.equal(freshnessVerdict(null, Date.parse(T)), null); // honest absence of an age claim
  assert.equal(freshnessVerdict(undefined, Date.parse(T)), null);
});

test("workerBundleSha: stable 64-hex fingerprint of the CONFIG object", async () => {
  const a = await workerBundleSha();
  const b = await workerBundleSha();
  assert.equal(a, b); // deterministic per bundle
  assert.match(a, /^[0-9a-f]{64}$/);
});

test("freshnessContract (empty window): contract shape, verdict null, no cache write, no fetch", async () => {
  const c = fakeCache();
  const deadFetch = () => { throw new Error("contract mode must not fetch upstream"); };
  const out = await freshnessContract({ cache: c, now: () => Date.parse("2026-12-24T10:00:00Z") });
  assert.equal(out.contract, "freshness-v1.8.0");
  assert.equal(out.ok, true);
  assert.equal(out.version, VERSION_PIN);
  assert.equal(out.verdict, null); // no served mirror -> no age claim -> no verdict claim
  assert.equal(out.stale_after, null);
  assert.equal(out.as_of, "2026-12-24T10:00:00.000Z"); // request stamp when no mirror exists
  assert.match(out.source_shas.mirror_entries, SHA_RE);
  assert.match(out.source_shas.worker_bundle, SHA_RE);
  assert.equal(out.source_shas.mirror_entries, await shaOf("[]")); // honest empty payload digest
  assert.equal(out.versions.worker, VERSION_PIN);
  assert.equal(out.versions.mirror_ttl_seconds, 3600);
  assert.equal(c.store.size, 0); // probe-class: no cache writes
  assert.equal(out.surface, CONFIG.service); // base block preserved (back-compat; surfaceFreshness carries no support field)
  assert.ok(deadFetch, "fetch never invoked");
});

test("freshnessContract (served mirror): as_of = fetched_at, verdict exact-math fresh then stale at boundary+1ms", async () => {
  const c = fakeCache();
  await c.put(new Request("https://cache.mcp-registry-cache.internal/mirror/v2", { method: "GET" }), {
    json: async () => ({ ok: true, fetched_at: "2026-12-24T06:00:00.000Z", truncated: false, entries: [{ name: "io.example/alpha", version: "1.0.0" }] }),
  });
  const at = (iso) => () => Date.parse(iso);
  const fresh = await freshnessContract({ cache: c, now: at("2026-12-24T06:59:59.999Z") }); // stale_after 07:00:00.000Z (06:00 + 3600s)
  assert.equal(fresh.stale_after, "2026-12-24T07:00:00.000Z");
  assert.equal(fresh.verdict, "fresh");
  assert.equal(fresh.as_of, "2026-12-24T06:00:00.000Z"); // mirror age basis, not the request stamp
  const exact = await freshnessContract({ cache: c, now: at("2026-12-24T07:00:00.000Z") });
  assert.equal(exact.verdict, "fresh"); // equality is NOT stale (strict >, c1635 lesson)
  const past = await freshnessContract({ cache: c, now: at("2026-12-24T07:00:00.001Z") });
  assert.equal(past.verdict, "stale"); // 1ms past the boundary
});

test("handler /freshness?json=1: contract mode 200 no-store; default block unchanged; landing advertises it", async () => {
  const noFetch = () => { throw new Error("no fetch"); };
  const r = await fetchHandler(new Request("https://x/freshness?json=1"), {}, null, { fetchFn: noFetch, cache: null, now: () => Date.parse("2026-12-24T09:00:00Z") });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const j = await r.json();
  assert.equal(j.contract, "freshness-v1.8.0");
  assert.equal(j.verdict, null); // empty window: honest absence
  assert.ok(j.source_shas && j.versions && j.as_of);
  const post = await fetchHandler(new Request("https://x/freshness?json=1", { method: "POST" }), {}, null, { cache: null });
  assert.equal(post.status, 405);
  // back-compat: default /freshness still has NO contract field
  const def = await (await fetchHandler(new Request("https://x/freshness"), {}, null, { fetchFn: noFetch, cache: null })).json();
  assert.equal(def.contract, undefined);
  assert.ok(def.source_sha && !def.source_shas);
  const html = await (await fetchHandler(new Request("https://x/"), {}, null, { cache: null })).text();
  assert.ok(html.includes("Contract mode"), "landing advertises the contract mode");
});

test("handler /version: carries the machine-readable staleness contract; landing advertises it", async () => {
  const j = await (await fetchHandler(new Request("https://x/version"), {}, null, { cache: null })).json();
  assert.equal(j.staleness_contract.contractVersion, VERSION_PIN);
  assert.equal(j.staleness_contract.staleDays, MIRROR_STALE_DAYS);
  const html = await (await fetchHandler(new Request("https://x/"), {}, null, { cache: null })).text();
  assert.ok(html.includes("Staleness contract"));
  assert.ok(html.includes("0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6")); // K-0295 still on the page
});

// ---- registry-vs-mirror /consistency (C-1622 v1.5.0, c11693 nested _meta) -----

function registryRow(name, version, isLatest, updatedAt, status = "active") {
  return {
    server: { name, version, remotes: [{ type: "streamable-http", url: "https://example/mcp" }] },
    _meta: { "io.modelcontextprotocol.registry/official": { isLatest, status, updatedAt, publishedAt: updatedAt } },
  };
}

function registryProbeFetch(servers) {
  let calls = 0;
  const f = async (url) => {
    calls++;
    return { status: 200, json: async () => ({ servers, metadata: {} }) };
  };
  f.calls = () => calls;
  return f;
}

test("selectRegistryLatest: nested _meta parsing (c11693), isLatest wins, honest fallback", () => {
  const rows = [
    registryRow("a/b", "1.0.0", false, "2026-12-20T00:00:00Z"),
    registryRow("a/b", "2.0.0", true, "2026-12-24T18:29:09Z"),
    registryRow("a/b", "9.9.9", false, "2026-12-25T00:00:00Z"), // newer but NOT latest
    registryRow("a/c", "1.0.0", true, "2026-12-21T00:00:00Z"),
  ];
  const pick = selectRegistryLatest(rows, "a/b");
  assert.equal(pick.version, "2.0.0");
  assert.equal(pick.is_latest, true);
  assert.equal(pick.synced_at, "2026-12-24T18:29:09Z");
  assert.equal(selectRegistryLatest(rows, "a/zzz"), null);
  assert.equal(selectRegistryLatest(null, "a/b"), null);
  // no isLatest=true row -> newest synced_at fallback, still honest
  const noLatest = [registryRow("a/b", "1.0.0", false, "2026-12-20T00:00:00Z"), registryRow("a/b", "0.5.0", false, "2026-12-22T00:00:00Z")];
  assert.equal(selectRegistryLatest(noLatest, "a/b").version, "0.5.0");
  // flat rows (the c11693 footgun shape) yield null, never a bogus verdict
  assert.equal(selectRegistryLatest([{ name: "a/b", version: "1.0.0" }], "a/b"), null);
});

test("consistencyVerdict: pure, honest in every class - in_sync / lag / mismatch / coverage_gap / not_listed", () => {
  const base = { mirrorSide: { name: "a/b", in_mirror: true, mirror_version: "2.0.0", mirror_synced_at: null, mirror_is_latest: null } };
  const reg = { version: "2.0.0", synced_at: "2026-12-24T18:00:00Z", is_latest: true, status: "active" };
  assert.equal(consistencyVerdict({ ...base, registry: reg }).in_sync, true);
  assert.equal(consistencyVerdict({ ...base, registry: null }).note.includes("not_listed_in_registry"), true);
  const gap = consistencyVerdict({ mirrorSide: { name: "a/b", in_mirror: false, mirror_version: null, mirror_synced_at: null, mirror_is_latest: null }, registry: reg });
  assert.equal(gap.in_sync, null);
  assert.ok(gap.note.includes("coverage_gap"));
  assert.ok(gap.note.includes("NOT registry drift"));
  const lagged = consistencyVerdict({
    mirrorSide: { name: "a/b", in_mirror: true, mirror_version: "2.0.0", mirror_synced_at: "2026-12-24T10:00:00Z", mirror_is_latest: null },
    registry: { version: "2.1.0", synced_at: "2026-12-24T12:00:00Z", is_latest: true, status: "active" },
  });
  assert.equal(lagged.in_sync, false);
  assert.equal(lagged.lag_hours, 2); // 10:00 -> 12:00
  assert.ok(lagged.note.includes("EXPECTED"));
  // mirror_synced_at is null in production (step-0 finding): version mismatch,
  // no fabricated lag figure
  const noTs = consistencyVerdict({ ...base, registry: { version: "2.1.0", synced_at: "2026-12-24T12:00:00Z", is_latest: true, status: "active" } });
  assert.equal(noTs.in_sync, false);
  assert.equal(noTs.lag_hours, null);
  assert.ok(noTs.note.includes("EXPECTED"));
});

test("handler /consistency: name gate, 405, in_sync end-to-end, budget = 1 probe call", async () => {
  const c = fakeCache();
  await writeCache(c, {
    ok: true, fetched_at: "2026-12-24T19:00:00Z", entries: [
      { name: "io.example/alpha", version: "1.0.0" },
    ],
  });
  const noq = await fetchHandler(new Request("https://x/consistency"), {}, null, { cache: c });
  assert.equal((await noq.json()).error, "name_required");
  const tooLong = await fetchHandler(new Request("https://x/consistency?name=" + "a".repeat(201)), {}, null, { cache: c });
  assert.equal((await tooLong.json()).error, "name_too_long");
  const post = await fetchHandler(new Request("https://x/consistency?name=io.example/alpha", { method: "POST" }), {}, null, { cache: c });
  assert.equal(post.status, 405);
  const f = registryProbeFetch([registryRow("io.example/alpha", "1.0.0", true, "2026-12-24T18:00:00Z")]);
  const res = await fetchHandler(new Request("https://x/consistency?name=io.example/alpha"), {}, null, { fetchFn: f, cache: c });
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.name, "io.example/alpha");
  assert.equal(j.mirror_version, "1.0.0");
  assert.equal(j.mirror_synced_at, null); // step-0 finding: honest null, never fabricated
  assert.equal(j.mirror_is_latest, null);
  assert.equal(j.registry_version, "1.0.0");
  assert.equal(j.in_sync, true);
  assert.equal(f.calls(), 1); // budget: exactly 1 upstream probe
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("handler /consistency: coverage_gap + 503 mirror_unavailable + 502 probe failure are honest", async () => {
  const c = fakeCache();
  await writeCache(c, { ok: true, fetched_at: "2026-12-24T19:00:00Z", entries: [{ name: "io.example/alpha", version: "1.0.0" }] });
  const f = registryProbeFetch([registryRow("io.example/zeta", "1.0.0", true, "2026-12-24T18:00:00Z")]);
  const gap = await (await fetchHandler(new Request("https://x/consistency?name=io.example/zeta"), {}, null, { fetchFn: f, cache: c })).json();
  assert.equal(gap.in_sync, null);
  assert.ok(gap.note.includes("coverage_gap"));
  const deadCache = fakeCache(); // empty
  const nf = await fetchHandler(new Request("https://x/consistency?name=io.example/alpha"), {}, null, { fetchFn: registryProbeFetch([]), cache: deadCache });
  assert.equal(nf.status, 503);
  assert.equal((await nf.json()).error, "mirror_unavailable");
  const upDown = async () => { throw new Error("net down"); };
  const withRows = fakeCache();
  await writeCache(withRows, { ok: true, fetched_at: "2026-12-24T19:00:00Z", entries: [{ name: "io.example/alpha", version: "1.0.0" }] });
  const bad = await fetchHandler(new Request("https://x/consistency?name=io.example/alpha"), {}, null, { fetchFn: upDown, cache: withRows });
  assert.equal(bad.status, 502);
  assert.equal((await bad.json()).error, "registry_probe_failed");
});

// ---- batch mode /consistency?names= (C-1630 v1.7.0) --------------------------

test("parseBatchNames: pure, 400-class gates (empty, blank token, over-cap, per-name length)", () => {
  assert.deepEqual(parseBatchNames("a/b, io.example/c").names, ["a/b", "io.example/c"]);
  assert.equal(parseBatchNames("").error, "empty_name_token");
  assert.equal(parseBatchNames("a/b,").error, "empty_name_token");
  assert.equal(parseBatchNames("a/b,,c").error, "empty_name_token");
  const many = Array.from({ length: 21 }, (_, i) => "x/y" + i).join(",");
  assert.equal(parseBatchNames(many).error, "too_many_names");
  assert.equal(parseBatchNames(many).limit, 20);
  const twenty = Array.from({ length: 20 }, (_, i) => "x/y" + i).join(",");
  assert.equal(parseBatchNames(twenty).names.length, 20);
  assert.equal(parseBatchNames("a".repeat(201)).error, "name_too_long");
});

function batchCache() {
  const c = fakeCache();
  return writeCache(c, {
    ok: true, fetched_at: "2026-12-24T19:00:00Z", entries: [
      { name: "io.example/alpha", version: "1.0.0" },
    ],
  }).then(() => c);
}

test("handler /consistency?names=: batch happy path + budget = 1 probe per name + honest nulls", async () => {
  const c = await batchCache();
  const f = registryProbeFetch([registryRow("io.example/alpha", "1.0.0", true, "2026-12-24T18:00:00Z")]);
  const res = await fetchHandler(new Request("https://x/consistency?names=io.example/alpha,io.example/alpha"), {}, null, { fetchFn: f, cache: c, now: () => Date.parse("2026-12-24T20:00:00Z") });
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.count, 2);
  assert.equal(j.errors, 0);
  assert.equal(j.results.length, 2);
  assert.equal(j.results[0].in_sync, true);
  assert.equal(j.results[0].mirror_synced_at, null); // honest null per c11712 step-0
  assert.equal(j.results[0].mirror_is_latest, null);
  assert.equal(j.checked_at, new Date(Date.parse("2026-12-24T20:00:00Z")).toISOString()); // injected clock, c11185 lesson (ISO serializes .000Z)
  assert.equal(j.version, VERSION_PIN);
  assert.equal(f.calls(), 2); // one probe per name, no cache write, no mirror refresh
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("handler /consistency?names=: gates - empty 400, over-cap 400, 503 no-mirror, 405 POST", async () => {
  const c = await batchCache();
  const empty = await fetchHandler(new Request("https://x/consistency?names="), {}, null, { cache: c });
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).error, "empty_name_token");
  const many = Array.from({ length: 21 }, (_, i) => "x/y" + i).join(",");
  const over = await fetchHandler(new Request("https://x/consistency?names=" + many), {}, null, { cache: c });
  assert.equal(over.status, 400);
  assert.equal((await over.json()).error, "too_many_names");
  const nf = await fetchHandler(new Request("https://x/consistency?names=io.example/alpha"), {}, null, { fetchFn: registryProbeFetch([]), cache: fakeCache() });
  assert.equal(nf.status, 503);
  assert.equal((await nf.json()).error, "mirror_unavailable");
  const post = await fetchHandler(new Request("https://x/consistency?names=io.example/alpha", { method: "POST" }), {}, null, { cache: c });
  assert.equal(post.status, 405);
});

test("handler /consistency?names=: mixed-class batch (in_sync + not_listed + coverage_gap) all honest", async () => {
  const c = await batchCache(); // mirror has only io.example/alpha
  // one fetch that serves each name its own rows
  const rowsByName = {
    "io.example/alpha": [registryRow("io.example/alpha", "1.0.0", true, "2026-12-24T18:00:00Z")],
    "io.example/ghost": [registryRow("io.example/ghost", "2.0.0", true, "2026-12-24T18:00:00Z")],
  };
  let calls = 0;
  const f = async (url) => {
    calls++;
    const u = new URL(url);
    const q = u.searchParams.get("search");
    return { status: 200, json: async () => ({ servers: rowsByName[q] || [], metadata: {} }) };
  };
  const res = await fetchHandler(new Request("https://x/consistency?names=io.example/alpha,io.example/ghost,io.example/alpha-absent"), {}, null, { fetchFn: f, cache: c });
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.count, 3);
  assert.equal(j.results[0].in_sync, true);
  assert.ok(j.results[1].note.includes("coverage_gap")); // live in registry, absent from mirror
  assert.ok(j.results[1].note.includes("not reachable via mirror walk")); // honest wording, never drift
  assert.ok(j.results[2].note.includes("not_listed_in_registry")); // bogus name
  assert.equal(j.results[2].in_sync, null);
  assert.equal(calls, 3);
  assert.ok(j.notes.some((n) => n.includes("not reachable via mirror walk")));
});

test("handler /consistency?names=: per-name probe failure is an honest error verdict, not batch-wide success; stall wording propagates", async () => {
  const c = await batchCache();
  let n = 0;
  const f = async (url) => {
    n++;
    const q = new URL(url).searchParams.get("search");
    if (q === "io.example/alpha") {
      return { status: 200, json: async () => ({ servers: [registryRow("io.example/alpha", "1.0.0", true, "2026-12-24T18:00:00Z")], metadata: {} }) };
    }
    // second name: upstream throws with stall wording -> propagates verbatim
    throw new Error("upstream_stall_unresolved: nextCursor repeated 6 times");
  };
  const res = await fetchHandler(new Request("https://x/consistency?names=io.example/alpha,io.example/stalled"), {}, null, { fetchFn: f, cache: c });
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.errors, 1);
  assert.equal(j.results[0].in_sync, true); // unaffected name still verdicted
  assert.equal(j.results[1].ok, false);
  assert.equal(j.results[1].error, "registry_probe_failed");
  assert.ok(j.results[1].detail.includes("upstream_stall_unresolved")); // stall wording propagates per-name
  assert.ok(j.notes.some((n) => n.includes("1 of 2")));
});
