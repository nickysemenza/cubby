# Test tiers and runtime traps

[Validation policy](validation.md) owns test selection, retention, failure-first
evidence and delivery. This page owns how to run tests, the runtime traps that
make them fail for the wrong reason, and the shared fixtures.

Record per-test retention, deletion and coverage-gap reasons in the commit or
PR, not in this file. The test files show which owner covers a behavior.

## Choosing and running tests

- Run named files from the repository root with `pnpm test:file src/...`
  (paths relative to `apps/web`), PostgreSQL contracts with
  `pnpm test:postgres src/...`, and browser specs with `pnpm test:e2e <spec>`.
  Do not use Vitest's `related` or `run --changed`: selecting and running in
  one process has caused false `ui` failures.
- Pass flags without `--` (`pnpm test:postgres src/... -t 'case'`,
  `pnpm db:generate --name=x`, `pnpm test:e2e <spec>`): an extra `--` reaches
  Vitest as a literal separator and the filter does not apply.
- Verify every named path exists before invoking a runner: Vitest can ignore a
  nonexistent selector when another supplied file matches. For a named case,
  copy the exact replay selector or confirm the literal title with `rg`; a
  title inferred from a task description can select nothing.
- Read failures from `apps/web/.vitest-results.json` before deciding what to
  change; do not rerun an unchanged tier to rediscover them. Local Vitest runs
  share that path across projects, so serialize them until the previous report
  has been read or copied to an ignored artifact.
- Report only the files and cases the run exercised. Skipped, pending and
  empty selections are not validation evidence.
- Do not overlap PostgreSQL and E2E locally: they contend for containers,
  workerd, browsers and database connections. For changed workspace packages,
  run the affected package test; a cross-package contract change may need its
  consumers too.
- Test subprocesses invoke Node or the installed tool directly and inherit the
  needed parent environment. Never invoke a package manager from a test: its
  dependency verification can install or prune modules under concurrent suites.
- Run the web `typecheck` after the final test fixture or query edit, even when
  the runtime test passes. `typecheck:app` excludes every test file, including
  browser previews.
- Keep database regressions scoped to the failure: one sort/page-boundary case
  establishes stable order without enumerating every field and direction.

## Vitest projects and CI retries

`pnpm test` runs the fast projects (`unit`, `mcp-contract`, `ui`,
`capability`, `scripts`, `packages`). `integration` and `workers` need
services; CI's `vitest-ci` target runs every merge-gate project. `preview` is
opt-in; `live-eval` is never part of the gate.

Node units finish before tooling, packages and MCP contracts so shared workers
reuse their project's import graph. UI runs next, followed by capability and
Worker projects together, then integration. Integration retains its own group
and per-file database leases.

CI retries a failed Playwright test, or a failed test in a service-backed
Vitest project (`integration`, `capability`, `preview`, `workers`), once.
Node unit, UI, tooling and package projects never retry, and nothing retries
locally. A test that passes only on retry is reported flaky. The second time a
test is reported flaky, fix or delete it; record the named failure and the
deleting commit in a GitHub issue so it can be restored once fixed. Do not skip
it in place, and never raise the retry count.

## Vitest runtime traps

- `fsModuleCache` does not key on `import.meta.glob` matches. After a merge or
  branch switch adds or removes matched files, a missing loader (for example
  `No operation module loader` from `operation-handlers.server.ts`) can be a
  stale transform. Run `pnpm --dir apps/web exec vitest --clearCache` before
  diagnosing it, and never weaken loader admission.
- Browser preview discovery stays under `src/`. Workspace symlinks in
  `node_modules` can lead back to the repository or old worktrees and must not
  become duplicate entries.
- The `ui` project shares module state between files. Its teardown clears
  Sonner notifications as well as React trees.
- Auth configuration tests await each constructed instance's `$context` inside
  the invocation that supplied its bindings. Better Auth starts async plugin
  initialization; checking only synchronous options leaves work running when
  Vitest closes its console. Do not suppress console errors or add delays.
- Keep pure logic imported by standalone Node subprocesses in alias-free `.ts`
  files; Vitest applies the app aliases, subprocesses do not. Temporary
  subprocess workspaces declare their module type. Build-provenance fixtures
  clone their synthetic Git template with Git rather than copying `.git`.
- Decision-batching model fixtures answer by question ID, not enumeration
  position; reverse the returned order to exercise keyed routing.
- MCP budget-policy tests wait for the in-memory SDK handler to start, then
  advance a fake clock across thresholds. A wall-clock sleep turns a busy CI
  event loop into false timeouts. Drain late work before restoring real time.
- Daily aggregation fixtures keep same-day rows on one recent household day;
  wall-clock minute offsets can straddle midnight.
- A virtualized table mounts only its window (the jsdom harness supplies real
  viewport dimensions); fixtures asserting every row must fit it.
- Direct component tests of feature-backed pickers call `installFeatures()`
  from `~/features/registry` themselves.
- Upload and photo-finalization tests running in Node configure
  `captureBackgroundQueue`. Image processing always schedules work; assert the
  durable jobs and captured wakeups, and drain only when the scenario needs the
  consumer. Do not suppress the queue with persisted settings.
- When adding editable fields, complete editor-test record baselines including
  nullable output projections, and run the untouched-submit regression: an
  absent baseline makes an untouched form look changed. Optional nested form
  controls stay unmounted until requested, because mounting a numeric
  controller can turn a null parent into a dirty object.
- When removing shared UI bindings, render every affected header branch or run
  the app typecheck; helper tests and lint do not prove the header renders.
- Detail renderer tests assert the continuous page (every section reachable,
  empty sections keep headings and actions); a section matrix renders once per
  entity.

## Required component-browser tests

The `capability` Vitest project runs the roster in `requiredCapabilityTests`
(`apps/web/vitest.config.ts`): production renderers in headless Chromium with
the real Tailwind CSS. It is part of `pnpm test` and the CI Vitest shards,
which install Chromium first. Other `**/*.preview.test.tsx` files stay opt-in
through `pnpm --dir apps/web test:preview` and are not merge-gate coverage until
added to the roster. Select a required owner with
`pnpm test:file <path> --project capability`; otherwise a workspace link can
also match the optional `preview` project. CI shards upload browser failure
attachments (`.vitest/attachments/`) for the merged report.

Shared list, table, card, detail and photo-review presentation has one owner
here: populated, empty and loading states, responsive layout, overflow, focus
and interaction state. Use actual declarations, column modules and renderers
with schema-valid responses through the existing operation seam. Record
outbound requests; do not build a second filter engine. A capability matrix
replaces route × viewport × state copies. Native previews keep real layout,
media queries, scrolling and observers.

Keep server inclusion and exclusion, full-filter totals and stored effects at
the real HTTP or PostgreSQL boundary, and keep a small real-browser composition
suite for navigation, history, inspectors, grouped loading and retry, asset
rendering and consequential edits. Component responses cannot establish those.
Use the `ui` jsdom tier for a failure that does not need native browser
behavior; do not cover the same capability in both tiers.

Disclosure previews wait for visible content after opening: the body mounts
before its entrance opacity transition finishes.

## Playwright E2E

### Build and serve

- Playwright and the workerd harness serve the built Worker. Nx's
  `@cubby/web:build-cf` alone decides whether it is current (a content-keyed
  cache hit or a rebuild). `pnpm test:e2e` and the browser Nx targets run it
  first; `test:e2e:ci:desktop` does not, so run
  `pnpm --dir apps/web run build:cf` after source changes before a focused
  replay with that script. A harness never rebuilds.
- There is no per-worktree harness lock: a rebuild while another suite in the
  checkout runs replaces the Worker under it, so finish edits first. The only
  machine-wide lock (`apps/web/tooling/dev-services/harness-lock.ts`,
  `/tmp/cubby-native-device`) serializes simulator lanes (`sim-e2e.ts`).
- A spec's `test.use` of a worker-scoped option (`video`, `trace`,
  `screenshot`, launch options), even to its default, moves its tests into
  extra workers that each boot a browser, database and Worker harness. Only
  `workerdProfile` may split workers; do not add a worker option for one spec.
  Signed-out specs use the test-scoped `test.use({ signedIn: false })`. Gmail
  specs are named `gmail.*.spec.ts` so the one-worker `Gmail profile tests`
  project runs them together.
- Record video with `CUBBY_E2E_VIDEO=1`. Navigation annotations retain elapsed
  and response/readiness phases; optional CPU and resource profiling belongs
  to `tooling/checks/navigation-performance.ts`, outside correctness journeys.
- A standalone Playwright request context inherits project storage state unless
  it sets empty cookies and origins.

### Waiting for readiness

- Hydration waiting polls the authenticated shell's hydrated marker on
  animation frames. Keep that single DOM condition; do not nest an auto-waiting
  locator assertion inside `toPass`.
- Goal-driven journeys wait for the record's editor defaults and requested
  picker options before asking the decision model to act. For repeated
  targetless taps, open the known picker with SDK locators. Readiness waits do
  not replace stored-data read-back, and never treat a caught model error as
  success.
- Secondary record actions live in the header overflow. Navigate with
  `gotoDetailActions` using the action as its ready locator, or call
  `openDetailActions` first, including after returning to the same record.
  Never use a hidden secondary action as the hydration marker. Closed overflow
  owners stay mounted, so select the visible popover.
- Responsive table toolbars mount desktop and phone branches during SSR. Use a
  retrying `toHaveCount(1)` and `toBeEnabled()` before a strict search action;
  do not use `.first()` or a sleep.
- Disclosure bodies mount only after opening. Explanation journeys open
  Technical details before asserting rule identifiers. Lazy quality
  explanations wait for the row's loaded assessment; a new record with no
  publication reveals the empty Quality column.
- Between tooltips, scope to the target's tooltip and `[data-open]`; the
  previous one stays mounted while closing.
- Fast header pointer probes wait for the dnd-kit target announcement before
  release. RTable's placeholder transition can eat clicks, so cell-edit tests
  retry opening and filling as one action. After a column customizer removes
  its focused row, a retry must require the full order unchanged and stop once
  the expected order appears; never repeat a relative move.
- Native relation journeys wait for the destination detail marker; a
  successful tap is not navigation. Await card and ancestor animations before
  recording a geometry baseline. Scope CPU throttling to the guarded race.

### Locators

- Testing Library role queries match string names exactly by default; `exact`
  is a Playwright option.
- Use `chooseOption` for enum Pickers rendered as button comboboxes;
  `selectComboboxItem` fills a searchable entity Picker input.
- Choose a visible matching link, not the first DOM match: collapsed and
  responsive branches keep hidden duplicates. When a name appears on links to
  several entity kinds, combine it with the canonical href.
- Scope by the owning named region: recipe ingredients through the
  Ingredients region, relationship links through their section, sidebar
  assertions by the section's own heading. Relation-table links target the
  visible record href; shortcode metadata can be mounted but hidden. Assert the
  container is unique instead of using `first()`.
- A row filter's `has` locator is relative to that row. Shopping-list quantity
  assertions scope to the Ingredient row's Need cell.
- Name the dialog: date popovers also use the dialog role and can stay mounted
  while closing.
- Rows with interactive facts expose a title identifier; navigate by it, not
  the aggregate row, whose center can hit an explanation control. Use
  `openCellExplanation` when the explanation rail's host column is not known.
- Table record-identity links open an inspector. Follow Open full details or
  navigate directly for full-record assertions.
- Sort with the named Sort by button: a header click can open its menu. Open
  Filters before clearing predicates. Compare column order by `data-column-id`.
- Grouping journeys use the visible list Group control.
- Locate saved collection rows by value; a combined edit can reorder them.
- Dismiss a modal inspector before using the toolbar beneath it; never bypass
  focus containment with hidden-role queries or forced clicks. Compare related
  layout bounds in one browser evaluation.

### Requests and RPC results

- workerd drops an idle keep-alive socket after 5s while Playwright reuses it,
  so the fixtures retry an idempotent `page.request`/`request` call once on
  `ECONNRESET`. A POST or PATCH is never replayed.
- Browser diagnostics require decoded RPC success, not HTTP 200. Reuse
  `operationResult` in `apps/web/tests/e2e/support/dispatch-wire.ts`: single
  responses need `ok === true`; streamed NDJSON items need both settlement
  `r.ok` and operation `r.value.ok`. Decode the write's success (for example an
  `suggestion.reviewBatch` applied item) before storage read-back; events such
  as member Feedback persist before the application transaction commits.
- After a browser write, use `performOperation` from the same module when
  direct read-back needs the commit. Poll only genuinely eventual work.
- Browser dispatch can batch concurrent queries. A mock that parses one
  envelope uses `unbatchFor`; count operation attempts separately from
  transport fallback.
- Request-correlation fixtures use a valid `cf-ray` (hex, optional colo).
- Request interception disables Chromium's HTTP cache. Scope synthetic retailer
  documents to the retailer page, install interception just before the action
  that needs it and remove it before later navigations. When holding a
  response, release its gate and await `page.unrouteAll({ behavior: "wait" })`.
  Table-row fixtures for selection actions include TanStack's `row.id`.
- Image prerequisites upload synthetic bytes to the worker's object store;
  never fulfill app image URLs with page routes. Assert decoding as well as
  visibility. A spec may declare `objectStoragePublicUrl` for an HTTPS source
  identity; its transport must forward to the stored bytes.
- Retired-route status contracts use `request.get`; browser scenarios own
  visible not-found behavior.
- Follow a destination link the journey already exposes, and assert that
  `performance.timeOrigin` is unchanged for in-app transitions. Keep document
  loads only where they own direct-link, SSR or persistence regressions.
- Status assertions on bootstrap requests include the response body. Explicit
  screenshots are for visual comparison or demo output only.

### List URLs and filters

- Entity-list search uses the generated `searchQuery` key; build declared
  column filters with `entityListHref`. Other list URLs use the descriptor's
  declared `urlKey` (for example `q` on Expense and Purchase search). Obsolete
  aliases are dropped by route validation and leave an unfiltered list.
- Assert the active filter control and include unrelated records with a small
  page size; an ignored filter can pass on a small local corpus. Fuzzy search
  can include neighbors, so assert intended records, not exact totals.
- Infinite entity lists ignore `pageSize` in the URL. Unloaded-selection
  fixtures must cross the real default page boundary and hold the next page.
- Filter journeys verify rows and URL state after reload or history
  navigation. An open editor and an active chip can share a label.
- A create-dialog journey that knows its record name scopes the background
  list with `searchQuery` while opening `?create=true`.
- When changing shared list view controls, update interaction tests for every
  consumer, including USDA lists.

### E2E fixtures and derived work

- An isolated E2E login has no linked member LedgerParty. Call
  `ensureMemberParty(page, name)` from `tests/e2e/fixtures/core.ts` before a
  member-scoped surface such as Mail import.
- E2E `createFixture`, `createEntityFixture` and `createFixtureGraph` return
  only an identity; assertions still load real projections. Create searchable
  picker records through `createEntityFixture` so the SearchDocument exists,
  and wait for the picker's search response before selecting.
- Use `createEntityFixtures` for a same-kind cohort and `createFixtureGraph`
  for a mixed prerequisite graph: both commit once and settle projections
  once. Its callback's transaction database resolves shared brands with
  `resolveProductBrandName`. Keep fixtures with intermediate browser reads
  outside the graph, and run work that consumes the committed graph (recipe
  costing, proposal publication) after it. Independent journeys use separate
  graphs.
- After a browser write, call `drainDerivedRefreshFrontier(db)` before a direct
  serializable import such as `recordSourceTransactionRecords`; the offline
  search pump can otherwise fail it intermittently.
- Suggestion fixtures publish proposals after commit and drain their registered
  publication before asserting visibility. Never drain after a stale-support
  edit or member decision to hide an authority-gate failure.
- The offline browser pump accelerates deterministic rebuilds. A journey that
  asserts the interval before the next pass overrides `e2eDerivedRefresh` with
  a plain `provide()` fixture so the pump cannot repair what it asserts.
- Seed incidental prerequisites through fixtures, using the authenticated
  request context before any page load, instead of repeating unrelated create
  and search journeys.

### Reports and logs

CI artifacts and trace modes are in [CI](../ci.md#test-lanes). A failed E2E
test attaches the harness's scrubbed workerd logs (`harness.getLogs()`); the
local reporter keeps them in `playwright-report`. Each Playwright worker prints
`<origin>/cdn-cgi/local/explorer` at startup, so a paused (`PWDEBUG`, headed or
`--ui`) test can inspect Durable Object, queue, workflow and R2 state while the
worker lives. Local native runs keep their `sim-e2e` artifacts.

### Workerd test runtime and profiles

Vitest projects never start the built Worker; CI builds it only for browser
shards. The `workers` project runs source modules in workerd through the
Cloudflare pool. Agent and Worker journeys belong in Playwright; a PostgreSQL
rule behind them belongs in an integration test that injects bindings with
`setCfEnv`.

The built runtime takes module membership and types from the native build
manifest. Its JavaScript discovery glob may combine those entries only after
checking that the files on disk match the manifest's ESM set exactly; otherwise
it retains individual rules. Sourcemaps stay outside the runtime module graph.

A runtime borrowing a `withTestDb` database closes in `afterEach`, before the
next reset; `afterAll` is too late and leaves unowned sessions that fail reset.
Tests that open independent database runtimes drain their server sessions
before reset: pool shutdown can finish before PostgreSQL removes the backend,
so identify them by tag or captured backend IDs and wait. Never terminate
unowned sessions to hide a cleanup failure. Reads that need a separate pool use
`createPostgresPool` from `tooling/postgres-pool.ts` and await `pool.end()` in
`finally`; it drains evicted sockets that a bare `Pool.end` can leave open.

A profile (`WORKERD_PROFILES` in `workerd-harness.ts`) routes each production
queue consumer to one of:

- `real`: the built Worker's own consumer, with production settings except
  `max_batch_timeout: 0`.
- `dropped`: `local-offline-peers` acknowledges and discards each message.

Choose the declared profile that exercises the real boundary. Durable Objects
are real in every profile, and the harness seeds the synthetic USDA release.
Starting a profile throws when its routes and the Worker's queue consumer names
differ; that check covers consumer names only, not producers or other
bindings. Scripted model and capture seams verify orchestration, not live
research quality or Gmail authorization.

The `Purchase import agent` project (`tests/e2e/purchase-import-run.spec.ts`,
`workerdProfile: "purchase-agent"`) drives the browser against a scripted model
and gateway; `e2eRuntime.purchaseAgent` loads each test's script. It runs in CI
as an optional job (`pnpm --dir apps/web test:e2e:ci:purchase-import`).

- Derive inference expectations from `importRunAgentManifest`. The gateway
  answers OpenAI and Anthropic tool streams; Mail settlement scenarios await
  the audit response before asserting terminal Run status.
- Hold the model with a `{ gate }` step to observe a live Run; scripts use
  `currentRunId` for a Run the browser starts. Prefer this project for
  anything a Run or Purchase page shows.
- Generate an item title once per fixture and reuse it (tests share a worker
  database). Completed Mail report fixtures assign their Emails to the Run.

## Test and dev data factories

One layer builds data for Vitest, E2E and the dev corpus:
`apps/web/tooling/factories/`. `buildEntity(entity, overrides, { faker })`
returns the parsed create input; `DOMAIN_DEFAULTS` supplies only the fields a
create needs beyond its schema defaults. `createEntity(context, ...)` writes it
through the entity kernel. A factory never defaults a relation id. E2E specs
call `createEntityFixture` and keep domain seeders in `tests/e2e/fixtures/*.ts`.
`seedBaseWorld` seeds Home and the taxonomy roots for every lane.

Faker fills only fields nothing asserts on, from a per-test seed (E2E title
path, `testFaker()` in Vitest, seed 1 for dev). A name a locator or assertion
uses is an override shaped `${label} ${deterministicToken(...)}` (`uniqueName`
in E2E). Shortcodes come from `@cubby/shared`, UPCs are valid literals, and
retailer corpora, statement CSVs, costing, nutrition and scenario states stay
literal. E2E records a `faker-seed` annotation; `testFaker()` prints its seed
on failure. `build:cf` fails if Faker reaches the Worker bundle.

Repository fixtures:

- Construct domain fixtures through the `createRepoEntity` writer roster, or
  the owning `create…Fixture` and `make…Input` helpers, so required defaults
  survive. Setup that consumes only IDs uses `createRepoIdentity` or
  `createProductIdentityFixture`.
- Do not substitute `insertWithShortcode`: it skips writer defaults and
  reference resolution. Create a valid record first and update storage only for
  a historical or invalid state the writer cannot express.
- Create Runs with `ensureRun` and an actor. For member-scoped purposes, link a
  member LedgerParty's `userId` first. Seed paused or failed states by updating
  the created row; build progress with its owning schema. System scheduling
  tests seed `systemActor().userId`.
- Evidence-revision and withdrawal fixtures set an explicit initial
  `observedAt`; a wall-clock default mixed with fixed revision dates eventually
  inverts the chronology.
- Equivalence fixtures assert that the changed input actually applies before
  comparing outputs, so a broad scope cannot hide a missing predicate.
- Plan and filter-oracle probes use production core reads; query-scope probes
  inspect complete SQL templates, not truncated telemetry.

Keep kernel fixtures declaration-backed. Table-derived insert schemas omit
virtual inputs and declaration defaults, and `drizzle-seed` writes directly to
tables; neither replaces `buildEntity`/`createEntity`.

### Migration rehearsals

Use `withMigrationDatabase` (`apps/web/tooling/test-database-lease.ts`) for
migration regressions. It owns an empty IntegreSQL lease, connection setup and
cleanup; the current-schema Vitest template cannot test a predecessor. Apply
boundaries with `migrateDatabase` from `tooling/db-migrate.ts` and exact
`through` folder names under `apps/web/drizzle/`. Keep predecessor-schema
fixtures and preservation assertions in the test; credentials, database names
and CREATE/DROP lifecycle belong to the lease.

Rehearse from the deployed prefix through the canonical migration. Delete a
rehearsal once production has applied its migration and the schema read-back
is verified; domain write and read-back tests then hold its invariants.

## Local input-first journey checks

These checks run against disposable local databases and synthetic evidence. Start
at the same boundary a person uses: a photo file, CSV row, browser page, or app
control. Seed only prerequisites that the journey cannot create itself, such as
the signed-in member, a configured account, or an existing item being matched.
Assert the final linked records after the review action, not just an upload or
an agent message. Keep raw household exports, real entity codes, and production
screenshots out of fixtures and test reports.

### Product identity and settlement

| Journey in [product identity](../guide/product-identity-journey.md) | Local check and actual input                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Seeded prerequisites                                                      | Current boundary                                                                                                                                                                |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Direct photo, no run; manual Product                                | [`photo-group-review.spec.ts`](../../apps/web/tests/e2e/photo-group-review.spec.ts) opens the Product create dialog and uploads synthetic item and label PNGs                                                                                                                                                                                                                                                                                                                                                      | Signed-in test member                                                     | Web creation and persisted image roles; native direct attachment still needs a simulator journey                                                                                |
| Photo inventory run                                                 | `pnpm test:e2e:sim -- --headless --photo --purchase` uploads synthetic PNG bytes through native APIs, adopts synthetic descriptions, submits scripted groups through the `run.propose_groups` MCP tool (no agent run), and approves in Chromium; `photo-group-review.spec.ts` checks a selected two-group batch in the browser                                                                                                                                                                                     | Signed-in member, isolated database, local object storage                 | Tests the non-AI pipeline and review; grouping quality is `pnpm --dir apps/web eval:agent-models`, and physical iPhone interaction is a separate check                          |
| Retailer order and Product match                                    | `prepare-commit.integration.test.ts` owns exact-ASIN reuse and committed Product binding; `report-slot.unit.test.tsx` drives the actual prepared form with two exact suggestions, trade, explicit second choice and confirmation                                                                                                                                                                                                                                                                                   | Synthetic Vendor/account and Product identities                           | SQL and renderer owners preserve writes and request assembly. Conflicting-choice HTTP/native-browser composition and merge between preparation and approval are deliberate gaps |
| Gmail order event                                                   | [`gmail.input-first-import.spec.ts`](../../apps/web/tests/e2e/gmail.input-first-import.spec.ts) connects Google through real OAuth, discovers MIME evidence using exchanged credentials and checks exact retained content with no economic writes. `purchase-import-run.spec.ts` separately owns saved-mail → Run → committed Purchase navigation/read-back; `purchase-emails.spec.ts` owns review and Gmail-original navigation                                                                                   | Offline Google provider and signed-in member                              | Callback and credential-backed acquisition are real. Triage is injected; live Google/model quality and the joined OAuth-to-prepared-approval composition are separate gaps      |
| Monarch statement transaction                                       | `finance-evidence-journey.spec.ts` owns statement source navigation; `financial-booking-review.spec.ts` owns booking approval; `import-order-convergence.integration.test.ts` owns statement-first arrival and conserved money. `purchase-split-settlement.spec.ts` retains real split review; `purchase-settlement-candidates.integration.test.ts` owns signed refunds and stale refusal                                                                                                                          | Synthetic financial account because CSV cannot establish account identity | Browser source/booking/allocation controls remain. Their composition with the same OAuth household and refund-specific HTTP composition are deliberate gaps                     |
| Native statement review contract                                    | [`source-transaction-record.integration.test.ts`](../../apps/web/src/server/domains/transaction-import/repo/source-transaction-record.integration.test.ts) previews, maps, pages, commits, and replays synthetic CSV through the native HTTP contract                                                                                                                                                                                                                                                              | Signed-in test member and synthetic rows                                  | The server contract and both Mac file-selection/review arrival orders are covered; the iOS simulator input journey covers file selection, review and approval                   |
| Financial evidence and reviewed ledger corrections                  | [`catalog.integration.test.ts`](../../apps/web/src/server/mcp/catalog.integration.test.ts) proves public intake preview/replay purity; [`statement-spending.integration.test.ts`](../../apps/web/src/server/domains/transaction-import/repo/statement-spending.integration.test.ts) proves statement booking, durable decisions, replay, splits and baseline drift; [`finance-evidence-journey.spec.ts`](../../apps/web/tests/e2e/finance-evidence-journey.spec.ts) verifies reviewed ledger corrections over HTTP | Signed-in test member; synthetic owned accounts and bookings              | CSV parsing belongs to the client skill; Cubby retains normalized evidence and protects money, attribution, review and replay                                                   |
| Explicit receive and later recount                                  | Wardrobe run verifies that order import leaves stock unchanged; [native fieldwork API E2E](../../apps/web/tests/e2e/native-fieldwork-api.spec.ts) commits and rejects a stale native recount over HTTP                                                                                                                                                                                                                                                                                                             | A location with two stock rows for recount                                | The wardrobe run creates its room and initial inventory through the entity writer; a photo-to-optional-receive UI check remains                                                 |

The Gmail check covers the real Connect control, OAuth callback and token
exchange against an offline Google provider, then checks retained MIME content
with no economic writes; it does not measure live Google or model quality.

The headless photo and wardrobe runs are regression checks for Cubby's non-AI
contracts, not model scores: retailer reader and photo model seams are
deterministic and identity judgment is scripted through `publishProductPair`.
Use a separate live import-run agent trial for extraction quality and wall
time. The wardrobe run verifies that:

- subject-lift jobs wait for an Apple device even when the cloud description
  marks a label ineligible;
- order preparation names the seller explicitly, creating or reusing the
  Vendor through the import contract on import, replay and duplicate capture;
- a duplicate capture with a conflicting line amount yields a conflict finding
  and preserves the original Expense and settlement; identical lines are a no-op;
- after merge there is one live Product with item and label Images, one
  InventoryEntry, one Purchase and Expense, a posted FinancialTransaction and
  one allocation.

Browser steps record MP4s with the pinned `playwright-recorder-plus`; await each
recorder's `finalized` before attaching it. The loops run the built Worker in a
local Wrangler harness with isolated PostgreSQL and a local R2 binding per run.
Only external bindings are offline: one local peer handles USDA, UPC and the
inactive purchase agent and acknowledges background queues. Photo journeys
create their Products from the uploaded photos.

### Other documented core journeys

| Documented journey                                                 | Local browser check                                                                                                                                                           | Actual user action exercised                                                                                                                                                                            | Gap to close                                                                                                |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [Inventory recount](../inventory-audit.md)                         | [`native-fieldwork-api.spec.ts`](../../apps/web/tests/e2e/native-fieldwork-api.spec.ts) (server contract; the recount UI is native)                                           | Snapshot a bin, reconcile it, and refuse a stale snapshot                                                                                                                                               |
| [Product relationships](../entities.md#product-relationship-route) | [`relationship-discovery.spec.ts`](../../apps/web/tests/e2e/relationship-discovery.spec.ts)                                                                                   | Review a relationship and navigate connected records                                                                                                                                                    | An input-first Purchase/stock relationship path without seeded relation rows                                |
| [Garden](../garden.md)                                             | [`garden.spec.ts`](../../apps/web/tests/e2e/garden.spec.ts)                                                                                                                   | Create a planting, edit it, log a journal entry, and see its photo                                                                                                                                      | Native camera capture and whole-season planning input                                                       |
| Recipes and meals                                                  | [`create-recipe-full-flow.spec.ts`](../../apps/web/tests/e2e/create-recipe-full-flow.spec.ts) and [`meal-nutrition.spec.ts`](../../apps/web/tests/e2e/meal-nutrition.spec.ts) | Create and use recipe/meal controls                                                                                                                                                                     | A single source-file-to-meal journey without injected extraction artifact                                   |
| [Projects and household work](../household-contribution-ledger.md) | [`project-tracker.spec.ts`](../../apps/web/tests/e2e/project-tracker.spec.ts)                                                                                                 | Add and navigate a Task                                                                                                                                                                                 | Full contribution attribution through Project, Task, and Expense                                            |
| Label nutrition review                                             | [`label-nutrition-review.spec.ts`](../../apps/web/tests/e2e/label-nutrition-review.spec.ts)                                                                                   | Compare a detected proposal with the source photo and previous nutrition, edit it, Cancel without replacing stored values, then Save and reload without another prompt for the accepted analysis        | Detection is supplied deterministically; live label extraction and native review acceptance remain separate |
| Cookbook import                                                    | [`cookbook-photos.spec.ts`](../../apps/web/tests/e2e/cookbook-photos.spec.ts) and [`cookbook-bundle.spec.ts`](../../apps/web/tests/e2e/cookbook-bundle.spec.ts)               | Upload a synthetic EPUB or incomplete `.cookbook` bundle, import a recipe, retry its failed photo attachment, reselect the bundle without duplicating the imported recipe, and load the persisted photo | Cover through extracted recipe to meal in one run                                                           |

This table is a coverage contract, not a claim that every row is complete.
When adding a journey, keep the original input in a synthetic fixture, minimize
pre-created records, assert the durable final graph and replay behavior, and
update the gap column only after that local check passes. Browser videos and
simulator captures stay in ignored local artifacts.

### Run the current Product checks

```sh
pnpm test:e2e:sim -- --headless --photo --purchase
pnpm test:e2e photo-group-review.spec.ts
pnpm test:e2e shelf-triage.spec.ts
pnpm test:e2e native-fieldwork-api.spec.ts
pnpm test:e2e gmail.input-first-import.spec.ts
pnpm test:e2e purchase-split-settlement.spec.ts
pnpm test:e2e cookbook-bundle.spec.ts
pnpm test:e2e label-nutrition-review.spec.ts
```

`pnpm test:e2e` builds the web Worker first; see
[test tiers](validation-tests.md#build-and-serve) and the
[validation policy](validation.md) for the merge gate.

### Available native input checks

The iOS input journey selects a real Files CSV, reviews account and row
choices, uploads 25 synthetic photos through the authorized Library grid,
closes the upload sheet while work continues and reopens the import. Stored
read-back checks the transaction and account, every original photo digest,
capture dates and library sightings, current cloud-description jobs, and no
automatic Product, Inventory, Expense or transaction write. Group review is
web's (`photo-group-review.spec.ts`). Run it on an unlocked host and retain the
sealed artifact; it does not establish every arrival order, live provider
quality or physical-device background scheduling.

```sh
pnpm test:e2e:sim -- --input-journey
```

The backend arrival-order matrix covers retailer capture ordering without a Mac
UI run; [Mac import checks](../../apps/web/tooling/mac-import-e2e.md) cover
fixture signing, host requirements and artifact boundaries. The same journey
runs on the hosted simulator job, which keeps checksum-listed evidence in its
run bundle:

```sh
gh workflow run journeys.yaml --ref "$(git branch --show-current)" -f journey=simulator-inputs
```
