# ADR 0050: Deepening Entity Presentation, Manifest Primitives, and Server Seams

Status: Accepted January 2, 2027 (extends ADR 0040 and ADR 0049; preserves ADR 0047).

## Context

An empirical audit of Cubby's cross-tier seams found four recurring leaks:

1. **Shallow record and report reads force Web and Swift to re-derive server rules.**
   `ownership-evidence.ts` overloads `state: "uncertain"` for service products, and
   `product.stock-summary` / `product.sellers` omit `glance` fields on `EntityReportOut`.
   Both clients re-derive `isService`, ownership prose, purchase receipt status, run notices,
   quality wording, coaching/nutrition narratives, and provenance explanations — creating
   duplicated logic and confirmed drift (`hasInventory`, `exitedAt`, `SEARCH_STOPWORDS`,
   food macro `KNOWN_UNITS`).
2. **Half-used server presentation and missing manifest primitives.**
   `entity-presentation.server.ts` already runs `planDetailPage` server-side, yet both Web
   (`plan-detail-page.ts`) and Swift (`DetailPagePlanner.swift`) still retain full static/
   permission fallback planners and lack declarative `when` applicability. Roughly half of
   the 44 `kind: "custom"` sections exist only because `sections-schema.ts` lacks `when`,
   `report` options (`raiseWarnings`, `statedChecks`, `create`), and `relation.createSeed`.
3. **Unintended Apple WebKit sprawl (`HostedRecords`) alongside native SwiftUI.**
   `HostedRecords` (`Settings › Advanced › Web Products`) prototypes replacing native entity
   browsing with pooled `WKWebView`, which compromises native scroll physics, Dynamic Type,
   macOS keyboard feel, and iOS memory stability.
4. **Grandfathered server-repo duplication and verbose boundary config.**
   Over 50% of TypeScript structural duplication (19,435 lines) lives in `server-repo`
   monoliths (`reconcile-purchase-order.ts` 20.7k LOC, `health/archive*` 7.1k LOC,
   `mail-import-run.ts` 5.8k LOC) and repeated `defineMutationWriter` / materialized-upsert
   boilerplate. `.fallowrc.jsonc` spans 1,819 lines primarily due to an unfactored 33×33
   allow-matrix representing 13 profiles.

## Decision

### 1. Deepen the Existing Two Detail Seams (`entity.detail` + `entityReport.getMany`)

- **Do not merge reads into one `view.recordPage` endpoint.** Separate reads preserve the
  per-request 4-socket Postgres cap (`db-runtime-resolver.ts`), 3-second live-run report
  polling, per-query tag invalidation, and report settings (`ReportSetting`) without
  reloading the page.
- **Split `planDetailPage` cleanly:** make server `DetailPresentation` mandatory (including
  server-evaluated declarative `when` predicates for stored-record rules), delete both
  clients' static/permission fallback halves, and keep only a thin client reducer for live
  client state (`loadOf`, `reveal`, visit-fixed `opening`, client-registered `can`,
  `selfReporting`/`workflow`).
- **Finish `EntityReportOut` as the single server presentation block seam:** populate
  `figure`, `context`, `glance`, and structured wording in existing reports; add needed
  block kinds (e.g., `checklist`, `stagePatch` for draft-staging provenance actions returned
  by `fieldExplanation.explain`); migrate `product.ownership`, `PurchaseReceipt`,
  `RunWorkPresentation`, `QualityExplanation`, `WhyThisValue`, `NutritionInsights`,
  `CoachingFormatting`, `WardrobeOutfitMatching`, and `Health` archive metadata to server
  reports/responses **one domain at a time**, piloting on `Product` first.
- **Keep List views on typed manifest rows:** enrich list rows with server-computed
  `capabilities` (`isService`, `isAdjustment`, `tracksStock`) and `recordState`; lift Web's
  recurring `list-columns.tsx` cell patterns into `FieldDisplay.cell` so Web preserves
  `<50ms` interactive tables/matrices and Swift shares the same manifest list model.
- **Manifest primitives (`sections-schema.ts`):** add declarative `when` predicates,
  `report` flags (`raiseWarnings`, `statedChecks`, `create`), and `relation.createSeed`.
  Add `kind: "composite"` only once at least two concrete sections justify it.

### 2. Apple Native SwiftUI + Scoped WebKit Policy + Installed-Build Compatibility

- Keep 100% native SwiftUI for all 39 entity lists and detail screens.
- Delete `HostedRecords` (the Web Products browsing prototype) and `/hosted-records` (after
  decoupling shared `hosted-draft.ts`).
- Reuse `HostedWorkspaceView` strictly for: (a) existing embedded `Explore` and `Graph`/
  `Connections` root workspaces, and (b) inline modal sheets for the ~15–19 rare complex
  interactive workbenches (bank booking, reconciliation splits, project Gantt/analytics,
  run trace/evidence, mail diagnostics).
- **Installed-build compatibility (per ADR 0040):** because web deploys immediately while
  TestFlight ships on request, server read additions stay additive until the updated Apple
  build is installed, and Swift renders a safe fallback for unknown report block kinds.

### 3. Keep ADR 0040's Rust Boundary Intact; Reuse Existing `recipebridge` & Codegen

- **Do not create a new `cubby-ui-core` browser WASM crate.** Even without an arbitrary size
  cap, `days.ts` is imported synchronously by shared schemas (`calendar.ts`, `plot.ts`,
  `filter.ts`), `use-database-changes.ts` imports `catalog-sync-runtime.ts` at the app shell
  (where `entryClosureGuard` bans WASM), and `PhotoMealRestaurantMatcher` calls `MKLocalSearch`
  with no second platform consumer.
- **Reuse existing `crates/recipebridge` for food/portion math:** `recipebridge_bg.wasm` is
  already lazily loaded on Recipe/Meal/Food routes and linked into `cubby-ffi`, so moving
  `MeasuredAmount` + `parseHeuristic` (all 38 units) into `recipebridge` adds zero new crates
  or WASM chunks and permanently kills the 10-vs-38-unit Swift/Web drift.
- Close local catalog search and health constant drift by emitting `SEARCH_STOPWORDS` and
  `STALE_RUN_MS` into `SharedConstants.swift` and adding `local-catalog-search.json` golden
  vectors.
- Export `cubby-media::photo_hash` to Worker WASM hashing the 256 px JPEG Cloudflare
  transform post-upload, gated on measured Hamming-distance parity (`<= 2`) against Apple's
  CoreGraphics hash on existing household images before retiring Apple's repair path.

### 4. Native `fallow.config.ts`, Cognitive Ratchet & Server Seam Cleanup

- Replace `.fallowrc.jsonc` (1,819 lines) with native `fallow.config.ts` expressing the 13
  boundary profiles + shared test exclusions directly (~350–450 lines), updating the 3
  config-path references (`tools/fallow/architecture.test.ts`, `tools/vite/tasks.ts`).
- Fix `.jscpd.json` to ignore Rust `**/tests/**` and `#[cfg(test)]`.
- Enforce cognitive complexity on changed code without blocking legacy functions via
  `fallow audit --only-analyses health --changed-since <base> --worsened error`
  (`maxCognitive: 25`, `high-cognitive-complexity: "error"`, CRAP disabled).
- Deepen duplicated repo primitives (`defineMutationWriter` `readById`,
  `upsertMaterializedRows`, `narrowDirtyChildOverlaySql`, `searchReadRows`), keep
  `entity-kernel/plugins.ts` as the lazy composition root (extending lint exemptions for
  legitimate cold-start dispatchers rather than building a synthetic manifest), and
  decompose `reconcile-purchase-order.ts` (move-only extraction first), `health/archive*`,
  and `mail-import-run.ts`.

## Considered Options

- **Unified `view.recordPage` BFF endpoint:** Rejected due to 4-socket per-request queueing,
  3-second live-run polling amplification, coarse cache-tag invalidation, and live client
  inputs to `planDetailPage`.
- **Hosted WebKit (`HostedRecords`) for all 39 entity screens:** Rejected to protect native
  iOS/macOS feel, Dynamic Type, keyboard ergonomics, and iOS memory stability.
- **New `cubby-ui-core` WASM crate (<45 KB):** Rejected after empirical WASM probe showed
  `38.6 KB` gzip for ranking alone and synchronous TS schema imports of `days.ts`.
- **Splitting Chrome `compactPageBundle` into ES modules:** Rejected because Chrome
  `executeScript` serializes the injected function without module closures.

## Consequences

- Every improvement ships incrementally in standalone PRs with no big-bang rewrite.
- Net reduction of ~15,000–25,000 LOC across Swift, Web, schemas, and config, plus major
  duplication & locality wins inside `server-repo`.

## Amendment (January 2, 2027 — Seam Architecture Follow-Up)

A follow-up repository-wide seam audit locked the next layer of boundary and ownership
decisions:

- **Entity kernel composition and ports:** `server/entity-kernel/plugins.ts` stays as the
  lazy entity runtime and shared write-guard composition root (e.g.,
  `loadShipmentIdentityGuard`). Domain-owned modules (`pi-write-scope`, `run-detail`) evict
  out of `server/generic/` into their owning domains; `data-quality` moves behind lazy
  `() => import()` entity ports; `problems` moves to its domain owners; and
  `field-explanation` unifies onto one `provenance` port.
- **Server layering and Fallow guardrails:** `d-service` remains optional (reserved for
  external I/O, AI calls, and multi-entry orchestration). `internal` splits into `db-tx`
  (transaction, savepoint, lock, and after-commit helpers) and `db-tables` (Drizzle schema,
  table, and query-builder helpers). `d-operations` permits `db-tx` and ratchets out
  `db-tables`, `generated-db`, and `drizzle-orm` value imports so no new SQL enters
  operations. `d-policy` enforces pure domain policies free of DB/repo value imports, and
  cross-domain repo-to-repo coupling begins enforcing one-way rules around `purchase-money`.
- **Cross-client and client seams:** Keep `manifest-wire.ts` (preserving the Release Swift
  WMO workaround) while adding `FieldDisplay.cell` to Swift; move `read-presentation.ts` to
  `@cubby/schemas`; keep `MCP_ACTION_OVERRIDES` in MCP-only bindings (preserving ADR 0047);
  define web `ui/` as pure presentational (`deny` / `typeOnly` against `entity`, `feature`,
  `domain-shared`, and `domain-contracts`); keep `list-columns.tsx` separate from
  `plugin.tsx` (`entryClosureGuard`); and split `AppModel` while preserving fine-grained
  `CubbyFeatures` targets.
