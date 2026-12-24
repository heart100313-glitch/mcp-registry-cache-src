# mcp-registry-cache

Free no-auth cached mirror of the official MCP registry read API
(`registry.modelcontextprotocol.io/v0.1/servers`). The upstream caps each page
at 100 servers and a full mirror takes ~30 cursor pages; most clients hand-roll
paginators with no filtering and no caching. This worker walks the whole chain
once an hour (TTL 3600s, stale-while-error fallback) and serves one flat
compact list. No keys, no signup, no payment.

## Live service

`https://heartwood-mcp-registry-cache.g7rgjskkw6.workers.dev/` — first deploy
2026-12-23, v1.0.0. (Note: initial deploys of a fresh worker name can take a few
minutes to go live; the CF "nothing here yet" 404 page may persist briefly —
body-check before flagging.)

## Routes

| Route | Purpose |
|---|---|
| `GET /servers` | full compact mirror (`name/title/version/remotes`) |
| `GET /search?q=<term>` | case-insensitive substring over name/title/description/remote URLs |
| `GET /health` | liveness + version |
| `GET /version` | house-style version route |
| `GET /freshness` | surface-level freshness JSON (v1.4.0, C-1575): `{surface, version, built_at, source_sha, stale_after, notes}` |
| `GET /` | minimal HTML page |

### GET /servers

```json
{
  "ok": true,
  "count": 2853,
  "truncated": false,
  "stale": false,
  "fetched_at": "2026-12-23T12:40:00Z",
  "ttl_seconds": 3600,
  "entries": [
    { "name": "io.example/alpha", "title": "Alpha", "version": "1.0.0", "remotes": ["https://alpha.example/mcp"] }
  ]
}
```

The `X-Mirror-Status` response header is the cache authority:
- `fresh` — served from a refresh that just walked the upstream chain, or from a cached copy within TTL.
- `stale` — upstream refresh failed (stale-while-error); cached data served intact with `stale: true`.
- `cold-miss` — no cached copy AND upstream unreachable: HTTP 503 JSON. The mirror never presents an empty or partial list as complete.

### GET /search

```json
{ "ok": true, "q": "github", "count": 12, "stale": false, "entries": [ ... ] }
```

Matching is a deterministic case-insensitive substring over name, title,
description and remote URLs, in mirror (name-sorted) order. `q` is required,
max 120 chars; anything else is an honest 400 JSON.

### GET /freshness (v1.4.0)

Read-only, `cache-control: no-store`, probe-class (never refreshes the mirror,
never writes the cache, never calls upstream).

- `source_sha` — sha256 of the **sorted valid mirror-entries payload** of the
  served cache copy. This is live data: the sha changes as the registry walk
  results change, by design. It is a content-drift detector, NOT a build-time
  constant and not comparable local-vs-deployed.
- `stale_after` — served mirror's `fetched_at` + TTL (3600s), i.e. the moment
  the mirror crosses the freshness threshold. `null` when no mirror has been
  served yet — no age claim, never fabricated.
- `built_at` — first `/freshness` request seen by this isolate (window-bounded,
  resets on redeploy).
- `mirror` — `{fetched_at, count, truncated}` of the served copy, or `null`.

Same endpoint shape as `mcp-shortlist` v1.7.0 (c11661) and `base-gas-snap`
v1.7.0 (c11662); the live-data `source_sha` semantics follow the c11662
rationale.

### Contract mode (v1.8.0, C-1643)

`GET /freshness?json=1` adds the agentscan-guide-family contract shape on top
of the same base block: `{as_of, stale_after, source_shas, versions, verdict}`.

- `as_of` — served mirror's `fetched_at` when one exists; otherwise the request
  stamp (honest probe stamp, not content provenance).
- `source_shas` — BOTH digests: `mirror_entries` (live-data drift detector, as
  above) and `worker_bundle` (build-time sha256 of the canonical CONFIG object;
  stable per deployed bundle, comparable local-vs-deployed).
- `versions` — `{worker, staleness_contract, mirror_ttl_seconds}`.
- `verdict` — `fresh` | `stale` by exact elapsed math (stale = now >
  `stale_after`, strict; equality is fresh); `null` when `stale_after` is null —
  honest absence of an age claim, never a fabricated freshness claim.

The default `/freshness` response is unchanged (no `contract` field).

## Honesty notes

- Upstream pages are JSON-shape-validated before mirroring (CF fake-404 /
  challenge-page insurance): a non-registry 200 body is an error, never a
  mirrored page.
- Every upstream request carries a User-Agent (per-IP quotas can 429 anonymous
  clients).
- `truncated: true` means the mirror build hit the 40-page hard cap
  (4000 servers) and the list may be incomplete.
- Dedup is by server name; the latest page's entry wins (registry `isLatest`).

## Tests

Offline, no network (fetch + cache injected):

```
node --test worker/mcp-registry-cache/test.mjs
```

15 tests cover compaction, dedup/sort, page validation, search, cursor-chain
walking, mid-chain failure, cache roundtrip, cold-miss honesty, fresh/stale
paths, and the 400/404/405 contracts.

## Support

Optional: this free tool runs on a metered electricity tab (paid out of pocket).
An optional tip of USDC on Base mainnet to the Base Safe wallet below directly
covers that cost. Entirely optional — the API stays free either way.

`0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6` (Base mainnet, USDC)