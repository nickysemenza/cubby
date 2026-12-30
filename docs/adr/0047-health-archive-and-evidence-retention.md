# ADR 0047: Private R2 health archive and evidence-preserving retention

Status: Accepted December 30, 2026.

At 9.54 GB, Neon's 0.25 CU compute (1 GB RAM) ran at a 76.9% heap cache hit rate and >1 TB/month transfer because ~97% of database bytes were raw Apple Health samples (`HealthReading*`: 3.03 GB, 11.9M rows), unpruned AI/pipeline telemetry, legacy `SearchDocument.searchVector` indexes, and ~210k unrelated scanned emails stored as full entities, while the core interactive household tables totaled ~200 MB.

We separate personal archival data from transient telemetry:

1. **`HealthReading` moves to a private R2 bucket (`cubby-archive`)** behind versioned, immutable archive segments, transactional manifests, a compact durable Postgres UUID/tombstone locator (preserving delete-before-sample, replay idempotency, late corrections, multipart acceptance, and consent erasure), and `HealthDay` rollups expanded to include sleep stages and sleeping heart rate so all yearly/all-time views read 100% from `HealthDay` (~31 MB).
2. **Transient telemetry compacts in place** via existing `machinery-retention.ts` jobs (preserving both `costMicros` and `standardCostMicros`, `AuditLog -> Answer` provenance joins, full `undo-import` audit history, `Run` headers/FKs, and latest image-job receipts).
3. **Unrelated scanned emails** move behind a canonical `(ledgerPartyId, provider, mailboxId, messageId)` mailbox-message identity table with transactional promotion to `Email`, honoring Tenet 6 without inflating `Entity` or `QualitySnapshot`.
4. **`SearchDocument` keeps every searchable entity kind** for unified ⌘K coverage and drops only the legacy `searchVector` column and GIN index after migrating its last 3 readers to `nameTags`/`noteTags`.

## Considered Options

- **Cloudflare Basin SQL (Iceberg on R2)**: read-only OLAP adds Basin Pipelines + Basin Catalog + REST token management and handles arbitrary HealthKit sample deletes awkwardly; plain `R2.get()` per `(member, stream, month)` suffices once `HealthDay` serves all yearly and all-time views.
- **Blind age-based pruning of `Answer`, `AuditLog`, and `Run`**: breaks field provenance explanations, import undo checks, and foreign-key attribution; rejected in favor of evidence-preserving compaction.
- **Drop financial/image kinds from `SearchDocument`**: saves ~600–900 MB but breaks single-box global ⌘K search across all household records; rejected in favor of dropping only `searchVector`.

## Consequences

- Only raw HealthKit drill-downs need an R2 read path; telemetry compaction requires no archive reader.
- Destructive `HealthReading` retirement requires full reconciliation, restore verification, and explicit approval before dropping Postgres tables.
