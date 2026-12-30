# ADR 0045: Unified database session and single interactive Hyperdrive pool

Status: Accepted (2026-12-30)

Cubby previously split interactive Worker database traffic across two Hyperdrive bindings (`HYPERDRIVE` strong with max 2 sockets and `HYPERDRIVE_CACHED` bounded-stale with max 2 sockets and an origin limit of 5), guarded by a signed `cubby.last_write` cookie and client-side `sessionStorage` write barriers. That split starved batched and strong reads on 2 sockets, created severe acquire stalls on the 5-slot cached origin, and forced ~1,800+ lines of cache-coherence machinery across server and web while remaining unused by Apple, MCP, financial entities, and post-write windows.

We delete `HYPERDRIVE_CACHED`, `boundedStaleDb`, and the read-consistency cookie/barrier machinery, unifying interactive access behind one `DbSession` seam backed by a lazy per-request `pg.Pool({ max: 4 })` on `HYPERDRIVE` (origin limit raised from 15 to 20 to absorb the former cached slots), while keeping `HYPERDRIVE_BACKGROUND` (`max: 2`, origin limit 14) as a dedicated bulkhead for queues, crons, and Durable Objects. Request-origin tracking (foreground vs background writes) stays decoupled from cache coherence.

## Considered Options

- **Keep and tune `HYPERDRIVE_CACHED`** (raise origin limit 5 → 25, dynamic 4-socket sharing, forward read marker from Apple): saves at most ~6–9 ms on repeat identical SQL once Neon is RAM-hot, while keeping ~2,000 LOC of cache-coherence state and dual-pool connect overhead.
- **Neon HTTP driver (`@neondatabase/serverless`)**: breaks 53 interactive `db.transaction()` sites, 47 advisory locks, and 84 row locks, with no RTT improvement over Hyperdrive TCP.
- **Replace Neon Postgres with Durable Object SQLite or D1**: requires rewriting 156 `pgTable` definitions and 7,621 raw Postgres SQL templates across 790 files, hits the 10 GB DO ceiling, serializes background queue bursts behind one event loop, and adds 2–2.5 s cold-wake spikes.

## Consequences

- Every interactive request (Web, Apple, Chrome, MCP) gets strong consistency by construction and up to 4 concurrent sockets within Cloudflare's 6-connection limit.
- Neon remains on Postgres 17 with `min_cu: 0.25` and autoscaling (`max_cu: 2`) enabled until post-slimming telemetry confirms safe headroom (note 0.25 CU caps Postgres `max_connections` at 112).
