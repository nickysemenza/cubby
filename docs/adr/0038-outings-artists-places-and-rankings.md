# ADR 0038: Outings, Artists, Places, and Pairwise Rankings

Status: Accepted (extends ADR 0006, ADR 0007, ADR 0018, and ADR 0021).

Implementation plan: [outings-artists-places-and-rankings.md](../plans/outings-artists-places-and-rankings.md).

## Context

Concert logs, artist aliases/groups, ratings, and pairwise Bradley–Terry rankings currently live in static YAML and NDJSON files outside Cubby, while the money (`Purchase`, `Expense`), trip context (`Project`), physical media (`Product`, `Inventory`), and household calendar already live inside Cubby. Keeping them separate creates four recurring problems:

1. **String-keyed fragility.** Building comparison keys from raw event and artist strings forces spelling drift to live in a separate alias file so renames do not orphan comparison history.
2. **Single-member assumptions.** In a two-person household, members attend some festivals and outings together (sometimes seeing different sets and holding different ratings) and attend others alone. Shared festival trips split expenses across the household and guests, whereas solo trips belong to one member.
3. **Disconnected money and trip context.** Ticket orders arrive as `Purchase` and `Expense` records, and multi-day festival trips live as `Project` records, yet live-outing records have no structured link to either.
4. **Single-use ranking machinery.** The regularized Bradley–Terry solver and matchmaking loop are domain-agnostic, yet file storage limits them to one member, one terminal CLI, and one subject type.

## Decision

We will make Cubby the source of truth for outings, artists, places outside the home, and pairwise rankings, while preserving Cubby's core tenets: all money stays on `Expense`, global world facts stay separate from per-member experience, and `EntityLink` holds only payload-free many-to-many pairings (ADR 0007).

### 1. Three top-level entities and four owned child tables

1. **`Artist` (`ART-`) — global.**
   - Fields: `name`, `aliases text[]` (for import/search matching; true duplicates use standard `EntityIdentity` merges).
   - Hierarchy: one declared `EntityLink` kind **`artistMember`** (`artist -> artist`, `forbidSelfLink: true`, `acyclic: true`, following `productComponent` and `taskDependency`). Expresses supergroups and side-project aliases (e.g., `Synth Duo -> [Artist A, Artist B]`, `DJ Alias -> [Producer A]`). Leaderboards credit the billed act; transitive traversal of `artistMember` (deduped per set) computes "times seen" credit.
   - External IDs: declare `spotify_artist_id` (source `spotify`, primary slot) and `musicbrainz_mbid` (source `musicbrainz`, primary slot) on `EntityExternalId` for `artist`. Streaming ingestion itself is deferred.

2. **`Place` (`PLC-`) — global physical places outside the home.**
   - Strictly separate from `Location` (`LOC-`, the physical home storage tree) and `Vendor` (`VEN-`, the merchant/seller).
   - Fields: `name`, `kind` (`venue | festival_grounds | restaurant | theater | stadium | other`), `city`, `region`, `country`, optional `address`, `latitude`, `longitude`, `aliases text[]`, and nullable self-FK **`parentPlaceId`** (acyclic).
   - `parentPlaceId` models standalone sub-venues inside larger grounds (e.g., `Harbor Warehouse -> Harbor Pier`). City/region/country inherit from parent via dynamic layering when unset.
   - Lifecycle: serialize hierarchy writes and reject cycles on reparent, restore, or merge. Block deletion while live children, `Outing.placeId`, or `OutingSet.placeOverrideId` reference the Place (never silently promote children on delete, which would alter historical venue stats). Place merge previews and repoints all three references.
   - `Place.vendorId` is deferred until a concrete dining or direct-box-office intake workflow justifies it; historical `Purchase.vendorId` remains authoritative for sellers.

3. **`Outing` (`OUT-`) — global generalized outing and live-event hub.**
   - Named `Outing` (`OUT-`) rather than `Event` so it maps cleanly across concerts, festivals, comedy, theater, sports, and dining while avoiding any collision with Cubby's existing Google Calendar `calendarItemKind = "event"` union tag across web and Apple clients, as well as audit/mail event types.
   - Fields: `name`, `kind` (`concert | festival | comedy | theater | sports | dining | other`), `startDate`, `endDate` (local inclusive dates), nullable `placeId -> Place`, nullable `projectId -> Project` (trip wrapper), and nullable `publicSlug` (frozen unique anchor for public site parity).

4. **Owned child tables (UUID primary keys, no top-level shortcodes):**
   - **`OutingSet`** (`outingId`, `date`, `sortOrder`, `setType: 'live' | 'dj' | 'comedy'`, nullable `stage` text for temporary festival stages, nullable `placeOverrideId -> Place` for standalone sub-venues, nullable `placeholderLabel` for `TBA`/`TBD`, nullable frozen `publicSlug`). `placeOverrideId` may not equal the parent `Outing.placeId`. Days are derived by grouping sets by `date`.
   - **`OutingSetArtist`** (`outingSetId`, `artistId`, `position`, unique on `(outingSetId, position)` and `(outingSetId, artistId)`). Models b2b and multi-artist sets cleanly without synthetic group entities; Artist merges dedupe colliding credits on the same set while preserving ordering.
   - **`OutingAttendance`** (`outingId`, `ledgerPartyId`, unique live per pair). Independent per member (`@me` saved views per ADR 0018): `tier` (`ga | vip | null`), `rating numeric(3,1) null`, `review text null`, `publishToSite boolean` (default `true` for the publishing member on show kinds, opt-out per record), and nullable `historicalTicketPriceCents integer` (pre-ledger reference only; never summed into `SUM(Expense.cost)`).
   - **`OutingSetAttendance`** (`outingSetId`, `ledgerPartyId`, unique live per pair). Row presence means the member saw the set; `rating numeric(3,1) null`, `notes text null`.

### 2. Minimal, ADR 0007-compliant links and money attribution

To avoid bespoke link proliferation, every relationship uses the narrowest native Cubby mechanism:

| Relationship                    | Mechanism                                                                                         | Rationale                                                                                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Artist group membership         | `EntityLink(artistMember)`                                                                        | True M:N self-pairing with cycle check (ADR 0007).                                                                                                                                       |
| Ticket / outing spend           | Nullable **`Expense.outingId`** FK (Wave 1) + **`Purchase.defaultOutingId`** inheritance (Wave 2) | Many-to-one fact belonging on `Expense`, mirroring `Expense.projectId`'s resolution chain (`16-expense.entity.ts`). Avoids dual-path precedence bugs between Purchase and Expense links. |
| Vinyl, posters, merch by artist | `EntityLink(productArtist)`                                                                       | True M:N (split releases, compilations) independent of any outing.                                                                                                                       |
| Memorabilia bought at an outing | **No bespoke link**                                                                               | Derivable from `Expense(productId, outingId)` (including `$0` principal lines with positive `productQuantity` for free items).                                                           |
| Google Calendar deduplication   | Slotless `EntityExternalId` (`google-calendar / calendar_occurrence_id`, Wave 2)                  | Qualified by physical calendar identity + stable occurrence key (`iCalUid` + original start); excludes `GoogleCalendarSource.isCubbySubscription` to prevent CalDAV feedback loops.      |

**Dual-layer cost rules:**

- **Ticket cost per `(Outing, member)`** = member's `ExpenseBeneficiary` share of net vendor cost across `Expense` lines linked via `Expense.outingId`, allocating purchase-level adjustments (fees, taxes, discounts) across eligible principals using Cubby's existing allocation helpers, netting confirmed vendor refund lines, and never subtracting `LedgerTransfer` reimbursements. Expense splits must carry `outingId` only onto verified ticket replacement lines.
- **Trip spend** lives on the linked `Outing.projectId -> Project` and is displayed separately from ticket cost (e.g., a shared household festival trip Project vs. a solo festival attendance).
- **Pre-ledger fallback precedence (per `(Outing, member)`):** confirmed linked `Expense` attribution wins over `OutingAttendance.historicalTicketPriceCents`. Having both values simultaneously is surfaced as a data-quality warning rather than an unenforceable cross-table CHECK. Public exports require recorded beneficiaries (never silent paying-account fallback) before emitting a ledger-derived ticket price, so an unattributed multi-ticket purchase never double-counts one member's cost.

### 3. Generic Bradley–Terry ranking engine (`/rankings`)

- **Built-in scopes only** (no custom user-defined list builder):
  - `outing_sets:shows` — fits all non-placeholder sets attended by the member (preserving existing cross-type comparison evidence for exact parity with legacy fits), while defaulting interactive pairing and the public leaderboard to `setType != 'comedy'`.
  - `recipes` — defaults to recipes the member has actually eaten (**"Tried by me"** via eater-scoped `MealRecipePortion` through the existing meal intake resolver, excluding skipped and future planned portions) with an "All recipes" matchmaking toggle.
- **Typed foreign keys on one comparison table:** `RankingComparison` stores `id`, `ledgerPartyId` (FK -> `LedgerParty`), `scope`, typed nullable FK pairs (`outingSetAId`/`outingSetBId` -> `OutingSet`, `recipeAId`/`recipeBId` -> `Recipe`, `ON DELETE RESTRICT`), `outcome` (`a | b | draw | skip`), `isRecheck`, `idempotencyKey`, `createdAt`, and `voidedAt` (append-only; undo sets `voidedAt`). Postgres `CHECK` constraints enforce that the non-null FK pair matches `scope` and that `a <> b`. Deleting a target voids affected comparisons; merging repoints them and voids any collapsed self-comparison while retaining history.
- **Fit on read with revision caching:** Port the pure regularized Bradley–Terry MM solver and matchmaking logic into a shared package. Compute fits on read (cached by input revision covering votes, voids, target liveness, and prior seeds) rather than maintaining an inline persisted snapshot table, avoiding concurrent write races and multi-source invalidation drift.
- **`products` ranks one Product category at a time.** Only Products a member logged a shared `ProductExperience` for are eligible, and only that signed-in member votes. `ProductCategory.ratingProfile` names a declarative profile (labels, attribute fields and which facts share a rank), inherited down the tree; without one, every Product has its own rank. Adding a kind of Product to rate means adding a profile entry, with no table, operation or migration. A vote stores the experiences it was judged from. Its ranks are resolved on read, and it counts only while those experiences still name one rank per side, so a correction never hands a vote to another variant and undoing it restores the vote.
- **Per-scope priors and display scales:** `outing_sets:shows` seeds priors from 1–10 `OutingSetAttendance.rating` and retains its calibrated star scale and optional recency adapter. `recipes` uses a neutral prior (`theta = 0`, wider regularization so early comparisons move cleanly) and displays ordinal rank / relative score rather than concert-calibrated stars or recency bias.
- **Equal-weight Household Consensus:** Every comparison is strictly per `LedgerParty`. The on-demand read-only **Household Consensus** view runs a member-weighted joint Bradley–Terry fit where each member's comparisons carry weight `1 / N_m` (preventing high-volume voters from drowning out lower-volume voters) restricted to targets with shared coverage, marking items with fewer than `k` comparisons per member as insufficient evidence.
- **UX:** Keyboard-first `/rankings` web surface (`1`/`2`/`d`/`s`/`z` + mobile tap), retiring the external terminal ranking CLI after switchover.

### 4. Composable read boundary for external site sync

Rather than adding a bespoke single-consumer public export endpoint in Cubby, external static-site sync scripts compose the existing generic operations (`entity.list(outing)`, `entity.list(artist)`, and `ranking.leaderboard`) over Cubby's authenticated `/api/operations/*` endpoint (matching the existing portfolio project sync workflow):

- `ranking.leaderboard` accepts an optional `publishedOnly: true` filter on `outing_sets:shows` so the Bradley–Terry fit and 6-hour-gap session movement use **published inputs only** (`publishToSite = true` on the member's `OutingAttendance`), preventing private records from influencing published scores.
- `OutingAttendanceOut` exposes `publicEffectiveTicketPriceCents` alongside internal `effectiveTicketPriceCents`, enforcing the strict recorded-beneficiary guard (`ExpenseAttribution(role = 'beneficiary')` on every linked vendor expense; never falling back to paying-account/household splits).
- `Outing` and `OutingSet` carry frozen `publicSlug` values, leaf `Place.name`, and deterministic locality formatting (`City, ST` for US/CA; `City, Country` otherwise), while the sync script performs strict allowlist projection and CI enforces a zero-shortcode privacy guard on the generated artifact.

## Considered Options

- **Two `EntityLink` kinds (`outingTicketPurchase` + `outingTicketExpense`) plus `outingProduct`.** Rejected. Violates ADR 0007's many-to-many boundary, introduces two competing paths to the same `Expense` rows with fragile precedence, and duplicates `Expense.projectId`'s established FK + purchase-default inheritance model.
- **Name the entity `Event` (`EVT-`).** Rejected. Collides with synced Google Calendar's existing `calendarItemKind = "event"` union tag across web and Apple clients as well as audit/mail event terminology; `Outing` (`OUT-`) fits concerts, festivals, comedy, theater, sports, and dining without conflict.
- **Keep concert-only `Show` and text-only venue fields.** Rejected. Generalizing to typed `Outing` + hierarchical `Place` cleanly captures sub-venues (e.g., standalone warehouse rooms inside multi-stage grounds) and naturally extends to non-concert outings without a later schema migration.
- **Untyped polymorphic `(targetKind, targetAId, targetBId)` on `RankingComparison` or file-based R2 rank logs.** Rejected. Untyped UUIDs cannot enforce Postgres FKs against child tables like `OutingSet`, and R2 artifacts reintroduce orphan risks and concurrency bugs.
- **Naive pooled Household Consensus.** Rejected. Pooling raw comparisons lets a member with 1,000 judgments overwhelm a member with 20.
- **Persisted inline `RankingFitSnapshot`.** Rejected. At a few hundred items, MAP Bradley–Terry runs in milliseconds; revision-keyed read caching eliminates write-path contention and multi-table invalidation bugs.

## Consequences

- Three new entities (`Artist`, `Place`, `Outing`) join Cubby's entity kernel, search index, and generated clients (`pnpm generate` updates web, MCP, and Apple schemas in one pass).
- `Expense` gains one nullable `outingId` column (with `Purchase.defaultOutingId` deferred to Wave 2).
- Legacy static concert files and the local ranking CLI can be retired once side-by-side parity and privacy checks pass.
- Spotify streaming ingestion remains cleanly unblocked via `EntityExternalId` without adding Neon scrobble volume or polling infrastructure now.
