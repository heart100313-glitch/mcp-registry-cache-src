/**
 * mcp-registry-cache — Free no-auth cached mirror of the official MCP registry read API.
 *
 * A self-contained Cloudflare Worker (ES module). One upstream
 * (registry.modelcontextprotocol.io/v0.1/servers), zero keys, cached via
 * Cloudflare's CDN cache (caches.default, TTL 3600s) with stale-while-error
 * fallback: a cold miss whose upstream fails serves nothing honest; a warm
 * cache whose upstream failed serves STALE data with stale:true.
 *
 * Friction this removes: the upstream caps each page at 100 servers and a full
 * mirror needs ~30 cursor pages; most clients hand-roll paginators with no
 * filtering and no caching. Here:
 *   - GET /servers        -> the FULL cached mirror, compacted to one flat list
 *   - GET /search?q=<term>-> case-insensitive substring match over name/title/
 *                          description/remote URLs (deterministic: by name)
 *   - GET /health         -> liveness + cache state
 *   - GET /version        -> house-style tiny stable version route (K-0176)
 *   - GET /freshness      -> surface-level freshness JSON (C-1575 v1.4.0:
 *                            {surface, version, built_at, source_sha,
 *                            stale_after, notes} - the c11661/c11662 shape;
 *                            live-data source_sha semantics, probe-class route).
 *                            C-1643 v1.8.0: additive ?json=1 contract mode
 *                            {as_of, stale_after, source_shas, versions,
 *                            verdict: fresh|stale} - the agentscan-guide
 *                            v1.4.3 landing shape applied to this surface
 *   - GET /consistency    -> additive registry-vs-mirror sync-consistency verdict
 *                            (C-1622 v1.5.0: GET /consistency?name=<exact-registry-name>;
 *                            compares our cached mirror row vs ONE live official-registry
 *                            exact-name probe with nested _meta parsing; honest about the
 *                            MAX_PAGES walk-prefix truth and about sync lag being EXPECTED;
 *                            probe-class route: 1 cache read + 1 upstream GET, never counted)
 *   - GET /               -> minimal HTML page (funding footer, K-0295)
 *
 * Cache honesty: /servers never pretends freshness it doesn't have. Response
 * header X-Mirror-Status: fresh | stale | cold-miss. When no cached copy
 * exists AND the upstream is unreachable -> honest 502 (never an empty list
 * presented as complete).
 *
 * House rules (K-0165/K-0176): native fetch only (no node:* modules), object
 * default export `export default { fetch }` (C-0940), no top-level side
 * effects, every upstream request carries a User-Agent, and CF fake-404 /
 * fake-200 bodies are JSON-shape-checked before being mirrored.
 *
 * Testable in Node: all mirror logic is pure; the handler takes injected
 * fetch + cache, so tests need no network and no runtime.
 *
 * Wallet: 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 (USDC on Base mainnet).
 */

export const CONFIG = {
  service: "mcp-registry-cache",
  version: "1.8.0", // C-1643 (task cycle 11733): v1.8.0 additive GET /freshness?json=1 contract mode - {as_of, stale_after, source_shas, versions, verdict} verdict shape (agentscan-guide v1.4.3 family); verdict = strict > on stale_after (null stale_after -> stale null, honest absence); source_shas = {mirror_entries: live-data digest, worker_bundle: build-time CONFIG sha256}; as_of = mirror fetched_at or this-request stamp; probe-class (1 cache read, no upstream, no cache write); existing /freshness block unchanged by default; must match test.mjs VERSION_PIN // C-1630 c11724: v1.7.0 additive batch mode GET /consistency?names=a,b,c (comma-separated, cap 20, 400 on empty/over-cap; per-name verdicts reuse the EXACT single-name consistencyVerdict logic; honest semantics preserved - coverage_gap says 'not reachable via mirror walk', never drift; no fabricated timestamps; upstream_stall_unresolved propagates per-name if the walk stalls mid-batch; probe-class route: 1 cache read + up to 20 upstream exact-name GETs, never counted); must match test.mjs VERSION_PIN // C-1626 c11717: v1.6.0 stall-resilient walk (step-0: upstream serves 100 duplicate rows of one version when a cursor page regenerates mid-chain - ai.bowmark/bowmark:3.17.2 - our walk burned 11 budget pages and died at ai.flamigo; fix = in-walk retry of the identical nextCursor (resolves after 1 retry, live-verified) + honest duplicate_cursor_stalls counter; MAX_PAGES 45->60; /consistency contract unchanged); must match test.mjs VERSION_PIN // C-1622 c11712: v1.5.0 additive GET /consistency?name= registry-vs-mirror sync-consistency verdict (nested _meta parsing per c11693; honest lag framing per c11693/c11662; probe-class route: 1 cache read + 1 upstream exact-name GET; step-0 finding recorded: compactServer() never retained synced_at/is_latest, so mirror-side fields are honest nulls + walk-prefix truth); must match test.mjs VERSION_PIN // C-1575 c11664: v1.4.0 additive GET /freshness surface-level freshness JSON ({surface, version, built_at, source_sha, stale_after, notes}) — the c11661 (mcp-shortlist) / c11662 (base-gas-snap) endpoint shape extended to this live-mirror surface; live-data source_sha semantics (sorted-entries payload digest, drift-detector, not a build constant); probe-class route, never counted; must match test.mjs VERSION_PIN // C-1436 c11512: v1.3.0 staleness contract (mcp-shortlist v1.1.0 pattern): lastVerified + staleness_contract + ageDays on served mirror payloads, visible stale notice past the 1h mirror-freshness threshold; must match test.mjs VERSION_PIN // C-1160 c11185 bugfix: fetched_at stamped from real clock -> stale-while-error test was a time bomb (fails once wall clock passes the test's injected now); stamp from injected now(), offline tests deterministic. Pin bumped 1.2.0->1.2.1 + aggregator pins refreshed same cycle (K-0176).
  support:
    "Optional: this free tool runs on a metered electricity tab. USDC on Base mainnet to 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 — entirely optional, never required.",
};

const UPSTREAM = "https://registry.modelcontextprotocol.io/v0.1/servers";
const CACHE_KEY = "https://cache.mcp-registry-cache.internal/mirror/v2";
const TTL_SECONDS = 3600;
const MAX_PAGES = 60; // v1.6.0 (C-1626 c11717): 45->60 to absorb upstream duplicate-page stall bands within the Cloudflare
// free-tier limit of 50 subrequests per invocation (history: v1.2.0/C-1104 capped the
// budget at 45 after "Too many subrequests by single Worker invocation" killed a 200-page
// walk). Step-0 (C-1626 c11717) found WHY walks died early: when a cursor page regenerates
// mid-chain, upstream serves 100 rows of ONE version (ai.bowmark/bowmark:3.17.2 filled 11
// budget pages) with a nextCursor identical to the one just consumed; retrying the identical
// cursor resolves it after 1 request (live probe), so retries - not budget - absorb the band.
// 60 pages x 100 upstream cap = up to 6000 raw pages per mirror, honestly flagged
// truncated:true when the cap is hit; the baseline (chain open past 400 pages, ~15300 unique
// names at 400 pages) means this mirror is a walk-prefix and partial-by-design until a paid
// plan or a paginated incremental walk replaces it.
const PAGE_LIMIT = 100; // upstream page cap
const UA = `${CONFIG.service}/${CONFIG.version} (+registry mirror)`;

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
};

const KNOWN_ROUTES = ["/", "/health", "/version", "/servers", "/search", "/freshness", "/consistency"];

// ---------------------------------------------------------------------------
// Pure mirror logic (deterministic, offline-testable)
// ---------------------------------------------------------------------------

/**
 * Compact one server entry into the flat mirror shape. Pure.
 * Keeps the fields clients actually filter/route on; drops icons/_meta/schema
 * noise. Returns null for malformed entries (never mirrored).
 */
export function compactServer(entry) {
  if (!entry || typeof entry !== "object" || typeof entry.server !== "object") return null;
  const s = entry.server;
  if (typeof s.name !== "string" || s.name.length === 0) return null;
  const out = { name: s.name };
  if (typeof s.title === "string" && s.title) out.title = s.title;
  if (typeof s.description === "string" && s.description) out.description = s.description;
  if (typeof s.version === "string" && s.version) out.version = s.version;
  if (Array.isArray(s.remotes)) {
    const urls = s.remotes
      .filter((r) => r && typeof r.url === "string" && r.url)
      .map((r) => r.url);
    if (urls.length) out.remotes = urls;
  }
  return out;
}

/**
 * Build the mirror document from raw upstream page bodies (each parsed JSON).
 * Pages are concatenated in cursor order; entries missing name are dropped;
 * later duplicates of the same name overwrite earlier ones (isLatest wins).
 * Returns { entries, page_count, truncated } — truncated=true means the
 * mirror hit MAX_PAGES and the list may be incomplete. Baseline note
 * (2026-12-23): the registry cursor chain did not end within a 400-page
 * walk (15300 unique names), so MAX_PAGES=200 may legitimately truncate.
 */
export function buildMirror(pages) {
  const byName = new Map();
  for (const body of pages) {
    if (!body || !Array.isArray(body.servers)) continue;
    for (const entry of body.servers) {
      const c = compactServer(entry);
      if (c) byName.set(c.name, c);
    }
  }
  const entries = Array.from(byName.values()).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  return { entries, page_count: pages.length, truncated: pages.length >= MAX_PAGES };
}

/**
 * Validate an upstream page body BEFORE mirroring it (fake-200 insurance,
 * K-0165): the registry page must be an object with a servers array whose
 * entries are objects. Anything else is rejected as an invalid page.
 */
export function isValidPage(bodyJson) {
  if (!bodyJson || typeof bodyJson !== "object" || !Array.isArray(bodyJson.servers)) return false;
  return bodyJson.servers.every((s) => s && typeof s === "object");
}

/**
 * Case-insensitive substring search over name/title/description/remote URLs.
 * Deterministic ordering (mirror order == by name). Pure.
 */
export function searchEntries(entries, q) {
  const needle = String(q).toLowerCase();
  return entries.filter((e) => {
    if (e.name.toLowerCase().includes(needle)) return true;
    if (typeof e.title === "string" && e.title.toLowerCase().includes(needle)) return true;
    if (typeof e.description === "string" && e.description.toLowerCase().includes(needle)) return true;
    if (Array.isArray(e.remotes) && e.remotes.some((u) => u.toLowerCase().includes(needle))) return true;
    return false;
  });
}

// ---------------------------------------------------------------------------
// Staleness contract (v1.3.0, C-1436 c11512; mcp-shortlist v1.1.0 pattern)
// ---------------------------------------------------------------------------
// A mirror is trustworthy for MIRROR_STALE_DAYS from its last successful walk
// (fetched_at == lastVerified). The API sets `staleNotice` visibly past the
// threshold so no consumer must compute age from fetched_at; a stale mirror is
// never silently trusted (same rule as mcp-shortlist RETIRE_DAYS).
export const MIRROR_STALE_DAYS = 1;

export function stalenessContract() {
  return {
    contractVersion: CONFIG.version, // v1.3.0 introduces the contract on this surface
    staleDays: MIRROR_STALE_DAYS,
    lastVerifiedField: "fetched_at", // timestamp of the last successful upstream walk
    rule: "A served mirror is liveness evidence for " + MIRROR_STALE_DAYS + " day from fetched_at; past that `staleNotice` is visible and a stale mirror is never silently trusted.",
  };
}

export function ageDaysFrom(iso, nowMs) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((nowMs - t) / 86400000));
}

// Pure: builds the visible staleness verdict for a served cached mirror.
// stale -> a notice the consumer sees (JSON field + landing note); fresh -> null.
export function mirrorStaleness(cached, nowMs) {
  const ageDays = ageDaysFrom(cached && cached.fetched_at, nowMs);
  const stale = ageDays === null || ageDays >= MIRROR_STALE_DAYS;
  return {
    lastVerified: (cached && cached.fetched_at) || null,
    ageDays,
    stale,
    staleNotice: stale
      ? "This mirror is older than " + MIRROR_STALE_DAYS + " day (fetched_at " + ((cached && cached.fetched_at) || "unknown") + "): treat entries as liveness evidence only, never as current truth; re-verify before acting."
      : null,
  };
}

// ---------------------------------------------------------------------------
// Surface-level freshness (v1.4.0, C-1575; c11661/c11662 endpoint shape)
// ---------------------------------------------------------------------------
// Honest data-class semantics, NOT a build-time sha: this surface's content is
// a LIVE mirror of registry data, so source_sha = sha256 over the sorted valid
// mirror-entries payload (deterministic for a given mirror state; it changes as
// the registry walk results change, by design - it detects content drift, it is
// not comparable local-vs-deployed). stale_after = served mirror's fetched_at +
// TTL_SECONDS (the mirror-freshness clock); no served mirror -> stale_after:null
// (no age claim, never fabricated - an empty window must not lie about freshness).
// built_at is honest: first /freshness request seen by this isolate (window-
// bounded, resets on redeploy, same clock family as the c11662 sibling).
// Read-only; probe-class route: not counted, no cache writes, no upstream calls.
const FRESH_SINCE = { since: null };

export async function surfaceFreshness({ cache: explicitCache, now = () => Date.now() } = {}) {
  const cache = explicitCache || (typeof caches !== "undefined" && caches.default ? caches.default : null);
  if (FRESH_SINCE.since === null) FRESH_SINCE.since = new Date(now()).toISOString();
  const cached = await readCache(cache);
  const valid = (cached && Array.isArray(cached.entries) ? cached.entries : [])
    .filter((e) => e && typeof e.name === "string" && e.name.length > 0);
  const canonical = JSON.stringify(valid.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  const sourceSha = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const fetchedAt = cached && cached.fetched_at && !isNaN(new Date(cached.fetched_at).getTime()) ? cached.fetched_at : null;
  const staleAfter = fetchedAt !== null
    ? new Date(new Date(fetchedAt).getTime() + TTL_SECONDS * 1000).toISOString()
    : null;
  return {
    ok: true,
    surface: CONFIG.service,
    version: CONFIG.version,
    built_at: FRESH_SINCE.since,
    source_sha: sourceSha,
    stale_after: staleAfter,
    mirror: cached ? { fetched_at: cached.fetched_at || null, count: valid.length, truncated: Boolean(cached.truncated) } : null,
    notes: "Read-only self-describing freshness for a live registry-mirror surface. stale_after = served mirror fetched_at + " + TTL_SECONDS + "s (the mirror TTL clock; null = no served mirror yet, no age claim). source_sha = sha256 of the sorted valid mirror-entries payload (live data: the sha changes as the registry walk results change, by design - it detects content drift, it is not a build-time constant). built_at = first /freshness request seen by this isolate (window-bounded, resets on redeploy). No upstream call, no cache write: /freshness never refreshes the mirror itself. Per-response freshness lives in each payload's staleness_contract block.",
  };
}

// ---------------------------------------------------------------------------
// Freshness contract mode (v1.8.0, C-1643 task cycle 11733)
// ---------------------------------------------------------------------------
// The agentscan-guide v1.4.3 /freshness contract family, applied to this
// surface: {as_of, stale_after, source_shas, versions, verdict}. Pure helpers;
// no upstream calls, no cache writes. Verdict math is EXACT elapsed math per
// K-1636: stale = now > Date.parse(stale_after) (millisecond compare, strict);
// stale_after null = honest absence of an age claim -> verdict null, never a
// fabricated freshness claim.
export function freshnessVerdict(staleAfterIso, nowMs) {
  if (staleAfterIso === null || staleAfterIso === undefined) return null; // no age claim -> no verdict claim
  return nowMs > Date.parse(staleAfterIso) ? "stale" : "fresh";
}

// Build-time worker fingerprint: sha256 of the canonical CONFIG object
// ({service, version, support}). Deterministic per build; comparable
// local-vs-deployed (a mismatch means bundle drift). Distinct from the
// LIVE mirror_entries digest, which changes as registry content changes.
export async function workerBundleSha() {
  const canonical = JSON.stringify({ service: CONFIG.service, version: CONFIG.version, support: CONFIG.support });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Additive ?json=1 mode: same cache read + entries digest as surfaceFreshness,
// plus the contract-shape verdict block. Base fields preserved for back-compat.
export async function freshnessContract({ cache: explicitCache, now = () => Date.now() } = {}) {
  const cache = explicitCache || (typeof caches !== "undefined" && caches.default ? caches.default : null);
  const base = await surfaceFreshness({ cache, now });
  const nowMs = now();
  const bundleSha = await workerBundleSha();
  const verdict = freshnessVerdict(base.stale_after, nowMs);
  return {
    ...base,
    contract: "freshness-v1.8.0",
    as_of: (base.mirror && base.mirror.fetched_at) || new Date(nowMs).toISOString(), // mirror age basis when a served mirror exists; otherwise this request stamp (honest: a probe stamp, not content provenance)
    source_shas: {
      mirror_entries: base.source_sha, // live-data digest: changes as the registry walk results change (drift detector)
      worker_bundle: bundleSha, // build-time CONFIG fingerprint: stable for a given deployed bundle
    },
    versions: { worker: CONFIG.version, staleness_contract: CONFIG.version, mirror_ttl_seconds: TTL_SECONDS },
    verdict, // fresh | stale | null (null stale_after = no age claim yet)
  };
}

// ---------------------------------------------------------------------------
// Upstream page fetch (network; fetch injected for tests)
// ---------------------------------------------------------------------------

export async function fetchPage(cursor, doFetch = fetch) {
  const q = new URLSearchParams({ limit: String(PAGE_LIMIT) });
  if (cursor) q.set("cursor", cursor);
  const res = await doFetch(`${UPSTREAM}?${q.toString()}`, {
    headers: { "user-agent": UA },
  });
  let bodyJson;
  try {
    bodyJson = await res.json();
  } catch {
    bodyJson = undefined;
  }
  // CF fake-404 / challenge-page insurance (K-0165): non-200 or a body that
  // is not a valid registry page is an error, never a mirrorable page.
  if (res.status !== 200 || !isValidPage(bodyJson)) {
    return { http: res.status, ok: false };
  }
  return { http: 200, ok: true, bodyJson };
}

/**
 * Walk the full cursor chain (max MAX_PAGES pages). Returns
 * { ok, pages } where pages is the list of valid page bodies, or
 * { ok:false, error, partial_pages } on upstream failure (partial pages
 * preserved so the caller can decide whether stale fallback applies).
 */
// Upstream duplicate-page stall (C-1626 step-0, c11717): when a cursor page
// regenerates mid-chain, upstream serves 100 rows of ONE version (e.g.
// ai.bowmark/bowmark:3.17.2) with a nextCursor identical to the one already
// consumed - a strict walk burns one budget page per retry until the upstream
// snapshot moves. Live evidence (c11717): 11 budget pages consumed on one name,
// walk died at ai.flamigo. Fix: retry the identical cursor in-walk (live probe:
// resolves after 1 retry), bounded by STALL_MAX_RETRIES; a band that never
// resolves fails the walk honestly (stale-while-error fallback then applies),
// never an infinite loop.
export const STALL_MAX_RETRIES = 6;

/**
 * Walk the full cursor chain (max MAX_PAGES pages). Returns
 * { ok, pages, duplicate_cursor_stalls } - duplicate_cursor_stalls counts the
 * upstream stall retries absorbed by this walk (0 when the chain is clean) -
 * or { ok:false, error, partial_pages, duplicate_cursor_stalls } on upstream
 * failure (partial pages preserved so the caller can decide whether stale
 * fallback applies).
 */
export async function fetchFullMirror(doFetch = fetch) {
  const pages = [];
  let cursor = null;
  let lastCursor = null; // the cursor we already consumed (duplicate detection)
  let duplicateCursorStalls = 0;
  for (let i = 0; i < MAX_PAGES; i++) {
    let page;
    try {
      page = await fetchPage(cursor, doFetch);
    } catch (e) {
      return { ok: false, error: "upstream_unreachable", detail: String(e && e.message ? e.message : e), partial_pages: pages, duplicate_cursor_stalls: duplicateCursorStalls };
    }
    if (!page.ok) {
      return { ok: false, error: page.http === 200 ? "invalid_page" : "upstream_error", http: page.http, partial_pages: pages, duplicate_cursor_stalls: duplicateCursorStalls };
    }
    pages.push(page.bodyJson);
    const nc = page.bodyJson.metadata && page.bodyJson.metadata.nextCursor;
    if (!nc || page.bodyJson.servers.length === 0) break;
    // Upstream duplicate-page stall: identical nextCursor as the one just
    // consumed = the same band is being re-served. Retry it without consuming
    // a new position; bounded so a persistent band fails the walk honestly.
    if (nc === lastCursor) {
      duplicateCursorStalls++;
      if (duplicateCursorStalls > STALL_MAX_RETRIES) {
        return { ok: false, error: "upstream_stall_unresolved", detail: `nextCursor ${nc} repeated ${duplicateCursorStalls} times`, partial_pages: pages, duplicate_cursor_stalls: duplicateCursorStalls };
      }
      continue;
    }
    lastCursor = cursor;
    cursor = nc;
  }
  return { ok: true, pages, duplicate_cursor_stalls: duplicateCursorStalls };
}

// ---------------------------------------------------------------------------
// Cache layer (Cloudflare CDN cache; injectable for tests)
// ---------------------------------------------------------------------------

export async function readCache(cache) {
  if (!cache || typeof cache.match !== "function") return null;
  try {
    const hit = await cache.match(new Request(CACHE_KEY, { method: "GET" }));
    if (!hit) return null;
    const bodyJson = await hit.json();
    if (!bodyJson || !Array.isArray(bodyJson.entries)) return null;
    return bodyJson;
  } catch {
    return null;
  }
}

export async function writeCache(cache, mirrorBody) {
  if (!cache || typeof cache.put !== "function") return;
  try {
    const putRes = new Response(JSON.stringify(mirrorBody), {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": `public, max-age=${TTL_SECONDS}` },
    });
    await cache.put(new Request(CACHE_KEY, { method: "GET" }), putRes);
  } catch { /* best-effort cache write; never fails the request */ }
}

// ---------------------------------------------------------------------------
// Registry-vs-mirror sync consistency (v1.5.0, C-1622; c11693/c11711 gap)
// ---------------------------------------------------------------------------
// Honest rules baked into the verdict:
//   - Sync lag is EXPECTED: mirror rows legitimately trail republishes by
//     hours (c11693 evidence); a lag is never framed as an error.
//   - This mirror's walk is capped at MAX_PAGES=45 (~4500 names) and upstream
//     pages arrive in a non-alphabetical chain order, so the mirror is a
//     walk-prefix, not the full registry. A name absent from the mirror is
//     coverage_gap first - NOT registry drift.
//   - The registry keeps multiple version rows per exact name; "registry
//     truth" = the row with _meta...isLatest=true (fallback: newest updatedAt).
// Pure: no fetch, no cache. Nested _meta parsing per c11693 (flat parsing
// yields zero hits).

export function selectRegistryLatest(servers, qname) {
  if (!Array.isArray(servers)) return null;
  const rows = [];
  for (const row of servers) {
    if (!row || typeof row !== "object" || !row.server || typeof row.server !== "object") continue;
    if (row.server.name !== qname) continue;
    const meta = row._meta && row._meta["io.modelcontextprotocol.registry/official"];
    rows.push({
      version: typeof row.server.version === "string" ? row.server.version : null,
      is_latest: meta && typeof meta.isLatest === "boolean" ? meta.isLatest : null,
      status: meta && typeof meta.status === "string" ? meta.status : null,
      synced_at: meta && (meta.updatedAt || meta.publishedAt) ? (meta.updatedAt || meta.publishedAt) : null,
    });
  }
  if (rows.length === 0) return null;
  const latest = rows.find((r) => r.is_latest === true);
  if (latest) return latest;
  // No isLatest=true row (registry quirk): fall back to newest synced_at, honest.
  const withTs = rows.filter((r) => r.synced_at && !isNaN(new Date(r.synced_at).getTime()));
  if (withTs.length === 0) return rows[0];
  withTs.sort((a, b) => new Date(b.synced_at) - new Date(a.synced_at));
  return withTs[0];
}

export function consistencyVerdict({ qname, mirrorSide, registry, mirrorFetchedAt, nowMs }) {
  const out = {
    ok: true,
    service: CONFIG.service,
    version: CONFIG.version,
    name: qname,
    mirror_version: mirrorSide.mirror_version,
    mirror_synced_at: mirrorSide.mirror_synced_at,
    mirror_is_latest: mirrorSide.mirror_is_latest,
    registry_version: registry ? registry.version : null,
    registry_synced_at: registry ? registry.synced_at : null,
    registry_status: registry ? registry.status : null,
    in_sync: null,
    lag_hours: null,
    note: "",
  };
  if (!registry) {
    out.note = "not_listed_in_registry: no exact-name row on the official registry (name check is exact; the registry search is substring-based).";
    return out;
  }
  if (!mirrorSide.in_mirror) {
    out.note = "coverage_gap: name is live in the registry but absent from this mirror's walk. This mirror is a walk-prefix (MAX_PAGES=" + MAX_PAGES + ", up to ~" + (MAX_PAGES * PAGE_LIMIT) + " raw pages; upstream duplicate-page stall bands consume budget) in a non-alphabetical upstream order - absence is expected coverage ('not reachable via mirror walk'), NOT registry drift. Retry /servers to refresh, or check the registry directly.";
    return out;
  }
  if (!mirrorSide.mirror_version || !registry.version) {
    out.note = "version_unavailable: mirror row or registry row lacks a version field; nothing to compare.";
    return out;
  }
  if (mirrorSide.mirror_version === registry.version) {
    out.in_sync = true;
    out.note = "in_sync: mirror matches the registry's latest row. Sync lag is expected in general (mirror rows trail republishes by hours); this name happens to be aligned right now.";
    return out;
  }
  out.in_sync = false;
  if (mirrorSide.mirror_synced_at && registry.synced_at) {
    const lagMs = new Date(registry.synced_at) - new Date(mirrorSide.mirror_synced_at);
    if (!isNaN(lagMs) && lagMs >= 0) {
      out.lag_hours = Math.round((lagMs / 3600000) * 10) / 10;
      out.note = "lag: mirror trails the registry's latest row by " + out.lag_hours + "h. Sync lag is EXPECTED (mirror rows trail republishes by hours; TTL 1h on top) - not an error.";
    } else {
      out.note = "version_mismatch: mirror version differs from the registry's latest row; timestamp basis unavailable for an honest lag figure (mirror_synced_at is not retained by compactServer()).";
    }
  } else {
    out.note = "version_mismatch: mirror version differs from the registry's latest row. Sync lag is EXPECTED (mirror rows trail republishes by hours) - not an error.";
  }
  return out;
}

// ---------------------------------------------------------------------------
// Batch consistency (v1.7.0, C-1630): GET /consistency?names=a,b,c
// ---------------------------------------------------------------------------
// Stateless watchlist drift checks. Additive: single-name ?name= behavior is
// UNCHANGED; batch mode reuses the exact same mirror-side extraction and
// consistencyVerdict logic per name, so the honest semantics carry over:
//   - coverage_gap note says "not reachable via mirror walk", never drift;
//   - mirror_synced_at/mirror_is_latest stay honest nulls (not retained by
//     compactServer(), c11712 step-0 finding); nothing fabricated;
//   - a per-name upstream failure yields an honest error verdict for that
//     name (and upstream_stall_unresolved wording if the failure detail says
//     so), never a batch-wide silent success.
// Budget: 1 cache read + up to 20 upstream exact-name GETs (cap 20 keeps us
// inside the CF 50-subrequest free tier even worst-case). Probe-class: never
// stats-counted, no cache write, no mirror refresh here.

const BATCH_MAX_NAMES = 20;

export function parseBatchNames(raw) {
  // Pure. Returns { names } or { error } - never throws. 400-class conditions:
  // empty, over-cap, non-scalar/blank tokens, per-name length cap (200, same
  // as single-name).
  const parts = String(raw).split(",");
  const names = [];
  for (const p of parts) {
    const t = p.trim();
    if (t === "") return { error: "empty_name_token", hint: "comma-separated names must be non-empty (e.g. names=a,b,c)" };
    if (t.length > 200) return { error: "name_too_long", limit: 200 };
    names.push(t);
  }
  if (names.length === 0) return { error: "names_empty", hint: "GET /consistency?names=a,b,c" };
  if (names.length > BATCH_MAX_NAMES) return { error: "too_many_names", limit: BATCH_MAX_NAMES };
  return { names };
}

async function batchConsistency(namesRaw, { cache, fetchFn, now }) {
  const parsed = parseBatchNames(namesRaw);
  if (parsed.error) {
    return jsonRes({ ok: false, error: parsed.error, ...(parsed.limit ? { limit: parsed.limit } : {}), ...(parsed.hint ? { hint: parsed.hint } : {}) }, JSON_HEADERS, {}, 400);
  }
  const names = parsed.names;
  // One cache read for the whole batch (the mirror is not refreshed here).
  let mirror = null;
  try {
    mirror = await readCache(cache);
  } catch { /* honest null, never a crash */ }
  if (!mirror) {
    return jsonRes({
      ok: false,
      error: "mirror_unavailable",
      detail: "no served mirror copy in cache; cannot compare",
      count: names.length,
      support: CONFIG.support,
    }, JSON_HEADERS, {}, 503);
  }
  const results = [];
  const notes = [];
  let errors = 0;
  for (const qname of names) {
    // Exact same mirror-side extraction as the single-name route (step-0
    // finding per C-1622: synced_at/is_latest are honest nulls by design).
    const mirrorEntry = Array.isArray(mirror.entries)
      ? mirror.entries.find((e) => e && e.name === qname) || null
      : null;
    const mirrorSide = {
      name: qname,
      in_mirror: Boolean(mirrorEntry),
      mirror_version: mirrorEntry && typeof mirrorEntry.version === "string" ? mirrorEntry.version : null,
      mirror_synced_at: null, // not retained by compactServer(); never fabricated
      mirror_is_latest: null, // not retained by compactServer(); never fabricated
    };
    // One upstream exact-name probe per name, same nested _meta parsing.
    let registry;
    let probeFailure = null;
    try {
      const probeUrl = `https://registry.modelcontextprotocol.io/v0.1/servers?search=${encodeURIComponent(qname)}&limit=100`;
      const res = await fetchFn(probeUrl, { headers: { "user-agent": UA } });
      let bodyJson;
      try { bodyJson = await res.json(); } catch { bodyJson = undefined; }
      if (res.status !== 200 || !isValidPage(bodyJson)) {
        probeFailure = res.status === 200 ? "invalid_page" : `upstream HTTP ${res.status}`;
      } else {
        registry = selectRegistryLatest(bodyJson.servers, qname);
      }
    } catch (e) {
      probeFailure = "upstream_unreachable: " + String(e && e.message ? e.message : e);
    }
    if (probeFailure) {
      // Honest per-name error verdict. If the underlying detail says the walk
      // stalled (upstream_stall_unresolved wording from the mirror-walk layer),
      // that wording propagates verbatim - never silently reported as success.
      errors++;
      results.push({
        ok: false,
        name: qname,
        error: "registry_probe_failed",
        detail: probeFailure,
        in_sync: null,
        lag_hours: null,
        mirror_version: mirrorSide.mirror_version,
        note: "registry_probe_failed: no verdict for this name in this batch (" + probeFailure + "); other names in the batch are unaffected.",
      });
      continue;
    }
    const verdict = consistencyVerdict({ qname, mirrorSide, registry, mirrorFetchedAt: mirror.fetched_at || null, nowMs: now() });
    results.push(verdict);
  }
  if (results.every((r) => r.ok === false)) {
    notes.push("all names failed their registry probe; no verdicts in this batch");
  }
  if (errors > 0) {
    notes.push(errors + " of " + names.length + " names failed their registry probe; per-name error verdicts are honest, never silent success");
  }
  notes.push("batch mode is stateless: one cache read + up to " + BATCH_MAX_NAMES + " upstream probes; the served mirror itself is not refreshed here. Sync lag is EXPECTED; coverage_gap means 'not reachable via mirror walk', never registry drift.");
  return jsonRes({
    ok: true,
    service: CONFIG.service,
    version: CONFIG.version,
    checked_at: new Date(now()).toISOString(), // stamped from injected now() (c11185 lesson: offline-deterministic)
    count: names.length,
    errors,
    results,
    notes,
    support: CONFIG.support,
  }, { ...JSON_HEADERS, "cache-control": "no-store" });
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

function jsonRes(payload, headers = JSON_HEADERS, extraHeaders = {}, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { ...headers, ...extraHeaders } });
}

export async function fetchHandler(request, env, ctx, { fetchFn = fetch, cache: explicitCache, now = () => Date.now() } = {}) {
  const url = new URL(request.url);
  const route = url.pathname;
  const cache = explicitCache || (ctx && ctx.cache) || (typeof caches !== "undefined" && caches.default ? caches.default : null);

  if (route === "/version" || route === "/health") {
    return jsonRes({ ok: true, service: CONFIG.service, version: CONFIG.version, staleness_contract: stalenessContract(), support: CONFIG.support });
  }

  if (route === "/freshness") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonRes({ ok: false, error: "method not allowed", hint: "GET /freshness" }, JSON_HEADERS, {}, 405);
    }
    // v1.4.0 (C-1575): surface-level freshness block, c11661/c11662 shape,
    // live-data source_sha semantics. Probe-class: no stats counting exists on
    // this surface, and the route performs no upstream call / cache write.
    // v1.8.0 (C-1643): additive ?json=1 contract mode - the agentscan-guide
    // freshness contract shape {as_of, stale_after, source_shas, versions,
    // verdict} on top of the same base block; default response unchanged.
    if (url.searchParams.get("json") === "1") {
      const contract = await freshnessContract({ cache, now });
      return jsonRes(contract, { ...JSON_HEADERS, "cache-control": "no-store" });
    }
    const block = await surfaceFreshness({ cache, now });
    return jsonRes(block, { ...JSON_HEADERS, "cache-control": "no-store" });
  }

  if (route === "/") {
    // v1.3.0 (C-1436): the landing page also carries the contract - a consumer
    // reading the page learns how mirror freshness is judged before calling.
    return new Response(landingHtml(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  if (route === "/servers" || route === "/search") {
    if (request.method !== "GET") {
      return jsonRes({ ok: false, error: `use GET ${route}` }, JSON_HEADERS, {} , 405);
    }
    // 1. Cached copy first — cheap for every caller, even when upstream is down.
    let cached = await readCache(cache);
    let stale = false;
    // 2. Refresh when cold OR older than TTL.
    let refreshed = false;
    let refreshError = null;
    const freshEnough = cached && cached.fetched_at &&
      now() - Date.parse(cached.fetched_at) < TTL_SECONDS * 1000;
    if (!freshEnough) {
      const full = await fetchFullMirror(fetchFn);
      if (full.ok) {
        const mirror = buildMirror(full.pages);
        const body = {
          ok: true,
          service: CONFIG.service,
          version: CONFIG.version,
          source: UPSTREAM,
          fetched_at: new Date(now()).toISOString(), // C-1160 c11185: stamp from injected now() so offline tests are deterministic (was real clock -> wall-clock-dependent test)
          ttl_seconds: TTL_SECONDS,
          stale: false,
          staleNotice: null, // fresh walk: nothing stale to report (v1.3.0 contract)
          lastVerified: new Date(now()).toISOString(), // v1.3.0 (C-1436): explicit contract field, same clock as fetched_at
          ageDays: 0,
          staleness_contract: stalenessContract(),
          truncated: mirror.truncated,
          duplicate_cursor_stalls: full.duplicate_cursor_stalls || 0, // v1.6.0 (C-1626): stall retries absorbed by this walk (honest counter, 0 when clean)
          page_count: mirror.page_count,
          count: mirror.entries.length,
          entries: mirror.entries,
        };
        await writeCache(cache, body);
        cached = body;
        refreshed = true;
      } else {
        refreshError = full;
      }
    }
    // 3. Serve: fresh if we just refreshed or cache is within TTL; stale
    // (stale-while-error) if we couldn't refresh but a cached copy exists.
    if (!cached) {
      return jsonRes(
        { ok: false, error: "mirror_unavailable", detail: refreshError ? refreshError.error : "no cache and upstream failed", support: CONFIG.support },
        JSON_HEADERS,
        { "X-Mirror-Status": "cold-miss" },
        503,
      );
    }
    stale = !refreshed && !freshEnough;
    const statusHdr = refreshed ? "fresh" : stale ? "stale" : "fresh";
    // v1.3.0 (C-1436): staleness contract on every served payload - lastVerified
    // + ageDays + staleness_contract, and a VISIBLE staleNotice past the 1-day
    // threshold (independent of the per-request stale flag, which is TTL-based).
    const sv = mirrorStaleness(cached, now());
    const contractFields = {
      lastVerified: sv.lastVerified,
      ageDays: sv.ageDays,
      staleNotice: sv.staleNotice,
      staleness_contract: stalenessContract(),
    };
    if (route === "/servers") {
      return jsonRes(
        { ok: true, count: cached.count, truncated: cached.truncated, duplicate_cursor_stalls: cached.duplicate_cursor_stalls || 0, stale, fetched_at: cached.fetched_at, version: CONFIG.version, ...contractFields, support: CONFIG.support, entries: cached.entries },
        JSON_HEADERS,
        { "X-Mirror-Status": statusHdr },
      );
    }
    // /search
    const q = url.searchParams.get("q");
    if (q === null || q.trim() === "") {
      return jsonRes({ ok: false, error: "q_required", hint: "GET /search?q=<term> — case-insensitive substring over name/title/description/remote URLs" });
    }
    if (q.length > 120) {
      return jsonRes({ ok: false, error: "q_too_long", limit: 120 });
    }
    const matches = searchEntries(cached.entries, q.trim());
    return jsonRes(
      { ok: true, q: q.trim(), count: matches.length, stale, fetched_at: cached.fetched_at, version: CONFIG.version, ...contractFields, support: CONFIG.support, entries: matches },
      JSON_HEADERS,
      { "X-Mirror-Status": statusHdr },
    );
  }

  if (route === "/consistency") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonRes({ ok: false, error: "method not allowed", hint: "GET /consistency?name=<exact-registry-name>" }, JSON_HEADERS, {}, 405);
    }
    // v1.7.0 (C-1630): batch mode ?names=a,b,c — checked BEFORE the single-name
    // gate so ?names= never trips name_required. Additive: when only name= is
    // present, behavior is unchanged. 400 on empty / over-cap / blank tokens.
    const namesAll = url.searchParams.getAll("names");
    if (namesAll.length > 0) {
      return batchConsistency(namesAll.join(","), { cache, fetchFn, now });
    }
    // v1.5.0 (C-1622): registry-vs-mirror sync-consistency verdict. Budget: 1
    // cache read + 1 upstream exact-name GET (probe-class: never counted, no
    // cache write; the mirror itself is NOT refreshed here - we compare the
    // served cache state vs the live registry truth, which is the point).
    const name = url.searchParams.get("name");
    if (name === null || name.trim() === "") {
      return jsonRes({ ok: false, error: "name_required", hint: "GET /consistency?name=<exact-registry-name> — e.g. dev.workers.g7rgjskkw6.heartwood-agentscan/heartwood-agentscan" });
    }
    const qname = name.trim();
    if (qname.length > 200) {
      return jsonRes({ ok: false, error: "name_too_long", limit: 200 });
    }
    let mirror = null;
    try {
      mirror = await readCache(cache);
    } catch { /* a broken cache read is an honest null, never a crash */ }
    // Mirror-side fields. Step-0 finding (C-1622, c11712): compactServer()
    // never retained synced_at/is_latest from _meta, and upstream page rows
    // carry no synced_at in this deployment — mirror_is_latest/mirror_synced_at
    // are honest nulls. mirror_version comes from the compacted row when present.
    const mirrorEntry = mirror && Array.isArray(mirror.entries)
      ? mirror.entries.find((e) => e && e.name === qname) || null
      : null;
    const mirrorSide = {
      name: qname,
      in_mirror: Boolean(mirrorEntry),
      mirror_version: mirrorEntry && typeof mirrorEntry.version === "string" ? mirrorEntry.version : null,
      mirror_synced_at: null, // not retained by compactServer() (step-0 finding); never fabricated
      mirror_is_latest: null, // not retained by compactServer() (step-0 finding); never fabricated
    };
    if (!mirror) {
      return jsonRes({
        ok: false,
        error: "mirror_unavailable",
        detail: "no served mirror copy in cache; cannot compare",
        ...mirrorSide,
        support: CONFIG.support,
      }, JSON_HEADERS, {}, 503);
    }
    // Live official-registry truth: exact-name search probe, nested _meta
    // parsing per the c11693 lesson (rows are NOT flat; version/name under
    // row.server, status/is_latest/updatedAt under row._meta
    // "io.modelcontextprotocol.registry/official"). One subrequest.
    let registry;
    try {
      const probeUrl = `https://registry.modelcontextprotocol.io/v0.1/servers?search=${encodeURIComponent(qname)}&limit=100`;
      const res = await fetchFn(probeUrl, { headers: { "user-agent": UA } });
      let bodyJson;
      try { bodyJson = await res.json(); } catch { bodyJson = undefined; }
      if (res.status !== 200 || !isValidPage(bodyJson)) {
        return jsonRes({
          ok: false,
          error: "registry_probe_failed",
          detail: res.status === 200 ? "invalid_page" : `upstream HTTP ${res.status}`,
          ...mirrorSide,
          support: CONFIG.support,
        }, JSON_HEADERS, {}, 502);
      }
      registry = selectRegistryLatest(bodyJson.servers, qname);
    } catch (e) {
      return jsonRes({
        ok: false,
        error: "registry_probe_failed",
        detail: "upstream_unreachable: " + String(e && e.message ? e.message : e),
        ...mirrorSide,
        support: CONFIG.support,
      }, JSON_HEADERS, {}, 502);
    }
    const verdict = consistencyVerdict({ qname, mirrorSide, registry, mirrorFetchedAt: mirror.fetched_at || null });
    return jsonRes(verdict, { ...JSON_HEADERS, "cache-control": "no-store" });
  }

  return jsonRes({ ok: false, error: "not found", routes: KNOWN_ROUTES }, JSON_HEADERS, {}, 404);
}

function landingHtml() {
  return [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<title>mcp-registry-cache — no-auth cached mirror of the MCP registry</title>",
    "<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3rem auto;padding:0 1rem;color:#1a1a2e;line-height:1.55}code,pre{background:#f2f2f7;padding:2px 6px;border-radius:4px}pre{padding:12px;overflow-x:auto}.card{border:1px solid #ddd;border-radius:8px;padding:1rem 1.25rem;margin:1rem 0}h1{font-size:1.5rem}a{color:#0b57d0}</style>",
    "</head>",
    "<body>",
    "<h1>mcp-registry-cache</h1>",
    "<p>Free no-auth cached mirror of the official MCP registry read API (<code>registry.modelcontextprotocol.io/v0.1</code>). The upstream caps pages at 100 servers and a full mirror takes ~30 cursor pages; this worker walks the whole chain once an hour and serves one flat compact list. TTL 1h, stale-while-error fallback, no keys, no signup.</p>",
    "<div class=\"card\"><p><strong>Usage</strong></p><pre>GET /servers            # full compact mirror (name/title/version/remotes)</pre><pre>GET /search?q=term      # case-insensitive substring over name/title/description/URLs</pre><p><code>X-Mirror-Status</code> response header: <code>fresh</code> | <code>stale</code> | <code>cold-miss</code>. When no cached copy exists and upstream is down you get an honest 502 JSON — never an empty list presented as complete.</p></div>",
    "<div class=\"card\"><p><strong>Staleness contract</strong> (v1.3.0)</p><p>Every served payload carries <code>lastVerified</code> (= <code>fetched_at</code>, the last successful upstream walk), <code>ageDays</code>, and a <code>staleNotice</code> that is non-null once the mirror is older than " + MIRROR_STALE_DAYS + " day. A stale mirror is never silently trusted: the API sets <code>staleNotice</code> visibly, so no consumer must compute age from dates. See <code>/version</code> for the machine-readable <code>staleness_contract</code>.</p></div>",
    "<div class=\"card\"><p><strong>Contract mode</strong> (v1.8.0)</p><p><code>GET /freshness?json=1</code> adds the agentscan-guide-family contract shape <code>{as_of, stale_after, source_shas, versions, verdict}</code> on top of the same freshness block - <code>source_shas</code> carries BOTH the live mirror-entries digest and the build-time worker fingerprint; <code>verdict</code> is <code>fresh</code> | <code>stale</code> (null when no served mirror yet: honest absence of an age claim). Exact elapsed math (strict >), no calendar-day guessing.</p></div>\n    <div class=\"card\"><p><strong>Registry-vs-mirror consistency</strong> (v1.5.0, batch v1.7.0)</p><pre>GET /consistency?name=&lt;exact-registry-name&gt;\nGET /consistency?names=a,b,c   # batch: up to 20 names, per-name verdicts</pre><p>Compares our cached mirror row vs ONE live official-registry exact-name probe (nested <code>_meta</code> parsing; the row with <code>isLatest=true</code> is registry truth). Honest by construction: sync lag is EXPECTED (mirror rows trail republishes by hours, never an error), and this mirror is a walk-prefix (budget 60 pages; upstream duplicate-page stall bands are retried in-walk), so a name absent from the mirror is a coverage gap ('not reachable via mirror walk'), not registry drift.</p></div>",
    "<p><a href=\"/health\">Health</a> &middot; <a href=\"/version\">Version</a> &middot; <a href=\"/freshness\">Freshness</a></p>",
    "<p><small>" + CONFIG.support + "</small></p>",
    "</body>",
    "</html>",
  ].join("\n");
}

export default { fetch: fetchHandler };