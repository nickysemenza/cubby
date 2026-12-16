# 🥡 cubby

A household system for one two-person home. It connects the pantry and recipes, meals and nutrition, belongings and locations, the garden, projects and upkeep, and the money behind all of them across the web app, native iOS and macOS apps, the Cubby Capture Chrome extension, Apple Calendar, Gmail discovery, and MCP agents.

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/nickysemenza/cubby)

Cubby is built for our home and nobody else. There are no sign-ups, no tenants, no billing, no social features, and no App Store distribution. The native iOS and macOS app ships through internal TestFlight.

## Ethos

### We build Cubby for our own home

The developer is also a household member. Optimize for the time we spend using, maintaining and fixing Cubby together. Prefer one working setup, useful defaults and a quick path from a surprising result to its evidence, a correction and a way to verify the fix. Keep those tools close to the record and out of the way during everyday use.

Before adding a separate build, admin screen, configuration option or service, name the problem it solves for this home. Test the path we actually use, including the installed client. A shared home still has distinct members, private sources and decisions that belong to each person.

### It just works automatically

Gmail discovery, bank statements, and closet photos ingest, classify, itemize, reconcile, and fill fields automatically. Reversible writes happen quietly in the background without waiting on a member.

### Dynamic layering

Set a fact once at its natural level and let it flow down. Category and Vendor context resolve Spending Category and Project on each Expense. For example, milk at a cafe becomes Coffee, food defaults to Household, and tax and shipping follow their items. Cardholder and funding periods fill Purchase purchaser, Expense funder and beneficiary, and Inventory owner. Parent Projects and Product Categories flow defaults into child Tasks and Products, and linked Products supply ingredient cost and nutrition evidence. Every derived value shows "Why this value" and can be overridden locally without breaking the layer above.

### Small Needs you and standing answers

A standing answer applies to records with the same evidence. Put decisions that block a meaningful outcome in Priority. Show all optional questions below it in Work, expanded and grouped, and link them from the affected records. Ask again only when new evidence changes the answer.

### Awesome without overkill

One Cloudflare Worker runs the web app, API, MCP server, Gmail discovery, queues, and maintenance. Neon PostgreSQL sleeps overnight from 23:00 to 07:00 Pacific. AI calls run on a funding-first ladder across free credits and plans before paid billing. Native Cloudflare bindings replace extra services, and daily screens never require knowing the underlying schema.

### Recover quietly

Show the last good result while work catches up. Mark stale values, show when Cubby will retry and offer an action only when it helps. Keep diagnostics one step away.

### Break and simplify in place

There are no external API consumers to protect. Refactor, rearchitect, or break contracts, schemas, and internal layers in place whenever a cleaner model beats carrying compatibility shims or legacy paths. Preserve accepted household data through migrations, then delete the old code.

## What it does

- **Food, recipes, and nutrition.** Recipes join to stocked Products, staples, unit mappings, and USDA FoodData Central for per-person meal nutrition and recipe cost. Import recipes from URLs with Browser Run scraping or from EPUB cookbooks.
- **Belongings, photos, and QR labels.** A nested Location tree holds Inventory with printable QR labels, barcode scanning, and deliberate recounts. Photograph a closet or shelf for photo inventory Runs and Visual identify against existing Products.
- **Orders, mail, and documents.** Gmail discovery, the Cubby Capture Chrome extension, Shop MCP, receipts, and bank statements converge on the same Purchase. Cubby Capture runs in a member's own signed-in Chrome session (with post-DOM classification, URL sanitization, and fingerprinting in shared Rust/WASM) to capture order pages, discover missing or unitemized orders on order lists, enrich product photos and details, and clip recipes or PDFs. PDF invoices and manuals are indexed with OCR and Cloudflare AI Search.
- **Money and spending.** `Expense` is the single spend ledger. Contribution reports compare each member's outlay, transfers, and consumption, spending views split orders line by line, and cash-flow projections add planned expenses and project estimates.
- **Projects, upkeep, and garden.** Track renovations, annual maintenance, task dependencies, and tool cost per use. Plan garden beds, track plantings from sowed to finished, and log dated notes and harvests with photos.
- **Calendar, Reminders, and two-way CalDAV.** A 7-view calendar combines meals, tasks, expenses, and project spans. Two-way CalDAV, Apple Reminders (`VTODO` lists), and `webcal://` feeds run from a SQLite Durable Object so Calendar.app and Reminders.app never wake Neon.
- **Multimodal search.** Global search combines PostgreSQL full-text and trigram matching with 512d EmbeddingGemma 2 text and photo vectors, BGE reranking, PDF AI Search, and visual photo similarity.
- **Agents and MCP.** In-app Pi and external Claude Code or Codex sessions share one OAuth MCP contract, identical tool authority, and the household playbooks in [.agents/skills/](.agents/skills).

## Tenets

These are standing decisions. Any proposal that contradicts one is rejected.

1. **Trusted two-person home.** Share household records by default. Respect consent and private sources. Keep transaction locks, duplicate protection and recovery behind the scenes.
2. **Inventory is a ballpark, not a ledger.** Cooking a recipe, logging a meal, or importing an order never deducts or receives stock. Only a deliberate recount updates counts.
3. **All money lives on `Expense`.** Spend is always `SUM(Expense.cost)`. `Purchase.statedTotal` is a reconciliation cue, never summed, and card transactions are settlement evidence rather than spend.
4. **Product is the shared hub.** Products connect purchases and inventory to ingredients, package sizes, labels and USDA references. A diary entry can also record food directly. Show known subtotals and identify the missing foods most likely to change them.
5. **Cubby acts first, accepted history stands, and nights stay quiet.** [Agent write authority](docs/adr/0031-member-sessions-answer-record-gaps.md#authority) and [open work](docs/guide/work-queue.md#open-work) govern automatic writes, [accepted history stands](docs/adr/0032-accepted-history-stands.md), and [one answer covers its group](docs/guide/entity-connections.md#standing-answers). New automatic work waits from 23:00 to 07:00 Pacific so Neon can sleep.
6. **Never retain unrelated mail bodies.** Keep sender, subject, and received date for every scanned Email, and drop body and attachments when unrelated.
7. **Awesome without overkill.** Keep rare imports interactive. Extend an existing workflow before adding a new one. Share code when a second real use removes duplication. Keep daily and device-specific actions native. Link directly to web reviews for rare complex decisions.
8. **Browser work belongs to Runs.** Give AI the goal and the current page. Let it choose each authorized step, inspect the result, extract evidence and recover when the page changes. Use shared browser tools. Avoid site-specific parsers, selectors and click scripts. Enforce access and ledger rules once across sites. When computer use succeeds in the same session and Cubby fails, treat the gap as a bug.

### Product direction

These rules guide changes to existing workflows. They do not grant agents permission to edit household records.

- Repair a money error automatically when the evidence proves a single correction, even if the total changes. Reconcile the result and keep a quiet history entry with the evidence, before and after values, delta and undo. Preserve deliberate decisions and group competing explanations into one question.
- Recalculate derived history when facts change on the same linked product or recipe. Keep logged portions, explicit edits and accepted check-ins. Refresh visible days first, finish affected history automatically and show material changes to coaching. A distinct recipe or product starts a separate history.
- Prioritize missing and incomplete purchases. Reuse existing evidence before capturing more and make repeated capture safe.

## Entities

Every entity has a permanent, case-insensitive shortcode such as `PRD-4K7M` used in URLs, QR labels, and MCP calls. Legacy `P-` and `L-` printed labels still resolve.

```mermaid
flowchart TB
  ProductCategory -- "classifies" --> Product
  Inventory -- "counts" --> Product
  Inventory -- "kept at" --> Location
  Location -- "nested inside" --> Location
  Image -- "depicts" --> Product
  Recipe -- "calls for" --> Ingredient
  Cookbook -- "source of" --> Recipe
  Meal -- "cooked or logged" --> Recipe
  Plant -- "grown as" --> Planting
  GardenEntry -- "notes or harvest" --> Planting
  Project -- "contains" --> Task
  Vendor -- "brands" --> Product
  Vendor -- "sold" --> Purchase
  VendorAccount -- "member buys from" --> Vendor
  Email -- "evidences" --> Purchase
  Purchase -- "ships as" --> Shipment
  Vendor -- "carries" --> Shipment
  Purchase -- "itemized into" --> Expense
  SpendingCategory -- "categorizes" --> Expense
  TransactionImport -- "retains" --> SourceTransactionRecord
  SourceOccurrence -- "groups" --> SourceTransactionRecord
  SourceOccurrence -- "accepted as" --> FinancialTransaction
  FinancialAccount -- "holds" --> FinancialTransaction
  FinancialTransaction -- "allocates to" --> Purchase
  LedgerTransfer -- "moves between" --> LedgerParty
  Device -- "owned by" --> LedgerParty
  Ingredient -- "bought as" --> Product
  Product -. "nutrition from" .-> USDA[USDA food]
  Product -- "seed packet grows" --> Plant
  Cookbook -- "physical copy" --> Product
  ProductCategory -- "default bucket" --> SpendingCategory
  Planting -- "planted in" --> Location
  Task -- "schedules" --> Planting
  Project -- "uses tool" --> Product
  Task -- "maintains" --> Product
  Expense -- "bought or returned" --> Product
  Expense -- "spent on" --> Project
  LedgerParty -- "funded or consumed" --> Expense
  LedgerParty -- "ate" --> Meal
  LedgerParty -- "owns" --> Inventory
  FinancialAccount -- "belongs to" --> LedgerParty
  Run -- "imported" --> Purchase

  classDef core fill:#fde68a,stroke:#b45309,color:#000
  classDef food fill:#bbf7d0,stroke:#15803d,color:#000
  classDef garden fill:#d9f99d,stroke:#4d7c0f,color:#000
  classDef work fill:#bfdbfe,stroke:#1d4ed8,color:#000
  classDef money fill:#fecaca,stroke:#b91c1c,color:#000
  classDef people fill:#e9d5ff,stroke:#7e22ce,color:#000
  class Product,ProductCategory,Inventory,Location,Image core
  class Ingredient,Recipe,Cookbook,Meal,USDA food
  class Plant,Planting,GardenEntry garden
  class Project,Task work
  class Vendor,VendorAccount,Email,Purchase,Shipment,Expense,SpendingCategory,FinancialAccount,FinancialTransaction,TransactionImport,SourceTransactionRecord,SourceOccurrence money
  class LedgerParty,LedgerTransfer,Device,Run people
```

| Domain             | Entities                                                                                                                                                                                                                                                                                                        | Role                                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Things and places  | `Product` (`PRD-`), `ProductCategory` (`CAT-`), `Location` (`LOC-`), `Inventory` (`INV-`), `Image` (`IMG-`)                                                                                                                                                                                                     | Shared catalog, unit mappings, storage tree, stock estimates, and attached photos or PDFs.            |
| Food               | `Ingredient` (`ING-`), `Recipe` (`RCP-`), `Cookbook` (`CKB-`), `Meal` (`MEL-`), USDA food                                                                                                                                                                                                                       | Recipe structure, sub-recipes, EPUB provenance, meal portions, and live nutrition or cost.            |
| Garden             | `Plant` (`PLANT-`), `Planting` (`PLT-`), `GardenEntry` (`GDE-`)                                                                                                                                                                                                                                                 | Cultivars with verdicts, dated bed plantings, and harvest or note logs with photos.                   |
| Work               | `Project` (`PRJ-`), `Task` (`TSK-`)                                                                                                                                                                                                                                                                             | Renovations, annual maintenance, task dependencies, trade defaults, and tool links.                   |
| Money and evidence | `Vendor` (`VEN-`), `VendorAccount` (`VACCT-`), `Email`, `Purchase` (`PUR-`), `Shipment` (`SHIP-`), `Expense` (`EXP-`), `SpendingCategory` (`SPC-`), `FinancialAccount` (`FAC-`), `FinancialTransaction` (`FTX-`), `TransactionImport` (`TIM-`), `SourceTransactionRecord` (`STR-`), `SourceOccurrence` (`SOC-`) | Orders, itemized spend, shipping timelines, immutable bank observations, and settlement allocations.  |
| People and system  | `LedgerParty` (`LPY-`), `LedgerTransfer` (`LTR-`), `Device` (`DEV-`), `Run` (`RUN-`)                                                                                                                                                                                                                            | Members, guests, household attribution, reimbursements, Apple devices, and coordinated work sessions. |

Field-level vocabulary and inheritance rules live in [docs/guide/terminology.md](docs/guide/terminology.md). The compiled relationship graph and delete or merge behavior live at `/entities?tab=integrity` in the app.

### Example scenarios

1. **Email order meets bank charge.** An order confirmation arrives through Gmail, creating a Purchase with itemized principal, tax, and shipping Expenses. Category and Vendor context set Spending Category and Project, tax and shipping follow their principal items, and the bank statement's FinancialTransaction later allocates to the same Purchase with status `match`.
2. **Cookbook night to meal log.** An EPUB import creates a Cookbook and Recipes whose lines resolve through Ingredients to stocked Products and USDA nutrition. Logging portions for two members computes per-person calories and cost without deducting pantry Inventory.
3. **Closet photos converge with orders.** Uploading 20 photos to a `photo_inventory` Run runs visual similarity and label OCR, proposes Products, and receives member-owned Inventory into a shelf Location upon approval. When a matching store order imports later, both merge into one Product.
4. **Shared groceries and a group trip.** One member buys a $1,200 cabin on their card. Two friends repay $300 each as negative Credit Expenses on the Purchase, and the other member records a LedgerTransfer, netting the trip Project to $600 for the household.
5. **Upkeep and garden season.** Changing a furnace filter logs a done Task inheriting trade from the yearly maintenance Project and pointing at the furnace Product. A seasonal plan creates bed Locations, a garden Project, Tasks, and a tomato Planting that later collects harvest GardenEntries with photos.

## Working on it

TanStack Start and React on Cloudflare Workers, Drizzle and PostgreSQL on Neon via Hyperdrive, R2, Rust compiled to WASM (shared by the Worker and Chrome extension for ingredient parsing, unit conversion, HTML compaction, and browser capture), a Manifest V3 Chrome extension, and a SwiftUI app.

For a product change, start in [apps/web/src/domains](apps/web/src/domains).
For example, [shipment](apps/web/src/domains/shipment) keeps its operation contracts
and browser-safe labels next to its `ui/` and `server/` directories. Tests sit
beside the code they exercise. See [how the layers fit together](docs/adr/0019-domain-first-server-layout.md).

| Path                                             | What belongs here                                          |
| ------------------------------------------------ | ---------------------------------------------------------- |
| [apps/web](apps/web)                             | Web UI, operation HTTP API, CalDAV and MCP server          |
| [apps/apple](apps/apple)                         | iOS and macOS apps, CubbyKit and the native CLI            |
| [apps/chrome](apps/chrome)                       | Capture extension sources and the Chrome and Safari builds |
| [apps/nx-cache](apps/nx-cache)                   | Worker that serves the CI cache and test reports           |
| [packages/schemas](packages/schemas)             | Wire schemas, cross-client values and shared test vectors  |
| [packages/design-tokens](packages/design-tokens) | Colors, spacing and other design values                    |
| [crates](crates)                                 | Rust libraries, Swift bindings and WASM entry points       |
| [packages/wasm](packages/wasm)                   | WASM loaders and generated binaries                        |
| [tools](tools)                                   | Repository commands, build helpers and lint rules          |

Every client and background job calls the same contracts, and every entity write goes through the entity kernel:

```mermaid
flowchart LR
  Agents(["Claude / Codex<br/>sessions"]) --> MCP["/api/mcp"]
  Web(["Web app"]) --> SSR["Pages +<br/>server functions"]
  Apple(["iOS / macOS app,<br/>cubby CLI"]) --> HTTP["/api/operations/{operationId}<br/>+ /api/uploads"]
  Chrome(["Cubby Capture<br/>Chrome MV3 + WASM"]) --> Capture["/api/capture/*<br/>(order, product, clip)"]
  Cal(["Calendar &amp; Reminders"]) --> Feeds["CalDAV, VTODO +<br/>webcal feeds"]
  Gmail(["Gmail"]) -- "discovery" --> BG["Cron +<br/>queues"]

  MCP & SSR & HTTP & Capture & Feeds & BG --> Ops["Contracts +<br/>operations"]
  BG -- "Mail import Runs" --> Pi["Pi: Mail import +<br/>photo Runs"]
  Pi --> Loader["Dynamic Workers<br/>env.LOADER"]
  Pi -. "same public MCP tools" .-> MCP

  Ops --> Kernel["Entity kernel"] --> Repo["Repositories"] --> PG[("PostgreSQL<br/>Neon / Hyperdrive")]
  Ops --> DOs["Durable Objects: images, USDA,<br/>AI funding and cache, calendar feeds"] --> R2[("R2 MEDIA_BUCKET<br/>+ Vectorize")]
  R2 -. "Event Notifications" .-> BG
  Ops --> CF["Cloudflare bindings:<br/>env.IMAGES, env.BROWSER,<br/>env.DOCS_SEARCH, env.TELEMETRY"]
  Pi & Ops --> Models(["Models: Claude and OpenAI credit,<br/>ChatGPT plan, AI Gateway, Workers AI"])

  classDef client fill:#eef6ff,stroke:#5b8def
  classDef entry fill:#f4f0ff,stroke:#8a6bd9
  classDef store fill:#f2fbf2,stroke:#4a9a4a
  classDef platform fill:#fff7ed,stroke:#c2410c
  class Agents,Web,Apple,Chrome,Cal,Gmail,Models client
  class MCP,SSR,HTTP,Capture,Feeds,BG entry
  class PG,R2 store
  class Loader,CF platform
```

Architecture and workflow guides cover [Cloudflare platform architecture](docs/guide/cloudflare-platform.md), [evidence intake](docs/guide/import-journey.md#evidence-intake), [Needs you questions](docs/guide/work-queue.md#needs-you-questions-needsyouquestion), [CronGate and background jobs](docs/guide/work-queue.md#crongate-direct-domain-reconciliation-and-background-jobs), [Work queue routing](docs/guide/work-queue.md#choose-the-executor), [Connect Calendar](docs/guide/caldav.md), and [Burn-down workflow](docs/guide/burn-down.md).

```sh
pnpm install     # install dependencies and Git hooks
pnpm dev        # local workerd + PostgreSQL with synthetic data
pnpm check      # generate, types, lint, format, knip
pnpm test       # fast web and Chrome tests
pnpm build      # restore or build the same Worker and sourcemaps used by deploy
```

Build, test and development commands prepare their generated inputs. Run
`pnpm generate` to refresh the editor after a fresh install or a schema edit.

`pnpm dev` starts PostgreSQL 17 alongside the Worker. The workspace install
provides the native binaries on macOS and Linux (arm64 and x64). On first
start Cubby applies migrations and seeds synthetic data. Later starts reuse
the files under `.cubby-dev/`. No Docker, Homebrew service or database setup
is required.

Use `pnpm dev doctor` to check readiness. Ctrl-C or `pnpm dev down` stops
both processes. `pnpm dev reset` discards this instance's database and
Worker state. Set the same `CUBBY_DEV_INSTANCE` for each command if you use
a named instance. Database tests use separate, disposable databases.

Declare a stored field once in `model.fields`, as in
[Plant](packages/schemas/src/entity-definitions/26-plant.entity.ts) and
[Garden Entry](packages/schemas/src/entity-definitions/20-gardenEntry.entity.ts).

```ts
{
  key: "notes",
  column: true,
  kind: "text",
  nullable: true,
  control: { kind: "text" },
  display: { list: false },
  validation: defaultVal(z.string().trim().min(1).nullable(), null),
}
```

- Set SQL options on `column`, e.g. `{ specialized: "minor-unit-money" }`.
  Include identity and lifecycle fields with `...recordBaseFields(idSchema)`
  or declare `id`, `shortcode`, `createdAt`, `updatedAt`, `deletedAt`. Inventory
  uses `identifiers.storageBrandOverride`. Address columns by name.
- Validation grants writes independently. Shipment stores read-only tracking
  data. Gallery accepts pending image IDs without a column.
- `fields.full: "all-updates"` includes all update fields in order.
  `fields: "stored-updates"` limits detail to stored, detail-visible outputs
  with update schemas. List exceptions explicitly, as in
  [Shipment](packages/schemas/src/entity-definitions/32-shipment.entity.ts).
- Group controls in `presentation.edit.sections`. Unassigned fields lead unless
  you place `{ id: "main" }`. Filled, required or invalid groups open on both clients.
- Singular stored references ending in `Id` supply navigation in field order.
  Plant's `ingredientId` supplies the Ingredient link. Use `r.field` for
  a different key, label, view or inverse rule. Name custom inverses on
  the target for hierarchies or multiple paths like Ledger Transfer.
  Drizzle infers ordinary joins. Keep aliases and ambiguous joins explicit.
- Plant's ingredient filter follows the inverse relationship. Specify filters
  for custom order, scope or labels. Keep delete and merge decisions on edges.
- With `storedKeywords` in the search query, mark public text or enum
  columns `searchKeyword: true` for lexical search. Keep joins in domain SQL.

Run `pnpm generate` and check migrations. Register identities once in
`values/entity-identities.ts`. Use `extensions.ports.repository: "stored"`
for plain stored create and update, or a module exporting `<key>Repository`
for custom reads, writes, search, reports or merges. Override `createEntityCrud`'s
`auditUpdateFields` only for snapshots that differ from the field model.

The generator wires reads, writes and [reports](docs/guide/operator-inspector.md#deep-inspectors).
Declare delete and merge policies on the edges. Web plugins load on demand
from `apps/web/src/domains/<kebab-case-key>/ui/plugin.tsx` (`shop` for `shopOrder`).

For a focused run, use Vite+ directly from the repository root.

```sh
pnpm --dir apps/web exec vp test run --project unit generator/artifacts.unit.test.ts
pnpm --dir apps/web exec vp test run --project unit --changed origin/main --reporter=agent
pnpm --dir apps/web exec vp test watch --project ui
pnpm --dir apps/web exec vp test run --project scripts --lastFailed
```

Use `--changed` for quick feedback. Run the relevant projects in full after changes
to generated files or WASM. Use `pnpm test:postgres` for database-backed tests.
To inspect tasks, run `pnpm exec vp run --json`. Put runner flags before the task
name, as in `pnpm exec vp run --dry-run --json build`.

After switching worktrees, `pnpm exec vp hooks status` should show an installed
dispatcher at `.vite-hooks/_`. Run `pnpm install --frozen-lockfile` in each fresh
worktree. If a clone still points to retired Husky hooks, verify that no worktree
needs them before running `pnpm exec vp hooks enable --replace-husky`.

**MCP.** Agents connect to production at `https://cubby.nickysemenza.com/api/mcp` via the claude.ai custom connector for Claude Code or the ChatGPT connector for Codex. Both use OAuth, so never add a static `Authorization` header. Local development uses `cubby-localhost`. Copy `.mcp.json.example` to `.mcp.json`, then run `claude mcp login cubby-localhost` or `codex mcp login cubby-localhost`.

Further docs:

- [AGENTS.md](AGENTS.md) and household playbooks in [.agents/skills/](.agents/skills). `.claude/skills` symlinks there, and external MCP clients read playbooks via the Skills extension (`io.modelcontextprotocol/skills`, `skill://`) or the `playbook` tool.
- [Product ethos (web)](apps/web/PRODUCT.md), [web design ethos](apps/web/DESIGN.md), [product ethos (Apple)](apps/apple/PRODUCT.md), [Apple design ethos](apps/apple/DESIGN.md), and [GLOSSARY.md](GLOSSARY.md).
- [Architecture decision records](docs/adr/README.md) and runbooks for [production migrations](docs/runbooks/production-migrations.md), [DO SQL](docs/runbooks/durable-object-sql.md), [Sentry triage](docs/runbooks/sentry-triage.md), [recover R2 orphans](docs/runbooks/recover-r2-orphans.md), [AI cost accounting](docs/runbooks/ai-cost-accounting.md), and [ChatGPT plan](docs/runbooks/chatgpt-plan.md).
- [GitHub Issues](https://github.com/nickysemenza/cubby/issues) and the [Project board](https://github.com/users/nickysemenza/projects/2).
