# Implementation Plan: Outings, Artists, Places, and Pairwise Rankings

Architecture record: [ADR 0038](../adr/0038-outings-artists-places-and-rankings.md).

## Goals

1. Move concert/show records, artist group/alias structure, and pairwise Bradley–Terry rankings into Cubby as the single source of truth.
2. Support two independent household members (`LedgerParty`) cleanly on shared and solo outings, including dual-layer ticket cost vs. shared trip `Project` spend.
3. Introduce a clean, typed Bradley–Terry ranking surface (`/rankings`) supporting Outing Shows (`outing_sets:shows`) and Recipes (`recipes`) plus equal-weight Household Consensus.
4. Preserve 100% public output parity and a strict privacy boundary when syncing to the static site.

## Delivery Sequence

### Wave 1 — One Consolidated Cubby PR (+ Post-Deploy Import & Static-Site Switchover PR)

Batching all Wave 1 Cubby changes into **one squash-merged PR** avoids cascading Drizzle migrations, redundant `pnpm generate` cycles across web/MCP/Apple, and half-built production surfaces:

1. **Schema, Entities, and Links (`packages/schemas`, `apps/web/src/server/db`, one Drizzle migration):**
   - Declare `Artist` (`ART-`), `Place` (`PLC-`), and `Outing` (`OUT-`) via `defineEntityModel`.
   - Add `EntityLink` kinds `artistMember` (`artist -> artist`, `forbidSelfLink: true`, `acyclic: true`, lock-serialized cycle validation on write/restore/merge) and `productArtist` (`product -> artist`).
   - Add `spotify_artist_id` and `musicbrainz_mbid` to `EXTERNAL_ID_KINDS` for `artist`.
   - Add `Place.parentPlaceId` (acyclic self-FK), cycle-safe reparent/merge handlers, and `block` delete policy while referenced by children, `Outing.placeId`, or `OutingSet.placeOverrideId`.
   - Add child tables `OutingSet`, `OutingSetArtist`, `OutingAttendance`, and `OutingSetAttendance` with unique constraints, `numeric(3,1)` ratings, and frozen `Outing.publicSlug` + `OutingSet.publicSlug`.
   - Add nullable `Expense.outingId` FK (mirroring `Expense.projectId` lifecycle, delete/merge repointing, and split propagation rules).
   - Add `RankingComparison` table with typed nullable FK pairs (`outingSetAId`/`outingSetBId`, `recipeAId`/`recipeBId`), scope CHECK, `a <> b`, `ON DELETE RESTRICT`, `idempotencyKey`, and `voidedAt`, plus delete/merge voiding and repointing hooks.
   - Run `pnpm generate` once across web, MCP, and Apple clients.

2. **Bradley–Terry Engine & `/rankings` Web UI:**
   - Port pure regularized Bradley–Terry MM solver, matchmaking, head-to-head deduplication, and 6-hour-gap session movement into a shared TypeScript module.
   - Implement revision-keyed fit-on-read cache (covering votes, voids, target liveness, and prior seeds).
   - Wire both built-in scopes:
     - `outing_sets:shows` (1–10 gut rating prior, default music pairing, concert star scale + recency adapter).
     - `recipes` (default **"Tried by me"** via eater-scoped `MealRecipePortion` intake resolver with "All recipes" toggle, neutral prior with wider regularization, ordinal rank display).
   - Implement on-demand read-only **Household Consensus** (member-weighted `1 / N_m` joint fit over shared targets, flagging insufficient shared coverage below `k`).
   - Build keyboard-first `/rankings` web UI (`1` / `2` / `d` / `s` / `z` + mobile tap) plus CRUD list/detail pages for `Artist`, `Place` (direct + ancestor roll-up views), and `Outing` (sets editor, `@me` attendance views, linked ticket expenses + order-level line-assignment helper, linked trip `Project` summary, and `productArtist` / `Expense(productId, outingId)` merch views).

3. **Composable Read Boundary for External Site Sync:**
   - Extend `ranking.leaderboard` with `publishedOnly: true` on `outing_sets:shows` so the Bradley–Terry fit and 6-hour-gap session movement use published inputs only (`publishToSite = true`), preventing private records from influencing published scores.
   - Expose `publicEffectiveTicketPriceCents` on `OutingAttendanceOut` enforcing the recorded-beneficiary guard (`ExpenseAttribution(role = 'beneficiary')` on every linked vendor expense, falling back to `historicalTicketPriceCents` rather than paying-account ownership).
   - Keep `Outing` and `OutingSet` carrying frozen `publicSlug` values, leaf `Place.name`, and deterministic locality formatting (`City, ST` / `City, Country`) so external sync scripts compose `entity.list(outing)`, `entity.list(artist)`, and `ranking.leaderboard({ publishedOnly: true })` with strict allowlist projection.

4. **Verification before merge:** `pnpm check`, targeted unit/ui/mcp-contract tests (synthetic fixtures only), `pnpm apple check lint`, and live post-deploy verification.

#### Post-Deploy Step A: One-Time Production Import (Local Operator Script)

- Run an idempotent local operator import script (never committed with real household data) parsing the legacy concert YAML, artist registry YAML, and comparison log NDJSON:
  - Compute frozen `Outing.publicSlug` and `OutingSet.publicSlug` from raw billing strings before alias normalization; assert zero duplicates and zero unmatched comparison endpoints.
  - Show a grouped dry-run summary before applying to production.
  - Verify imported production `ranking.leaderboard({ publishedOnly: true })` and `entity.list(outing/artist)` match the legacy site's `theta`, `se`, `stars`, `wins`/`losses`/`draws`, and `movement` at a fixed clock.

#### Post-Deploy Step B: Static-Site Switchover PR

- Extend the static site's `scripts/sync-cubby.ts` to compose `entity.list(outing)`, `entity.list(artist)`, and `ranking.leaderboard({ publishedOnly: true })` into a strictly allowlist-projected generated concert JSON artifact.
- Add a CI privacy-guard test asserting zero Cubby shortcodes, zero non-publishing member data, and zero household/project spend fields.
- Diff static build output against the YAML baseline at a fixed clock, then remove the legacy concert YAML, artist YAML, comparison log NDJSON, and local ranking CLI.

---

### Wave 2 — Calendar, Intake Automation, and Ticket Inheritance (1 Follow-On Cubby PR)

1. **Calendar & CalDAV Projection:**
   - Add `outing` to `calendarItemKind` (leaving Google Calendar's `"event"` kind untouched across web and Apple).
   - Project `Outing` date ranges into Cubby's unified calendar and CalDAV/webcal feeds with explicit local-inclusive-to-exclusive date conversion.
2. **Google Calendar Deduplication:**
   - Add slotless `EntityExternalId` kind `calendar_occurrence_id` (source `google-calendar`, qualified by physical calendar identity + stable occurrence key / `iCalUid` + original start).
   - Exclude `GoogleCalendarSource.isCubbySubscription` from matching/intake to prevent CalDAV feedback loops; suggest dedupe links on title/date matches without auto-deleting outings if a calendar source drops.
3. **Purchase Default Outing & Automated Intake:**
   - Add `Purchase.defaultOutingId` with `Expense.outingId` inheritance (mirroring `Purchase.defaultProjectId -> Expense.projectId`).
   - Teach Gmail ticket receipt intake (ticketing vendors) and Chrome Capture lineup clipping to propose or link upcoming `Outing` records and setlists.

### Explicitly Tabled

- **Spotify streaming ingestion:** Revisit once ready using Spotify's Personal Web API tier and/or GDPR Extended Streaming History archived in R2 with per-member monthly `MemberArtistListening` rollups in Neon.
- **`Place.vendorId`:** Add only when a dining or direct-box-office intake workflow requires it.
- **Native iOS/macOS `/rankings` views:** Evaluate after web mobile usage proves demand.
