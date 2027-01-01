# 🥡 cubby

A household system for one two-person home. It connects the pantry and recipes, meals and nutrition, belongings and locations, the garden, projects and upkeep, and the money behind all of them across the web app, native iOS and macOS apps, the Cubby Capture Chrome extension, Apple Calendar, Gmail discovery, and MCP agents.

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/nickysemenza/cubby)

Cubby is built for our home and nobody else. There are no sign-ups, no tenants, no billing, no social features, and no App Store distribution. The native iOS and macOS app ships through internal TestFlight.

## Ethos

### We build Cubby for our own home

We develop and use Cubby. Optimize for our time using, maintaining and fixing it. Put evidence, correction and verification beside the record. Keep everyday screens quiet.

Prefer one working setup. Justify each new service, build or setting with a household need. Test the installed client. Respect each member’s private sources and decisions. Show raw errors and diagnostics to authorized household members rather than sanitizing or redacting them for multi-tenant threat models.

### Complete household outcomes

Move from processing individual records to completing household outcomes. When an order arrives, follow the evidence until we know what we bought, who bought it, what arrived and how we paid. Reuse what we already know across the household. Keep each fact at its source and make it easy to see and correct wherever we use it.

### One toolset for Pi and every agent

Give Pi the outcome. Pi interprets unfamiliar evidence and cites the original. A keyword index helps find evidence. A miss leaves the question open. Every caller uses the same MCP tools, and the domain writer verifies permissions and proof, records the change and owns undo. Aim for seconds. Fetch independent facts together, reuse verified work and resume only what changed. Show the source, the actor and the next trigger for every wait.

### It just works automatically

Gmail discovery, bank statements, and closet photos ingest, classify, itemize, reconcile, and fill fields automatically. Cubby verifies the evidence, makes reversible changes quietly within standing permissions and checks the result.

### Dynamic layering

Set a fact once at its natural level and let it flow down. Category and Vendor context resolve Spending Category and Project on each Expense. For example, milk at a cafe becomes Coffee, food defaults to Household, and tax and shipping follow their items. Cardholder and funding periods fill Purchase purchaser, Expense funder and beneficiary, and Inventory owner. Parent Projects and Product Categories flow defaults into child Tasks and Products, and linked Products supply ingredient cost and nutrition evidence. Every derived value shows "Why this value" and can be overridden locally without breaking the layer above.

### Ask only when the answer changes what happens

A standing answer applies to records with the same evidence. The same permissions and decisions follow the work across Chrome, Work, MCP and background Runs. Never ask again just because the member stepped away. Put decisions that block a meaningful outcome in Priority. Show all optional questions below it in Work, expanded and grouped, and link them from the affected records. Ask again only when new evidence changes the answer. A failed search leaves a gap. Show what would resolve it and resume when that changes.

### Awesome without overkill

One Cloudflare Worker (`cubby`) serves the web app, API, MCP endpoint, Durable Objects, crons, and placed background queue batches from a single isolate pool. Neon PostgreSQL sleeps overnight from 23:00 to 07:00 Pacific. AI calls run on a funding-first ladder across free credits and plans before paid billing. Native Cloudflare bindings replace extra services, and daily screens never require knowing the underlying schema.

### Recover quietly

Show the last good result while work catches up. Mark stale values, show when Cubby will retry and offer an action only when it helps. Keep diagnostics one step away.

### Break and simplify in place

There are no external API consumers to protect. Refactor, rearchitect, or break contracts, schemas, and internal layers in place whenever a cleaner model beats carrying compatibility shims or legacy paths. Preserve accepted household data through migrations, then delete the old code.

## What it does

- **Food, recipes, and nutrition.** Recipes join to stocked Products, staples, unit mappings, and USDA FoodData Central for per-person meal nutrition and recipe cost. Import recipes from URLs with Browser Run scraping or from EPUB cookbooks.
- **Belongings, photos, and QR labels.** A nested Location tree holds Inventory with printable QR labels, barcode scanning, and deliberate recounts. Photograph a closet or shelf for photo inventory Runs and Visual identify against existing Products.
- **Orders, mail, and documents.** Gmail, Chrome Capture, Shop MCP, receipts and bank statements converge on one Purchase. Capture reads signed-in orders and listings, enriches Products and clips recipes or PDFs. Shared Rust/WASM handles classification, URL safety and fingerprints. OCR and Cloudflare AI Search index invoices and manuals.
- **Money and spending.** `Expense` is the single spend ledger. Contribution reports compare each member's outlay, transfers, and consumption, spending views split orders line by line, and cash-flow projections add planned expenses and project estimates.
- **Projects, upkeep, and garden.** Track renovations, annual maintenance, task dependencies, and tool cost per use. Plan garden beds, track plantings from sowed to finished, and log dated notes and harvests with photos.
- **Calendar, Reminders, and two-way CalDAV.** A 7-view calendar combines meals, tasks, expenses, and project spans. Two-way CalDAV, Apple Reminders (`VTODO` lists), and `webcal://` feeds run from a SQLite Durable Object so Calendar.app and Reminders.app never wake Neon.
- **Multimodal search.** Global search combines word-start, notes and typo matching in PostgreSQL (ranked by Neon's Lakebase BM25 index in production) with 512d EmbeddingGemma 2 text and photo vectors, BGE reranking, PDF AI Search, and visual photo similarity.
- **Agents and MCP.** Pi, Claude Code and Codex share [playbooks](.agents/skills/) and MCP operations. Each session acts within its grants.

## Tenets

These are standing decisions. Any proposal that contradicts one is rejected.

1. **Trusted two-person home.** Share household records by default. Respect consent and private sources. Keep transaction locks, duplicate protection and recovery behind the scenes.
2. **Inventory is a ballpark, not a ledger.** Cooking a recipe, logging a meal, or importing an order never deducts or receives stock. Only a deliberate recount updates counts.
3. **All money lives on `Expense`.** Spend is always `SUM(Expense.cost)`. `Purchase.statedTotal` is a reconciliation cue, never summed, and card transactions are settlement evidence rather than spend.
4. **Product is the shared hub.** Products connect purchases and inventory to ingredients, package sizes, labels and USDA references. A diary entry can also record food directly. Show known subtotals and identify the missing foods most likely to change them.
5. **Cubby acts first, accepted history stands, and nights stay quiet.** [Agent write authority](docs/adr/0031-member-sessions-answer-record-gaps.md#authority) and [open work](docs/guide/work-queue.md#open-work) govern automatic writes, [accepted history stands](docs/adr/0032-accepted-history-stands.md), and [one answer covers its group](docs/guide/entity-connections.md#standing-answers). New automatic work waits from 23:00 to 07:00 Pacific so Neon can sleep.
6. **Never retain unrelated mail bodies.** Keep sender, subject, and received date for every scanned Email, and drop body and attachments when unrelated.
7. **Awesome without overkill.** Keep rare imports interactive. Extend an existing workflow before adding a new one. Share code when a second real use removes duplication. Keep daily and device-specific actions native. Link directly to web reviews for rare complex decisions.
8. **Browser work belongs to Runs.** Let AI navigate by evidence, without site-specific parsers, selectors or scripts. Check access at each step. If computer use succeeds in the same session and Cubby fails, treat the gap as a bug.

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
| [apps/switchblade](apps/switchblade)             | Switchblade launcher plugin for shortcodes and search      |
| [packages/schemas](packages/schemas)             | Wire schemas, cross-client values and shared test vectors  |
| [packages/design-tokens](packages/design-tokens) | Colors, spacing and other design values                    |
| [crates](crates)                                 | Rust libraries, Swift bindings and WASM entry points       |
| [packages/wasm](packages/wasm)                   | WASM loaders and generated binaries                        |
| [tools](tools)                                   | Repository commands, build helpers and lint rules          |

The [Cubby system map](docs/guide/cloudflare-platform.md#cubby-system-map) shows how Chrome Capture, the apps, MCP agents and background jobs reach Cubby operations, hosted Pi, AI Gateway and storage.

See [evidence intake](docs/guide/import-journey.md#evidence-intake), [Needs you questions](docs/guide/work-queue.md#needs-you-questions-needsyouquestion), [CronGate and background jobs](docs/guide/work-queue.md#crongate-direct-domain-reconciliation-and-background-jobs), [Work queue routing](docs/guide/work-queue.md#choose-the-executor), [Connect Calendar](docs/guide/caldav.md), and [Burn-down workflow](docs/guide/burn-down.md).

```sh
pnpm install     # install dependencies and Git hooks
pnpm dev        # local workerd + PostgreSQL with synthetic data
pnpm check      # generate, types, lint (changed files), format, fallow, jscpd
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

`pnpm dev preview` serves the built Worker instead. It uses less than half the
memory but has no hot reload.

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
- List what the record's page shows in `presentation.sections`; see
  [Declaring a record page](packages/schemas/src/entity-definitions/definition/SECTIONS.md).
- Group controls in `presentation.edit.sections`. Unassigned fields lead unless
  you place `{ id: "main" }`. Filled, required or invalid groups open on both clients.
- Singular stored `*Id` references supply navigation in field order.
  Use `r.field` for custom keys, labels, views or inverse rules. Name
  ambiguous inverses on the target. Keep aliases and ambiguous joins explicit.
- Plant's ingredient filter follows the inverse. Specify custom filters.
- With `storedKeywords` in the search query, mark public text or enum
  columns `searchKeyword: true` for lexical search. Keep joins in domain SQL.

Register identities in `values/entity-identities.ts`. Use
`extensions.ports.repository: "stored"` for plain writes. Otherwise export
`<key>Repository`. Bind one method per write with `asActor(writer.read)` or
return the saved ID and requested fields after domain checks. Override
`auditUpdateFields` only for custom snapshots. Run `pnpm generate` and check migrations.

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
name, as in `pnpm exec vp run --dry-run --json build-cf`.

After switching worktrees, `pnpm exec vp hooks status` should show an installed
dispatcher at `.vite-hooks/_`. Run `pnpm install --frozen-lockfile` in each fresh
worktree. If a clone still points to retired Husky hooks, verify that no worktree
needs them before running `pnpm exec vp hooks enable --replace-husky`.

**MCP.** Agents connect to production at `https://cubby.nickysemenza.com/api/mcp` via the claude.ai custom connector for Claude Code or the ChatGPT connector for Codex. Both use OAuth, so never add a static `Authorization` header. Local development exposes the same OAuth MCP endpoint at `http://localhost:3000/api/mcp`.

Further docs:

- [AGENTS.md](AGENTS.md) and household playbooks in [.agents/skills/](.agents/skills). External MCP clients read playbooks via the Skills extension (`io.modelcontextprotocol/skills`, `skill://`) or the `playbook` tool.
- [Product ethos (web)](apps/web/PRODUCT.md), [web design ethos](apps/web/DESIGN.md), [product ethos (Apple)](apps/apple/PRODUCT.md), [Apple design ethos](apps/apple/DESIGN.md), and [terminology](docs/guide/terminology.md).
- [Architecture decision records](docs/adr/README.md) and runbooks for [production migrations](docs/runbooks/production-migrations.md), [DO SQL](docs/runbooks/durable-object-sql.md), [Sentry triage](docs/runbooks/sentry-triage.md), [recover R2 orphans](docs/runbooks/recover-r2-orphans.md), [AI cost accounting](docs/runbooks/ai-cost-accounting.md), and [ChatGPT plan](docs/runbooks/chatgpt-plan.md).
- [GitHub Issues](https://github.com/nickysemenza/cubby/issues) and the [Project board](https://github.com/users/nickysemenza/projects/2).
