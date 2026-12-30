# ADR 0049: Durable catalog replication for on-device search

Status: Accepted December 30, 2026.

Even with a RAM-hot Neon database and single-round-trip SQL, server-only ⌘K and list typing cannot beat client-to-`aws:us-west-2` network RTT plus input debounce (~160–220 ms) and stops working when Neon sleeps overnight.

We expose one commit-ordered monotonic catalog replication seam (`sync.catalogDelta`) with durable upserts, tombstones (covering delete, merge, demotion, and access/member-privacy changes), expired-cursor recovery, and schema-version rebuilds. The existing `DatabaseFreshnessDurableObject` (`household.changed`) WebSocket serves strictly as a low-latency wake signal rather than a replication cursor. Web consumes this seam via `@tanstack/react-db` (`persistedCollectionOptions` over OPFS WA-SQLite) paired with an incremental prefix/tiered search index; Apple consumes the same seam into its existing GRDB SQLite FTS5 store. Server `search.grouped` continues to supply deeper and full-history matches asynchronously.

## Considered Options

- **Use `household.changed` WebSocket payloads directly as the sync cursor**: `DatabaseFreshnessDurableObject` generates random UUID revisions and retains only the latest change and its immediate predecessor, so clients cannot reliably resume across disconnects or multi-write bursts.
- **Hot-path Durable Object SQLite read replica**: adds 34–94 ms p50 / 623–903 ms p90 RPC latency and 2–2.5 s hibernated cold wakes on top of edge RTT, slower than hitting RAM-hot Neon directly and far slower than local storage.
- **TanStack DB `ilike` alone without a text index**: `BasicIndex`/`BTreeIndex` accelerate equality and ordered ranges, not ranked multi-word prefix/alias search; pairing TanStack DB's sync/persistence/reactive-list layer with a dedicated incremental text index gives both instant structured lists and ranked <5 ms ⌘K.

## Consequences

- One narrow server sync contract serves both Web and Apple with zero client-specific server code.
- Local search results reconcile against authoritative server responses, and edits remain gated on authoritative record loads.
