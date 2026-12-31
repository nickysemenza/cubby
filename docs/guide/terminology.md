# 📖 Terminology

A glossary disambiguating Cubby's domain concepts and how each one is named in
the **UI**, in **code/schema**, and in the **database** (Postgres table). The
canonical entity overview lives in [README.md](../../README.md#entities); this doc
resolves concepts whose names differ across layers.

## Naming policy

- Entity nouns are always **Vendor**, **Purchase**, and **Expense** in UI copy,
  MCP contracts, and documentation: `Vendor ──< Purchase ──< Expense`.
  **Brand** labels the Vendor a Product is marketed under; **Seller** labels the
  Vendor that supplied a Purchase. They are roles of the same entity.
- A **Purchase** is one vendor order, receipt, or deliberately separate purchase
  event. It is not a card charge; “charge” remains valid only for a
  FinancialTransaction or an ordinary delivery/service charge.
- An **Expense** is the categorized spend line within a Purchase and is the only
  place money lives. “Expense line” or, after that relationship has been made
  explicit, “line” is acceptable shorthand; a bare “line” must not introduce
  the entity on its own.
- A **Price** (`Price`, `PRC-`) is what a Seller asked for a Product on a date,
  bought or not. It never adds spend. An **estimate** is a Price worked out from
  something similar because nobody sells the Product alone. Once every part of a
  kit has a Price per `each`, the kit's cost is split in that proportion.
- A **measured price** prices a Product by weight or another unit: what weighed
  Expense lines paid per lb, then its saved Prices not per `each`. It values
  stock and shop checkout, but is never a unit conversion and never enters
  Product price totals.
- A Product's **unit price** is the plain average of its purchases, kit shares
  and saved Prices, each converted to one unit and counted once. Recipes cost
  from it. The same Seller, day and rate count as one price, and estimates count
  only when no real price converts. Inventory value never uses it.
- A **weighed purchase** states a weight instead of a pack count. Totals word it
  as weight (`0.07 lb`). They add packs and weight together (`3.92 oz`) only when
  every pack's own Expense name states its size, and otherwise keep them apart
  (`7 + 2.15 lb`). It has no pack count, so stock is never compared with it.
- An Expense's **line kind** is its receipt role. `principal` means merchandise
  or a service; tax, shipping, discount, fee, tip, and `other_adjustment` remain
  real productless spend lines rather than categories of merchandise.
  `unclassified` means the amount is recorded but its receipt role is unresolved.
- **Logistics** is delivery, pickup, transport, hauling, storage, and job-site
  coordination, regardless of the trade served. Appliance delivery is logistics;
  appliance installation is appliances.
- A **Garden project** grows or cares for plants. A **Renovation project**
  changes a room, structure, or permanent outdoor infrastructure, including
  paving, retaining walls, and irrigation infrastructure.
- A **Workshop project** builds or maintains shop infrastructure, including
  workbenches, jigs, and tool storage. These fixtures are workshop projects
  rather than furniture projects.
- A **FinancialTransaction** is settlement evidence (a statement charge, refund,
  payment, or adjustment), never a spend-ledger row. It relates to Purchases
  many-to-many through **Allocations**: one Purchase may have many settlement
  entries, and one real card line may settle several Purchases — a return desk
  processing two orders onto one receipt, or a statement posting one line for
  several same-day refunds.
- A **Source occurrence** (`SourceOccurrence`, `SOC-`) groups bank records and owns
  their current account, ignore decision, selected record and accepted transaction
  link. Each group is one **bank event** within its source: a Monarch provider
  transaction ID, one original collection position, or one legacy record from
  before positions were retained. One Transaction may be backed by several
  sources' occurrences of the same bank event. Equal-looking records never merge
  two groups.
- An **Evidence alias** retains an original external reference and its binding
  provenance. It explains history; it cannot establish current accepted ownership.
- A **Source transaction record** (`SourceTransactionRecord`, `STR-`) is one
  retained provider observation or revision, including pending, withdrawn,
  incoming and zero-value evidence. It is distinct from a canonical
  FinancialTransaction and never adds spend. Equal-looking observations do not
  by themselves prove one charge. In plain language this is a **bank record**.
  Records keep original evidence and local notes; each belongs to one source
  occurrence holding its current financial decisions.
- A **Transaction import** (`TransactionImport`, `TIM-`) is one immutable source
  collection: a file or bounded MCP snapshot, including resumed chunks. Membership
  does not establish complete account/window coverage or completed reconciliation.
- **Financial evidence** is the area containing Source transaction records and
  Transaction imports. Use those entity labels across clients; statement rows
  and batches describe source formats or transport, not replacement entity names.
- An **Allocation** (`FinancialTransactionAllocation`) is how much of one
  transaction settled one Purchase. Evidence only: its amount never enters spend.
  A transaction has either no allocations (unlinked evidence) or a set that sums
  to its amount exactly and shares its sign. Recording a split as two _posted
  transactions_ instead would assert card events that never occurred.

### Member-facing labels

One name per thing, and a sidebar row and its page title use the same words.
Code, API, MCP, route and database identifiers keep their names.

| Label                   | Names                                                                     | Not            |
| ----------------------- | ------------------------------------------------------------------------- | -------------- |
| **People**              | Ledger Parties (`ledgerParty`, `/ledger-parties`)                         | Ledger Parties |
| **Garden log**          | Garden Entries; one record is a **Log entry**                             | Garden Entries |
| **Print labels**        | The label printing page (`/labels`)                                       | Labels         |
| **Connections**         | The one surface for how records relate (`/graph`)                         | Relationships  |
| **Item categories**     | Product Categories (`productCategory`)                                    | Categories     |
| **Spending categories** | Spending Categories (`spendingCategory`)                                  | Categories     |
| **Waiting for {fact}**  | An Evidence wait, naming what it waits on ("Waiting for the bank charge") | Evidence wait  |
| **Your call**           | A Member hold                                                             | Member hold    |

Member-facing rows show no raw stage labels and no Gap, Sweep or Drift.

---

## Core entities

The [entity overview](../../README.md#entities) owns entity definitions.
Declarations own field and storage names. The UI aliases that need explaining
here are **Inventory** for `InventoryEntry`, **Account** for `FinancialAccount`,
**Transaction** for `FinancialTransaction`, and **USDA food** for an external
FoodData Central record. **Merchant** is provider evidence text, never a Vendor.
After a merge, the survivor keeps its shortcode. A merged-away shortcode refuses
reads and writes with the survivor's code; it does not redirect.

---

## Product vs Ingredient vs InventoryEntry vs USDAFood

These four are the most-confused cluster. They sit on a chain:

```
USDAFood  ←(loose link, fdc_id/barcode)──  Product  ──(optional FK, ingredientId)→  Ingredient
                                          │
                                          └─(inventoried as)→  InventoryEntry  ──(at)→  Location
```

- **Product** (`Product`) — a _purchasable_ item. Two kinds:
  - **Specific item** — can record a Brand, UPC, and nutrition (created via
    barcode scan); pricing comes from linked Expenses or saved **Price** records.
  - **Misc collection** — an opaque placeholder, name only, prefixed `misc:`.

  A Product carries physical unit mappings (`ProductUnitMapping`: an `a = b` amount
  pair, stored as `aValue/aUnit/bValue/bUnit`) that drive cross-unit conversions; prices live in Price records and Expenses. A Product may point to **one**
  Ingredient (`product.ingredientId`) and may be loosely linked to **one** USDA
  food (`product.fdc_id`, else barcode resolution — `fdc_id` wins).

- **Ingredient** (`Ingredient`) — the canonical recipe-line concept, SKU-free.
  "Flour" is one Ingredient no matter which brand of flour is on the shelf.
  Many Products can point to one Ingredient. Names are case-insensitively
  unique. Ingredients carry aliases and `naKinds` (coverage opt-out). Recipe
  composition uses a sub-recipe line.

- **InventoryEntry** (`InventoryEntry`) — a physical fact: `amount` of one
  Product at one Location. Unique per Product, Location, placement, and
  ownership (mode and owner), so a member's copy and another's are separate
  entries. Its
  `amount` is stored as `amountValue/amountUnit`; its `valuation` is computed on
  every read (the amount routed through the Product's unit mappings to its
  current price). **Not** the same as
  a Product: the Product is the _what_, the InventoryEntry is the _how much,
  where_.

- **USDAFood** (`usda_food`) — nutrition reference data from USDA FoodData
  Central, served from the active USDA release (not a row in the main DB).
  Linked to a Product for nutrition/cost intelligence; the link is _loose_
  (resolved at query time, `fdc_id`-first then barcode).

- **USDA release** — one immutable FoodData Central publication (identified by
  its publication date, e.g. `2026-04`) that Cubby serves in full. Exactly
  one is the **active USDA release** at a time; a USDA food's record never
  changes within a release. Not "edge version" or "dataset version".

- **Food revision** — FoodData Central republishes a branded food under a new
  `fdc_id` each time its label data changes; every such `fdc_id` is one
  revision of the same barcoded food. The **current revision** is the most
  recently published one in the active USDA release, and a link to any older
  revision means the current one. Non-branded foods have a single revision.

**Rule of thumb:** Recipes reference **Ingredients**; the pantry holds
**InventoryEntries of Products**; **USDA** supplies nutrition. The Product is
the bridge between the recipe world (via `ingredientId`) and the physical/cost
world (via inventory + price + USDA).

---

## Location hierarchy

A single self-referential tree (`Location`, `location.parentId` → `Location`):

```
Home  →  Room  →  Shelf  →  Box
```

- The tree has a maximum depth of 10 and no fixed levels.
  [Location types](../../packages/schemas/src/values/location-type-theme.ts)
  come from an enum.
- **Home** is the one root location and has `parentId = null`. Every other live
  location is beneath it; omitted/null parent input means a direct child of
  Home. The repo derives the nested structure read-time; there is no materialized
  path column.
- **Unknown** is the staging location directly beneath Home for inventory whose
  physical placement has not been recorded yet.
- InventoryEntries reference leaf-ish locations via `inventoryEntry.locationId`;
  any live location except Home can hold inventory.
- Each location has a printable QR **shortcode** (`LOC-XXXXX` for new codes).
  Existing four-character codes and legacy `L-XXXX` labels remain accepted on
  input, so existing labels still resolve.
- A **Location name** identifies a known physical place or the recorded contents
  of an existing container.
- A **Bulk storage location** holds additional supplies separately from
  everyday access or active use, including while temporarily empty.
  [Backstock](#domain-language) is the Inventory a member keeps there or
  elsewhere of a Product that is not stock-tracked.

---

## Garden

- A **plant** (`Plant`) is a cultivar or species; its `gardenGuideKey` is the
  crop and its display name is `"<name> · <crop label>"`. It carries the
  household's `verdict` ("Yes", "Maybe", "No").
- A **planting** (`Planting`) is one instance of a Plant in at most one `Location`
  (`locationId`, nullable). Its display name is its Plant's.
  There are no lifecycle verbs — Edit is the only hero action, and
  `status`/`locationId`/`finishedOn` are ordinary editable fields. Its state
  reads "Planned", "Growing", or "Finished" (`status`). A move is editing
  `locationId` — the audit log/timeline is the location history, not a separate
  model. A planting has no photos of its own — see the entry below.
- Nursery stock (bought as a seedling, never sown by the household) carries
  `transplantedOn` only, with `sowedOn` left null. The timeline infers the
  planting's start from `transplantedOn` in that case (`lifecycle.start`'s
  ordered fallback) and marks the interval "Inferred" rather than needing a
  separate origin field.
- An **entry** (`GardenEntry`) is a dated Note or Harvest against a required
  `Location`, explicitly associated with zero or more plantings. The stored
  `kind` enum is `note` / `harvest`, matching its UI label exactly — no
  "observation" or "move" spelling survives. Display name is
  `"<Note|Harvest> · <date> · <area name>"`. The action is "Log entry" (both the
  trigger and the dialog title); editing is "Edit entry". Every entry field,
  including its date,
  Location, and selected Plantings, is freely editable — nothing is
  structural or locked. Entries are the only garden photo surface: a
  planting's list thumbnail borrows its latest entry's photo (falling back
  to its seed Product's image, then nothing).
- Garden dates and amounts read, by context: "Sowed", "Transplanted",
  "Finished", "Planned window" (planting); "Observed" and "Harvest amount"
  (entry).
- A planting's journal is plain "Journal": its explicitly associated entries
  plus unassociated whole-area entries at its current location whose date falls
  within its active window (sowed/transplanted through finished). An entry
  associated with any planting is never inferred into another planting's
  journal from location alone.
- `Location.type` includes `bed` and `planter` (plus `area` for open
  ground), independent of whether the Location links a Product — a
  product-linked raised bed still carries `type: "bed"`; the product supplies
  identity and price, `type` states the form factor. There is no separate
  "growing area" concept in code — whether a location shows
  Plantings and Garden entries is derived from whether it has any, not
  from a stored kind.
- No garden-specific strings module exists on either platform; labels come
  straight from the manifest declaration like every other entity.

---

## Project tracker (Project / Task / Expense)

The household project tracker is a self-contained module:

- **Project** — groups Tasks and Expenses. `projectDependency` links are
  blocked-by edges between projects ("blocking" is the reverse read).
  **Sites** (`project.locations`) stores free-form names in a `text[]`. The web
  editor displays a Location shortcode as a linked pill with its icon and name.
  The stored text stays intact and has no foreign key to the physical storage tree.
  Images attach through `EntityAttachment` rows to the shared `Image` entity.
  Spend/progress rollups (`spent`, task counts) are SQL aggregates, never
  denormalized.
  Kind follows the work: standalone home maintenance, repair, and replacement
  are Household; remodeling a room or structure is Renovation. A room name
  alone does not make maintenance a renovation.
  A **Residence project** groups the costs of living at one address during
  an occupancy period. Use the move-in and move-out dates even when a deposit
  or refund falls outside that window. Keep rent, utilities, and deposits in
  their own spending categories.
  A **Standing household project** is an ongoing Project for routine
  consumption. Its scope is separate from
  [automatic Expense project routing](#inheritance-and-explicit-choices), which
  decides which Expenses default to it.
- **Project report** — the first section of a Project's page on web: live ledger
  figures for the Project and its sub-projects, drawn as one printable page.
  It works from recorded spend alone. Two saved drafts add to it, each a
  numbered revision in `ProjectReportDraft` that can be undone:
  - **Phase outline** — the stages of the work, with dates, trades, photos and
    who did it. A phase is part of the outline, not a record: Expenses and
    Tasks never point at one. Phase costs are allocated from trades and dates,
    so they are approximate where trade totals are exact.
  - **Hands-off estimate** — what contractors would have charged for the same
    work, researched outside Cubby and saved over MCP. It is never spend and
    never the Project's own `costEstimate`, which is the household's budget.
- **Task** — `task.projectId` is nullable by design; project-less top-level
  open tasks are the Inbox saved filter on `/tasks?view=list` (plus
  promote-to-project).
  `task.trade` is the shared trade/costType taxonomy (see
  `TRADE_LABELS`), not free-form text. `taskDependency` mirrors the project
  blocked-by structure.
- **Expense** — the spend ledger (route `/finance/expenses`). `future = true` marks
  planned (not yet actual) spend. Free-text `name` + `cost`, with an optional
  `productId` link (bridge v1) and an optional `purchaseId` naming the Purchase it
  came from. `lineKind = principal` identifies merchandise/services; ancillary
  receipt roles are productless adjustments.

### Inheritance and explicit choices

A stored override records an intentional choice. Normal reads expose the effective
value and carry assignment intent and provenance separately in `fieldResolutions`.
“Use inherited” clears an override; changing a parent/default then updates the
inheriting record. Scalar edits retain explicit-write meaning.

- Principal expense project: own project → purchase default → Household for food →
  Unassigned. A null override means inherit, without an explicit None state.
- Subtask project and “For” product: own value or explicit None → parent task.
  Reparenting follows the new source; detaching preserves effective values.
- Task assignee: own member or explicit None → parent task’s effective assignee →
  effective project default → Unassigned. A parent’s explicit None also stops
  fallback. Project default assignee: own member or explicit None → parent
  project’s resolved default → Unassigned. `assigneeId` references a live
  LedgerParty of kind member, independently of a linked login; `assigneeMode`
  records inherit or explicit. Scalar null writes mean None; Use inherited
  clears the stored reference. Reparenting follows the new source and detaching
  preserves the effective assignee. My tasks matches the acting login’s linked
  member; a login without a linked live member matches no tasks.
- Project site names: own names or explicit None → parent’s resolved names.
  Project trade: own default → nearest ancestor default.
- Task trade: own choice → nearest ancestor task trade while ancestors share
  the task's effective project → effective project default. Principal expense trade: own choice → purchase trade
  default → effective project default. Adjustment expense trade: own choice →
  its principals' trades through the joint allocation. An unresolved required
  trade blocks writes. A completed principal Expense with a Product, zero cost,
  a negative quantity, and no Purchase or Project assignment may omit trade.
  Other is available only as a deliberate classification.

Equal-to-fallback overrides can be reset when the field declares that policy.
Matching pinned prices and confirmed ownership remain intentional choices.

### Shared purchase charges

Tax, shipping, fees, tips, discounts, and other adjustments require a live purchase
and cannot store a direct project. Their cents are allocated by positive principal
amounts grouped by effective project, including Unassigned. If there are no positive
amounts, absolute negative amounts supply the basis; with no priced nonzero basis,
the purchase project default or Unassigned receives the charge. Planned priced items
participate, and incomplete price coverage remains visible.

Allocation uses deterministic largest remainder and preserves each charge’s sign and
exact cents. The entire purchase sets the denominator before report filters apply.
Project reports sum applicable shares; global spend remains `SUM(Expense.cost)`.
Derived project shares are neither new expenses nor settlement allocations.

CalDAV task creation requires a valid `X-CUBBY-TRADE` property. Clients that cannot
supply classification create the task in Cubby first; edits that omit trade preserve
its existing assignment intent.

---

## Vendor vs Purchase vs Expense

A Purchase is the vendor order/receipt event; an Expense is its spend line.
Historical notes sometimes use Purchase for what is now Expense.

```
Vendor ──< Purchase ──< Expense
  │            │  └── documents (EntityAttachment → Image)
  │            └── orderId?, date, statedTotal?
  └── name (unique), website, notes
```

Settlement is a separate axis:

```
FinancialAccount ──< FinancialTransaction >──< Allocation >──< Purchase
```

- **Merchant** (`FinancialTransaction.merchant`, `SourceTransactionRecord.merchant`) is the
  provider's settlement label. It may name a processor or marketplace rather
  than the place the household bought from, so it is evidence text rather than
  Vendor identity by itself. Exact normalized labels identify a Vendor when
  independently confirmed allocations across the household name exactly one
  Vendor; conflicting history stays ambiguous. Automatically inferred allocations
  never confirm that history. The Vendor's Statement labels are derived from it;
  an Allocation through a Purchase establishes the transaction relationship.

- **Vendor** (`Vendor`) — a canonical identity used for marketed brands and
  purchase sellers. The normalized name is unique among live Vendors. An
  alias may match several Vendors and needs more evidence. Its `spend` and
  `purchaseCount` are rollups through Purchases, not stored money.
- **Brand** — the Vendor under whose name a Product is marketed. It can differ
  from both the physical manufacturer and the Seller that supplied a Purchase.
- **Seller** — the Vendor that supplied a Purchase. The same Vendor may also be
  a Product's Brand, but either role can exist independently.
- **Generic / Unbranded** — the explicitly selected Brand for a Product known
  to be unbranded. It is different from an unknown Brand and does not establish
  that the Product is a commodity; it cannot be a Seller or have a VendorAccount.
- **Purchase** (`Purchase`) — one vendor order, receipt, or deliberately separate purchase event.
  `vendorId` is NOT NULL; `orderId` is the vendor's own free-text order/receipt
  ID. The writer checks live Purchases for the same vendor and normalized order
  ID. An active member decision can explicitly keep two records distinct.
  An order ID is optional, for example for a contractor progress payment or
  farmers-market receipt.
  - `purchase.pointsUsed` counts the points or miles spent, from the program in
    `purchase.pointsAccountId`. It is a number of points, never money: no spending
    total reads it.
  - `purchase.date` is the **vendor order/receipt** date; `expense.date` stays the **ledger**
    date that drives monthly buckets and project windows. An invoice dated the
    3rd can clear on the 8th, and they may differ.
  - `statedTotal` is what the paperwork _claimed_, in dollars. It is **never
    summed into spend** — it is purely a reconciliation cue against the Purchase's
    Expenses, and a mismatch is often correct (a partial refund reduces an Expense
    without changing what the purchase paperwork stated). `reconcilePurchase` returns
    `unknown | match | mismatch` as a **soft** flag; nothing rejects a write and
    nothing back-computes a cost from it.
  - A Purchase is **not** a contract or card charge. The contract-level rollup is
    `Project`; installments, shipment billing, split tender, and refunds are
    separate FinancialTransactions linked to the truthful vendor Purchase.
- **Expense** (`Expense`) — the categorized spend line within a Purchase, and **the only place
  money lives**. Every `SUM(cost)` in the codebase reads `Expense` alone.
  `purchaseId` is nullable: a row with no Purchase attached is exactly "no vendor
  recorded", since `purchase.vendorId` is NOT NULL.
  - `lineKind` is `principal | tax | shipping | discount | fee | tip |
    other_adjustment | unclassified`. Every kind participates in total, monthly, project,
    Purchase-reconciliation, and vendor spend. Cost-type and trade analytics
    read the joint allocation, so an adjustment's money follows the trade and
    cost type of the principals it was charged on. Tool and affinity
    analytics use only `principal`.
  - An unclassified amount remains visible as unresolved money. It is neither
    a principal nor an adjustment, cannot identify a Product, and does not
    inherit a Project or spending category. Resolving its receipt role does
    not change its amount.
  - Non-principal rows cannot link `productId` or `productQuantity`. A trade
    typed onto one claims the whole adjustment at its own `costType`;
    otherwise its stored `costType` applies only to shares with no principal.
  - `productQuantity` is signed and may be fractional. Unitless values count
    items or packs. A line can name a mass unit through `productQuantityUnit`.
    Money direction wins,
    and the quantity's own sign is consulted only when there is no money:

    | `cost`              | reads as                               | example                                                         |
    | ------------------- | -------------------------------------- | --------------------------------------------------------------- |
    | `> 0`               | acquisition of `+\|qty\|`              | bought 8 outlet boxes                                           |
    | `< 0`               | exit of `−\|qty\|`                     | returned 8, sold one tool                                       |
    | `= 0`, `qty > 0`    | free acquisition                       | promo battery, bundled accessory                                |
    | `= 0`, `qty < 0`    | discard / write-off                    | thrown away, given away                                         |
    | `< 0`, `qty = 0`    | price concession, item KEPT            | Amazon "Account adjustment", partial refund for shipping damage |
    | `NULL`, `qty > 0`   | historical acquisition at unknown cost | known count from an undated receipt                             |
    | `NULL`, no quantity | quantity unknown                       | receipt with no count                                           |

    Zero is legal **only** on a negative-cost line — the one direction where
    "money without units" is a real event.

    A discard carries **no Purchase** — there is no vendor charge behind
    throwing something away, so `purchaseId` stays null rather than attaching
    to whichever order originally bought it.

  - A principal amount may already include tax. Only an explicitly itemized
    ancillary amount earns its own typed Expense; no tax rate or reconciliation
    difference is used to estimate one.

---

## Recipe / Section / MealRecipe

Two different "a recipe inside something" relationships — don't conflate them:

- **Recipe → Section → ingredient line.** A `Recipe` has ordered
  `RecipeSection`s; each section has ordered `RecipeSectionIngredient` rows
  (ingredient + `amounts` + `rawLine` + `modifier`). This is the recipe's own
  structure.
- **Sub-recipe line (composition).** A `RecipeSectionIngredient` or
  `RecipeSectionIngredientOption` names exactly one target: `ingredientId` or
  `subRecipeId`. A `subRecipeId` nests one recipe inside another; there is no
  stand-in Ingredient row. Costing memoizes sub-recipes (with a cycle guard).
- **MealRecipe (occurrence and preparation).** A `Meal` (a calendar day
  occasion) groups `MealRecipe` rows — each a recipe planned at a numeric
  `scale`, and optionally one physical preparation with expected and measured
  cooked yields. Repeating a Recipe or cooking it twice means two rows. No
  inventory is mutated. `effectiveMealRecipeTotals` scales the effective
  recipe or decision totals at read time and preserves pending calculations.
- **MealRecipePortion.** A Meal portion from one source `MealRecipe`, assigned
  to one member or guest Ledger Party at a target `Meal`, including a later
  leftovers Meal. See the Meal portion entry for quantity, unit and intake.

**Totals.** `Recipe.totals` (cost/calorie rollup) is **persisted** server-side
with a `totalsComputedAt` staleness stamp; lists read the persisted value
rather than recomputing. Writes record a dirty root; the generic background
frontier finds affected recipes and their parents in bounded pages. It computes
each recipe outside the transaction and commits totals with the page's durable
acknowledgement. Queue delivery is a wake-up, not completion of cache work.
A persistent publication watermark prevents a delayed invalidation from
clearing totals already computed from the same or newer inputs. While a
relevant frontier is unfinished, reads report the totals as pending.
Meals and portions read live totals. Planned meals scale the effective
Recipe or decision totals, and portions apply their source preparation's yield.

---

## "capture" vs "import" vs "enrich"

Three verbs that all _bring data in_ but mean different things:

- **Capture** — quick, manual, first-party data entry, usually mobile. The
  canonical case is **barcode scan → quick-create a Product / InventoryEntry**.
  Capture is about _you_ recording what you physically have. (UI: "scan",
  "quick add".)
- **Import** — pulling a _recipe_ in from an external source and converting it
  into Cubby's shape (`ImportRecipe → RecipeCreateInput`, then upsert). Sources
  are tagged via `Recipe.sourceType` — see below.
  Code: `import-recipe-convert.ts`, `upsertImportRecipe`, the `nutrition.import_from_url`
  MCP tool.
- **Enrich** — the optional **service layer** augmenting an entity with derived
  / external data _after_ it exists (the architecture's
  `Router → Service (enrichment) → Repo`). The canonical case is decorating a
  Product with USDA nutrition or running portion data through WASM. Enrichment
  never owns the row; it adds to it.

| Verb    | Direction                       | Owns the row?    | Typical trigger            |
| ------- | ------------------------------- | ---------------- | -------------------------- |
| Capture | user → DB                       | yes (creates it) | barcode scan, quick add    |
| Import  | external source → DB            | yes (creates it) | recipe scrape / EPUB       |
| Enrich  | external/derived → existing row | no (decorates)   | USDA link, WASM conversion |

---

## Recipe source (provenance)

`Recipe.sourceType` (a text column with a generated CHECK, not a database enum)
tags where a recipe came from; the `source.ts` codec turns the recipe columns
(`sourceType`, `sourceUrl`, `sourceLabel`, `cookbookId`) and an external id into
a tagged provenance union for the API. Values:

| `sourceType` | Meaning                        | Where the source lives                                |
| ------------ | ------------------------------ | ----------------------------------------------------- |
| `Website`    | Scraped/imported from a URL    | `sourceUrl`                                           |
| `Book`       | Extracted from a cookbook EPUB | `cookbookId` (FK → `Cookbook`); `sourceLabel` if none |
| `Other`      | No identifiable source         | nothing                                               |

A `Book` recipe's title is its Cookbook's name, so the recipe stores no copy of
it; `sourceLabel` holds the title only for a book with no Cookbook row.

---

## Cookbook (the source) vs cookbook (the physical book)

- **`Cookbook` (entity)** — a digital recipe _source_: the EPUB-extracted set,
  its assembled `ImportRecipe[]` JSON (so recipes can be re-derived without
  re-running the LLM), OPF metadata, and a cover image. `Book` recipes FK to it.
- The **physical book on a shelf** would be a `Product` / `InventoryEntry`, and
  can be linked through `Cookbook.productId` after human confirmation.
  The digital source and physical possession remain separate records; a title
  match never links them automatically.

---

## Domain language

Each term names one concept; the _Avoid_ line lists names that blur it.

**AI standard cost**:
The equivalent published API price for AI work before plan coverage or billing discounts, respecting published rates for its token classes, including prompt caching. A comparison may be unavailable when no equivalent price can be established.
_Avoid_: charged cost, household expense, uncached price

**AI charged cost**:
The incremental amount attributable to AI work after plan coverage, response caching, or billing discounts; it may be estimated or provider-reported, with that distinction retained. A plan-covered call has zero incremental charge; the plan's subscription fee is separate.
_Avoid_: standard cost, subscription fee, confirmed bill when only estimated

**Frontier model**:
Any chat model reached through the included AI funding ladder (`openai_credit` → `subscriber_credit` → `subscription` → `google_credit`), at every tier (`fast`, `standard`, `quality`). Never billed to Cloudflare AI Gateway Unified Billing.
_Avoid_: small model (for a fast-tier frontier model), big model, paid chat rung

**Text decision ladder**:
Closed-set text classification (`decision-model.ts`) routed across included provider credits first (`gemini-decision-2` → `classifier:gpt-6-luna`), falling back to TypeSafe BYOK (`typesafe/jev`) only on a classified funding refusal when prepaid BYOK inference is permitted (`funding: "included"` stops after the two credit rungs). Distinct from the Frontier model ladder, which handles open-ended and structured chat turns.
_Avoid_: Jev-only routing, paid fallback, chat ladder

**Vision decision model**:
The sole active closed-set visual classifier (`@cf/cloudflare/clef-2`, Clef-2) running on postpaid Cloudflare Workers AI (sharing the daily free neuron allowance before overage). Handles all closed-set image verification, hero picking, identification, and cookbook image triage.
_Avoid_: vision ladder, Clef Flash routing

**Typed extraction model**:
Slot-filling structured extraction on postpaid Cloudflare Workers AI (`@cf/cloudflare/clairic-flash` escalating to `@cf/cloudflare/clairic`), separate from chat structured output and closed-set decision models.
_Avoid_: decision model, frontier model

**Image job**:
One durable unit of image processing (subject lift, description, or identification) for one Image source and processor revision, identified by `IPR-`. AI Gateway or an Apple device claims it in attempts, each with its own diagnostics and events. A Run that requested it may already include its cost. The stored `ready` state displays as Completed. Skipped jobs retain the reason they were skipped.
_Avoid_: image processing run, activity row

**Run**:
A durable record of coordinated work, identified by `RUN-`, with a purpose, trigger, status, and optional targets or operations. It may group image jobs, but its recorded cost can already include their costs. The Runs list presents every purpose together. Retained target outcomes, including Email targets, remain visible after the mutable target roster is retired. A vendor mail search is a Run: what was asked and where its page-by-page walk stands belong to the Run itself. While it runs, it names what it waits on, its place in line and an estimate; a Run whose live work saw no claim or completion for 15 minutes reads as stalled.
_Avoid_: image processing job, individual attempt, search job

**Run kind**:
A Run purpose with its label, trigger, whether it is routine or historical, how
it executes, and its ordered steps. Routine kinds are hidden from the Runs list
by default and create their Run only when a pass has work.
_Avoid_: workflow purpose, step-run purpose

**Run step**:
One declared stage of a Run, with an input mode. A `count` step freezes its
population with one COUNT when it starts and reads "done of N"; inputs that
leave before the pager reaches them end as `removed`. An `estimate` step reads
"about N" and a `tally` step only its running counts, so neither shows a
percentage or ETA. A step that has not started reads "Not started".
_Avoid_: phase (a progress sample), child Run

**Pass**:
Resumable non-model work with a kernel claim and durable cursor. A Run's execution is a Pass keyed by that Run. Model, embedding and image calls are Asks with retained Answers.
_Avoid_: task, workflow instance

**Image observation**:
A machine-produced claim about what is visible in an image, retained as evidence rather than a confirmed fact about the depicted record. It can inform search and suggestions without establishing identity, ownership, or current stock.
_Avoid_: confirmed identity, inventory change

**Identification candidate**:
An existing record proposed as a match for something depicted in a photo. Its rank or score supports review; it does not itself confirm the match.
_Avoid_: confirmed match, duplicate

**Photo group**:
A reviewed set of item and label photos intended to describe one physical item
or an explicitly counted set of identical copies. Combining photo groups does
not establish that two catalog Products are duplicates.
_Avoid_: Product merge, additional owned copy

**Photo attachment**:
An association between an Image and the Product it depicts or documents.
Attaching a photo alone establishes neither a new owned copy nor a change to
the Product's identity fields.
_Avoid_: Product merge, inventory receipt

Plant, Planting and Garden Entry are defined under [Garden](#garden).

**Growing guide**:
Checked-in, source-specific planting windows associated with a Plant through its crop key. A guide preserves each source's microclimate and planting method. Household practice (how a crop is started, how often it is resown, crop-level days to maturity marked cited or estimate) is separate checked-in data under the same keys and never reads as a citation.
_Avoid_: seasonal plan, consensus recommendation

**Book Product**:
A physical book cataloged as a Product. Its ISBN is the book's GTIN identifier, editions or formats with distinct ISBNs are distinct Products, and a printed cookbook belongs here when recorded as a possession.
_Avoid_: Cookbook, EPUB, ebook

**Product movement**:
A dated acquisition, exit, discard, or uncertain change involving a Product, derived from a product-linked Expense or explicit Purchase provenance.
_Avoid_: Product purchase, sale event

**Unlocated product**:
A Product whose movements net to one or more units owned, with no live inventory entry placing it anywhere. Says where the record is silent, not that the thing is lost — a consumable that was used up reads the same way, because inventory never auto-decrements.
_Avoid_: lost product, missing inventory, shrinkage

**Stock tracking**:
Whether a Product belongs on a shelf as Inventory. A Product's own decision wins; when it has none, it inherits the nearest Product Category's. Only an explicit or inherited not-tracked decision keeps an arriving order from asking to be received; tracked and undecided Products, and lines with no Product yet, still ask. The "Not on a shelf" triage holds only undecided Unlocated products; a tracked Product with nothing on a shelf is not in that view, and no saved view lists it.
_Avoid_: inventoried, shelved, stocked item

**Consumable**:
A Product that is used up and bought again, as opposed to a durable one that is kept. It describes the Product and never decides Stock tracking: saw blades are consumable and tracked, groceries are consumable and untracked.
_Avoid_: supplies, disposable

**Backstock**:
Inventory a member deliberately keeps of a Product that is not stock-tracked, such as a spare in the garage cabinet. It is recorded by hand where it sits; arriving orders never create it.
_Avoid_: stash, reserve, pantry inventory

**Ledger Party**:
Shown to members as a Person (People). An economic participant in household contribution accounting, and the identity behind Device ownership and Image Sighting reports. Its kind is exactly member, guest, or household. A null attribution is unknown; unknown is not a party.
_Avoid_: payer, account owner, beneficiary

**Owner**:
The member or guest who owns an Inventory entry. An owner set on the entry wins (Set here); Household is the entry set to no individual owner; otherwise the entry inherits one from acquisition evidence (the Expense beneficiary, then the vendor account unless opted out, then a sole-use individual payment account), and Confirm pins that inherited owner as Set here. An entry that inherits nothing reads Unknown. A Product's Owner is a read-only rollup of its live entries' effective owners (people, Household, Unknown); a Product with no entries shows the owner its single purchase would supply, and is otherwise blank.
Entirely unattributed Expense beneficiaries (no rows or only null-party rows, including allocations preserved by itemization) supply no ownership decision, so account defaults may apply. A named Household Party, split beneficiaries, conflicting beneficiaries, or known attribution on only part of an acquisition blocks weaker defaults. Financial attribution and its totals remain unchanged by ownership inheritance.
_Avoid_: belongs to, assigned to, buyer

**Mine**:
The orders and spending a member bought, plus those whose purchaser is unknown. It follows the purchaser. Groceries bought for the household are the buyer's, and a gift is the giver's. An Email is mine by its inbox, a Shop order by its connected account, and a charge by its cardholder. Any member can switch to Everyone, and search and household totals always cover everyone. Inventory's My stuff follows Owner.
_Avoid_: private, hidden, my purchases

**Shipment member**:
The linked Purchase's effective member is the buyer for incoming packages and the seller for outgoing packages linked to a recorded sale. Returns, outgoing packages without a recorded sale, and packages whose member is unresolved have no Member. The Shipments list opens on Mine, which includes packages with your name or no known Member. Calendar and notifications continue to use the linked purchaser for package activity.

**Sales ledger**:
All-time recorded sales, including local pickups, grouped by Purchase. Sold for counts qualifying item proceeds. Fees and shipping use their booked signs, so buyer-paid shipping increases net proceeds, and a fee reversal cancels its charge. Other lines reconcile the balance to the booked vendor total. An order contributes to gain or loss when the cost of all units sold is known and the other booked lines can be attributed to the sale. The total shows how many sales contribute to gain or loss.

**Inherited**:
A value a record takes from another record rather than storing itself (a parent task, a category ancestor, purchase evidence). Every client marks it with the same tree icon until someone sets or confirms a value; the three states read Inherited, Set here, and None. "Use inherited" returns a set value to inheriting ("Clear value" when there is nothing to inherit, so the reset only empties it) and "Set to none" (or the field's declared None label, such as "Set to Household") records an explicit None; a client offers only the actions that would change the field.
_Avoid_: derived, computed, default; "Use no value"

**My stuff**:
The Inventory entries whose Owner is the viewing member. Wardrobe narrows My stuff to the apparel category family. Books (`books` family) and Records (`music` family) include both the viewing member (`@me`) and explicitly shared stock (`@household`); another member's stuff is My stuff with that member as Owner.
_Avoid_: my products, belongings

**Inventory saved view**:
A saved view selects stock and declares how to show it. Collections open as photo grids. Operational views such as Needs a home open as rows. Changing layouts keeps the same selection of stock.

**Wardrobe**:
The apparel saved view opens on the viewing member’s stock. A brand narrows the current results. Opening the full vendor leaves that scope. A change to the title, type, size, brand or colors applies to everyone who owns that exact Product. Fit notes stay with the Inventory entry.

**Color family**:
One of sixteen broad colors that Products are filtered and grouped by. A Product can match two. Nothing chooses a family from a shade when a color name already says it.

**Color**:
One color name and the shade it stands for. A brand’s own color belongs to that brand. A shared word, such as Olive, belongs to every brand and carries a typical shade. A color is always one shade; “Black / Gold” looks up each half. A Product keeps only its brand and its color name, exactly as the maker writes it, and looks the shade up when it is shown, so correcting a color corrects every Product that uses it. Without an exact shade, a brand’s color borrows the shared word’s, then the family’s standard one. A person’s value outranks a manufacturer’s, then a photo’s, then a guess.
_Avoid_: swatch, colorway

**Own color**:
A family, second family or shade kept on one Product because that copy differs from its brand’s color, such as a faded shirt. It always wins, even when the shade looks like another family. “Use brand color” clears it. A member’s explicit None means the Product shows no color. Only a person sets one. Agreeing photos add a shade to the brand’s color instead.

**Inventory tag**:
A label on physical stock, visible to everyone who can see that entry. Product tags describe compatibility across copies. Inventory tags can describe a single copy. If one of three shirts needs both cleaning and tailoring, it counts once under each tag and the entry still holds three shirts. A tag on measured stock covers the whole entry. To discard leaves the item in stock until someone confirms disposal.

**Tag preset**:
A suggestion inherited through the Product Category tree. A member can pin or hide a tag on a category. The nearest choice wins. Changes to presets never change tags already on stock.

**Linked task**:
An optional Task for a tag on one Inventory entry. Clearing the tag detaches the Task and preserves its history. Completing the Task keeps the tag until someone clears it. Taking a coat to the tailor can be complete while the coat still needs work.

Tags can follow stock whose owner comes from a purchase. Members confirm that ownership before adding notes or linking a Task, so a later purchase correction cannot move those details to someone else. On explicitly shared stock, household members can see and edit the notes and tags.

**Background result alert**:
An optional message telling a household member what Cubby added through unattended processing. Related additions share one result, and several results can arrive as a digest. A member hears only about records that are Mine to them, or whose owner is unknown. When another member's package is delivered, they hear whose it is and nothing else.
_Avoid_: change notification, review request

**Device**:
One registered native app instance on a phone or Mac, identified independently of a session or push token; a reinstall can retain the same identity. Optionally owned by a Ledger Party member and linked to the physical phone or Mac as a Product. An automatic-work switch, set on the device itself, and a remote-pause override, set from the web, together decide whether the job dispatcher sends it companion work; either one is enough to make it a plain viewer.
_Avoid_: session, connection, install id

**Entity Link**:
A named pairing of two entities with no meaning beyond the pairing: the Products a purchase bought, a kit's component with a count, a task blocked by another. Removing a link removes neither entity, and a link is never a place to keep money.
_Avoid_: join row, edge table

**External Identifier**:
A name an outside system gave an entity — a retailer's product number, a barcode, a card statement's order reference — recorded with the source it came from. One identifier from one source names at most one live entity.
_Avoid_: source ref, foreign id

**Image Sighting**:
One party's report that a stored Image exists in their photo library or cloud asset store, made by one reporting Device. A sighting has no identity outside its Image. A repeat report for the same image, owner, and asset key replaces the sighting's observation columns rather than duplicating it. Several sightings on one Image are ordinary: Photo Library sync can put the same asset on a member's phone and Mac, and a photo shared between members can be reported by more than one Ledger Party.
_Avoid_: upload record, device attachment, image copy

**Capture Attribution**:
How confidently an Image's derived capturer, timestamp, and location reflect reality. `none` is the default with nothing derived; `derived` means one Ledger Party's Image Sightings (or, failing that, embedded EXIF) settled it; `ambiguous` means several parties scored equally and no sighting decides it; `confirmed` means a member set it by hand, and a confirmed value is never recomputed.
_Avoid_: provenance, source, upload metadata

**Household Party**:
The intentional shared participant used when spending or consumption belongs to the household collectively. It is not a synthetic person and does not imply a debt.
_Avoid_: default person, pooled user

**Expense Attribution**:
A statement of who consumed an Expense and which party initially funded it. Attribution describes allocation of existing cost; it does not create money.
_Avoid_: reimbursement, ownership percentage

**Ledger Transfer**:
A project-neutral movement between Ledger Parties. A transfer is distinct from the statement records that may evidence it.
_Avoid_: Expense, contribution line, duplicate bank movement

**Internal move**:
A Ledger Transfer whose sending and receiving party are the same, such as one person moving money between two of their own accounts. It is recorded for completeness and reported apart from transfers sent and received.
_Avoid_: internal transfer, self-transfer, account transfer

**Irregular category**:
A root Spending Category with spend in fewer than 3 of the trailing 12 complete months. The cash-flow baseline groups these into one row by default; like every category, each carries its mean (trailing total ÷ 12).
_Avoid_: one-off, rare spend, outlier

**Source Claim**:
An assertion that an external source supports an Expense or transfer fact, including the source amount and any explicit decision about a discrepancy.
_Avoid_: imported truth, automatic match

**Itemization**:
A Purchase recorded as the order's own item lines, each goods line naming its Product, rather than one lump amount or a slice of an un-itemized total. Goods paid in instalments are itemized by linking their Products to the Purchase, since an instalment line carries no Product. It describes the line shape, not whether the lines were checked against a document.
_Avoid_: reviewed lines, receipt itemization

**Itemization expectation**:
Whether the household expects a Purchase to be itemized: required for online orders with retrievable history, not expected for in-store shops, restaurants, groceries and one-amount services. It resolves from the transaction or Purchase, then the Vendor, then the Spending category, and an attached receipt or invoice makes it expected. No policy requires a document.
_Avoid_: receipt expectation, evidence expectation, receipt policy

**Lump**:
A Purchase or charge booked as an amount without its item lines.
_Avoid_: aggregate order, unitemized receipt

**Unpriced itemization**:
An order whose source prints its total and item names but no item prices. It books as one Lump Expense for the printed total beside unpriced item lines that still name their Products; the lines never take a share of the total, and settlement and sums count only the Lump. Later priced evidence replaces it on the same Purchase. It files no review.
_Avoid_: partial import, missing prices

**Waiting for order details**:
An empty Purchase that a confirmation without a total, or a shipping or delivery notice, created from the Vendor order number it prints. It carries no money and puts nothing in the Work queue; it exists so the mail and its Shipment have a record to attach to, and later order details itemize this same Purchase. Once deleted, no later notice creates it again. A new charge at the same Vendor and purchaser joins it while that charge books. For charges booked earlier, the finance catch-up only asks: one high-priority question per order in Needs you, whatever the amount, with one button per charge and "None of these", which refuses only the charges shown. It offers the charges within 14 days that have no order number, total or second line of their own. When the order's mails give one clear total, it offers only charges of that amount, and those whose bank line names the order. A charge whose bank line names this order comes first. A charge is left out when its bank text labels a different, whole order number, when somebody took it off this order, or when a member refused it for a mail of this Vendor with this order's number. A charge that could not join as it is, such as one with a refund, or without a project or outing that the order has, is not offered either; with no charge left, nothing is asked. The chosen charge brings its line, edits and outing along. Undo puts everything back, and refuses once anything on the order, line or charge changed. An undone or refused pair is not asked about again. A mail that says nothing was left to pay asks nothing.
_Avoid_: placeholder purchase, provisional order

**Contribution position**:
A party's cumulative outlay and transfer movement less attributed consumption. It is a reconciliation position, not an automatic claim that someone owes money.
_Avoid_: debt, settlement balance

**Attribution gap**:
An Expense role or Ledger Transfer the contribution reports cannot state from recorded or derived evidence. An assumed-household beneficiary, a not-yet-paid funder, and a single-account transfer with no matching unlinked counterpart are reported with the gaps as informational statuses or fallbacks, not missing data.
_Avoid_: attribution error, unattributed expense

**Credit**:
A negative Expense that changes actual cost, such as a vendor refund or a non-member's repayment of a cost the household fronted, such as a friend's share of a group trip. A repayment between members is a Ledger Transfer.
_Avoid_: contribution

**Meal preparation**:
One physical cooking of one Recipe occurrence planned into a Meal. A Meal Recipe occurrence has at most one preparation.
_Avoid_: inventory batch, recipe version

**Meal portion**:
An entered quantity and unit assigned to one Meal eater from a source Meal preparation at a target Meal. Nutrition is derived from the current preparation and Recipe. Effective intake is logged, assumed eaten, planned or skipped. Cubby uses the entered intent, household date and any legacy confirmation to resolve that state.
_Avoid_: serving, inventory decrement

**Meal eater**:
A member or guest Ledger Party named on a Meal portion or Meal food entry. The Household Party is not a Meal eater.
_Avoid_: household, unknown person

**Meal food entry**:
A quantity and unit of an Ingredient or Product, or named manual nutrient totals,
assigned to one eater at a Meal. Source conversions and nutrition remain live;
the entered amount is retained even when its nutrition cannot yet be calculated.

**Classification**:
A value from a fixed or household-edited vocabulary that sorts a record, such
as a Product Category's feature or a Spending Category.
_Avoid_: tag (Tags are free-form labels, not classifications)

**Product Category**:
Shown to members as an Item category. A classification of what a Product is, independent of why it was purchased.
Each category's description in the app defines what belongs in it.
_Avoid_: Spending Category, tag

**Spending Category**:
A classification of what an Expense's money was spent on, including an explicit
purpose such as Gifts. It can be known even when individual Products are
unknown, and it is the grouping spending analytics use.
_Avoid_: Product Category

**Compatibility tag**:
A free-form Product tag naming a compatibility or ecosystem, such as a battery
platform. Like every tag it is a label, not a classification.
_Avoid_: Product Category

**Classification policy**:
What a classification value implies about another field on the classified
record: the field is required, not expected, unknown, or not allowed.
_Avoid_: field rule, expectation (when meaning the whole policy)

**Connection**:
A named relationship between records with a witnessed evidence path.
[Entity connections](entity-connections.md) describes the graph and review entry points.

**Review decision**:
The household's verdict on a Suggestion, with any corrected value, reason or
supporting evidence. It is kept on the Suggestion beside automatic application
receipts, and a regenerated candidate never overwrites it.
_Avoid_: Feedback, Assessment

**Dismissal**:
A preference to stop presenting a candidate, without asserting whether the
underlying judgment is correct. Confirming distinct Products is a Review
decision, not a Dismissal.

**Email review**:
A Review decision about Email: a member's relevance label, a relevance resolution, a
link decision or a grade of a mail import outcome. Email reviews are retained
with the Email they judged and decide whether unattended work may reopen it.

**Identity conflict**:
Evidence that assigns incompatible identities to the same supposed variant,
such as a shared exact identifier with conflicting verified sizes or colors.
The contradictory facts need resolving before deciding whether records are
duplicates.

**Suggestion**:
A classification, field value or record change Cubby computed. A confident field
answer for an open or Cubby-held field is saved by its Automatic rule; anything
else waits: a Guess in the field's picker, a Disagreement, or a member action in
the queue. Each family retains its evidence in the owning domain.
_Avoid_: proposal, model suggestion, recommendation

**Cubby-set**:
A field value Cubby's Automatic rule wrote that no member has kept. Cubby may
revise it when evidence or a decision changes, or on a selected Sweep. A value a member, an
import or an agent wrote is never revised; a member may hand it back with Let
Cubby decide.
_Avoid_: auto, automatic value

**Guess**:
A below-bar answer for a field. It is never shown in a table cell; it is the
first row of the field's picker, labelled "Cubby's guess" and never selected.
_Avoid_: suggested chip, leaning

**Disagreement**:
A confident answer that differs from a value a person set. It is listed once in
Work when a member decision is needed. Keep rules the value out for that field for good.
_Avoid_: correction (the member's own fix)

**Precedent**:
A value a person set for the same field on a similar record, shown to the
decision model as evidence. Corrections of Cubby come first; Cubby-set values
are never precedents.

**Changes by Cubby**:
The list of values Cubby set on its own, with Keep and "Wrong, clear it" on each
row. Editing a value there is a correction.
_Avoid_: automation history

**Automatic decision**:
A classification or change already acted on without waiting for household
review. The household can review it afterwards and mark it Wrong.

**Statement gap**:
A missing input or decision that prevents a statement occurrence from becoming a
FinancialTransaction or supported spending. The record's machinery shows its
current evidence and actions. Applying an observation records durable decisions;
Purchase and Expense records carry spending. A transaction alone adds no spend.
_Avoid_: transaction suggestion, statement proposal

**Transfer pair suggestion**:
A Suggestion, in the `transfer_pair` family, that two opposite money movements
on different accounts are one Ledger Transfer or Internal move. Accepting it
creates any missing leg and pairs both; dismissing it suppresses that pair.
Sweeps do not create them. Statement transfer creates and pairs follow the opposite-leg clean policy.
_Avoid_: transfer match, auto-pair

**Suggestion family**:
One kind of Suggestion with its own evidence and review apply, declared on the
entities it touches, such as Transaction suggestions or Transfer pair suggestions. A family
a Sweep publishes declares how its candidates map to slots, fingerprints and
the checks it runs before publication.
_Avoid_: suggestion type, generator

**Slot**:
The place one subject's Suggestions occupy within a Suggestion family: one
statement charge, or one transfer pair key. Publication locks the slot, and a
dismissal anywhere in its history keeps later publications out of it.
_Avoid_: bucket, key (alone)

**Decision model**:
The closed-set classifier behind every Suggestion and Mail triage, using the
text classifier for text questions and the vision classifier for questions with
images. Stored stages and user-facing text say "decision"; the record's model
names which one answered.
_Avoid_: frontier model, chat model

**Correction**:
A member's fix of a Cubby-set value, recorded from the edit itself as a Miss with
the right value. It rechecks up to 25 similar Cubby-set values. A Suggestion
whose value differs from the current one is a Change (stored kind `correction`).

**Change**:
A Suggestion whose value differs from the record's current value.

**Addition**:
A Suggestion for a field that is currently blank.

**Miss**:
A Suggestion the household reports as wrong. A corrected value or verdict and
its evidence distinguish a confirmed Miss from uncertainty or a preference to
hide a candidate. A Miss is evidence for improving rules, prompts or
classification choices, not a standing instruction to hide the result.
_Avoid_: dismissal (a presentation preference, not a correctness verdict)

**Sweep**:
A bulk pass that computes Suggestions across a filtered set of records. A
member's "Find suggestions" starts a field Sweep over the chosen records and fields. A Sweep is a Run kind
whose families contribute Run steps; its evaluations are not child Runs.
_Avoid_: backfill (when the work produces Suggestions rather than derived data)

**Suggestion review**:
Open Work to review a pending member decision. Find suggestions opens its
Sweep under Changes. Before applying a decision, Cubby rechecks the current
evidence and refuses a stale result.

**Strength**:
How well a Suggestion's evidence supports it: strong, medium or weak, judged by
its family from that family's own evidence. Model confidence alone never makes a
Suggestion strong.
_Avoid_: quality (a record's completeness), score

**Impact**:
What a Suggestion would resolve if accepted, listed as the data-quality checks
its family says acceptance closes. It is a list, not a number.

**Automatic rule**:
A fixed, always-on, versioned code rule that applies matching Suggestions without
review: save a field answer at 85% or more for an open or Cubby-set field of an
`apply: "auto"` field, book clean spending and create clean income, transfers
and card payments from imports, and attach another source's copy of an
already-booked charge. Any other attach to an existing transaction needs review. Every field change a rule makes
is listed in Changes by Cubby and can be kept or cleared.
_Avoid_: auto-apply threshold, confidence cutoff, member switch

## Background Work

**Quiet hours** cover 23:00–07:00 Pacific. Automatic work waits to start. Member requests, admitted work and its retries can run at any hour.

**Ask**:
One question Cubby needs answered, such as a field suggestion or a model turn,
identified by exactly what it asks.
_Avoid_: Job, request, call

**Producer**:
Whoever supplies an Ask's answer: the Worker, the Pi, an Apple device, or a
Member session.
_Avoid_: Executor, runner

**Pi**:
Cubby's in-app agent. It works imports and record gaps on household funding under the [delegated authority contract](../adr/0031-member-sessions-answer-record-gaps.md).
_Avoid_: Pi agent, Luna

**Member session**:
A Claude or Codex session a member runs on their own subscription that picks up
queued background work, researches it, and answers it at no cost to the household.
It uses the same catalog as the Pi.
_Avoid_: Local agent, local producer, burn-down session

**Stranded Ask**:
A queued Ask that no producer will ever answer because nothing waits on it any more.
_Avoid_: Orphan, leaked Ask

**Evidence wait**:
An Email or record that stays open until a fact nobody has yet arrives, and reopens on its own when it does.
_Avoid_: Hold, parked, deferred

**Member hold**:
An answerable choice about likely duplicates, a settlement conflict, or an identity ambiguity, including whose a purchase is. It belongs to its record and outlives the Run that raised it.
_Avoid_: Hold, held for review, intervention, clarification

**Site stop**:
A sign-in or bot check that only the member can clear, in the browser. A store stays stopped until that member is signed in there again.
_Avoid_: intervention, Member hold

### Decisions

**Needs you**:
The single list of decisions waiting on a member, answered one at a time in place; a record shows the part of it that concerns that record.
_Avoid_: Inbox, triage, review queue, Pending

**Standing fact**:
An alias or purchaser assertion stored on the record it identifies.

**Group answer**:
A choice in Needs you that saves one standing fact for all records with the
same retained identity key.

## Purchase research

**Email**:
A message Cubby scanned from a member's mailbox, including unrelated messages. Every Email retains its sender, subject and received date; its Relevance determines whether its body and attachments are retained.
_Avoid_: OrderMail, order mail, receipt email, scanned message

**Relevance**:
Whether an Email evidences an actual household acquisition, payment, refund, subscription or order lifecycle, with the stage that decided it (rule, decision model, relevance model or a member's resolution). Confirmed service reservations and flight bookings, including forwarded confirmations, are related even without a price or order number; accompanying promotional text does not negate confirmation. Product-specific feedback requests that confirm a real purchase or return are related even without an order number or price. Carrier digests that identify a merchant and tracking number for an actual inbound parcel are related shipment evidence without order or payment details. USPS Informed Delivery digests, eBay member messages, person-to-person payments, marketplace payouts, seller statements, quotes, estimates and bids are unrelated; rules settle known senders before any model runs. Scanned letters, postal advertising and generic shipping promotions alone are unrelated; unreadable parcel details remain uncertain. Promotions and abandoned-cart or unfinished-checkout reminders are unrelated unless they independently confirm an actual purchase, completed payment or order lifecycle; product names, prices and checkout buttons alone are insufficient. Unreadable, incomplete or ambiguous evidence is uncertain. Only a related or uncertain Email keeps its content.
_Avoid_: triage result, classification verdict

**Mail discovery**:
Unattended paging of a member's mailbox that records every Email's Relevance, keeps related and uncertain content, and records exact coverage.
_Avoid_: mail sync, Gmail scan

**Classification-only backfill**:
A Mail discovery pass over mailbox history that decides Relevance with rules and the decision model alone and imports nothing, so Relevance can be reviewed before any Mail import.
_Avoid_: dry run, classifier-only scan

**Mail import**:
Unattended interpretation of classified Emails into Purchases, Expenses and Product resolutions.
_Avoid_: mail research, email processing

**Import outcome**:
What a Mail import did with one Email at its current checksum: Imported, Linked, Waiting, Needs research, Needs you, Unrelated or Not imported, plus Importing while a Run is still working on it and Failed when that Run ended without one. A reviewed Purchase link at the current checksum reads Linked over an earlier unresolved outcome or a Run that ended without one; an import's Imported still wins. An unresolved Email's Import gap category decides which: Cubby settles Waiting by itself (including an Evidence wait), an agent researches Needs research, and only a Member hold reads Needs you. A Mail import Run that records an outcome for every Email it admitted is completed, whatever those outcomes are.
_Avoid_: import status, unsettled, stuck

**Import gap**:
Why a Mail import left an Email unresolved (missing evidence, invalid extraction, identity ambiguity, member decision, waiting on a source, transient failure, attempt limit), with a reason. The category routes it: automatic, agent or human. Missing evidence is an Evidence wait that names what it proves (the bank charge, the Purchase, the receipt, the order or Email it waits on) and reopens when that evidence is accepted, once per evidence revision; identity ambiguity (identity or a likely duplicate) and member decision (a settlement conflict) are the Member holds.
_Avoid_: import error, blocker

**Waiting on a source**:
An unresolved Email whose order details live in another Email or in an order number no Purchase holds yet. When that source settles, the waiting Email is admitted again by itself; an unchanged Email is otherwise never re-run.
_Avoid_: held, blocked

**Exact identity match**:
An existing Product that already owns one of an imported line's identifiers, or whose name or alias equals the line's name apart from letter case and surrounding spaces. A merely similar name is never an exact identity match.
_Avoid_: fuzzy match, likely duplicate

**Distinct-from decision**:
A recorded judgment that an imported line is a different Product from an exact identity match, retaining a URL and excerpt in notes that show the difference (model, size, pack or kit contents). Without one, an import may not create a Product beside its exact identity match.
_Avoid_: force new, override

**Email pipeline**:
The ordered steps an Email can pass through: retrieval, rule, decision model, relevance model, member review, extraction preview, Mail import and Purchase association. For one Email, each step has run, was skipped because an earlier step decided, has not been reached, or failed.
_Avoid_: processing trail, stage ledger, triage

**Reclassify**:
Rerunning an Email's Relevance stages from its original, retrieving it again when its content was not retained. The new result is history; it replaces the Email's Relevance only when that keeps retained content, and never overrides a member's resolution. A held Email is kept without asking either model, and the rerun is recorded as kept: one a member's resolution holds, or an unchanged imported related Email whose retained content is an accepted Purchase source or link.
_Avoid_: rerun triage, retriage

**Vendor alias**:
Another name a Vendor trades under, recorded by a member, a Vendor merge, or Sender proof, so import finds the existing Vendor by that name.
_Avoid_: vendor nickname, similar vendor

**Vendor Account**:
A member's purchasing relationship with one Vendor, including guest checkout and in-store purchases. It groups that member's Purchases independently of who paid or which login supplied evidence.
_Avoid_: vendor login, payment account

**Sender proof**:
An undisputed exact address assigned to one Vendor identifies that seller and defines its mailbox search scope. Accepted receipt evidence can establish a mapping, but only a member can for an address at a personal mailbox provider, or for one without a `+` tag on a platform that many sellers share; member confirmations and exclusions retain precedence. Conflicting seller evidence suspends sender proof without changing the saved decision or historical Purchases. An Email can still prove the one Vendor that holds such an address when that Vendor has at least 9 in 10 of the address's accepted Emails, the Email prints its name, and no text, link or address in the Email mentions another Vendor the address has written for. That proof lets the Email import; it never links or books a notice by itself. A learned address without an accepted Email left proves what it did before Cubby learned it: the Vendor it was learned for, when only that Vendor's website is on its domain and no Vendor excludes it. Known generic addresses never identify one seller. A sender at the distinct registrable website domain of exactly one Vendor can also identify it; a shared domain alone never does. An order sent from the Vendor's own site belongs to that Vendor even when the Email prints another shop.
_Avoid_: domain match

**Research queue**:
The derived, unstored list of household records whose quality further research could improve.
_Avoid_: worklist, enrichment queue, backlog

**Work queue**:
The derived, unstored list of everything waiting to be done — research, review, repair, Problems and waiting work — across records, Emails, findings, Suggestions and Runs, composed from Work sources. It shows the same rows wherever a record appears; it assigns nothing. Problems is its saved view of the `problem` Work family.
_Avoid_: inbox, task list, assignments

**Work source**:
One domain's contribution to the Work queue: the reasons it can raise, its Work family and Executor, where its rows link, the actions they offer, and a query for its candidate rows. Domains declare Work sources; the queue composes them and owns filtering, search, sorting, Group by, saved views, counts and paging.
_Avoid_: work kind, routing rule, lane

**Work family**:
The kind of work a Work source contributes. The [Work family enum](../../packages/schemas/src/work-queue.ts) defines the available families.
_Avoid_: source (for the family), kind

**Executor**:
Who acts on a Work queue row: Cubby automatically, an agent session, a household member, or something outside the household (a posting window, a paused Run). The queue's Automatic, Agent, Review and Waiting views are its values.
_Avoid_: lane, assignee

**Work owner**:
The members who can act on a Work queue row, from the authority its Work source needs. Shared work lists every member, so filtering by a member (including Me) includes it; Unresolved means no current member holds that authority. It follows the source, never inventory ownership.
_Avoid_: waiting for, assignee, Either

**Burn-down**:
A member's Claude or Codex session working through the Research queue with ordinary writes that retain research in notes.
_Avoid_: enrichment run, sweep

**Research notes**:
Ordinary editable notes retaining useful links, record shortcodes, excerpts and observation or variant context. Notes do not certify a current field value; inherited values remain dynamic.
_Avoid_: citation status, verified field

**Quality tier**:
The weight and severity of an assessed check: **essential** (`3×`, halves the score while open), **core** (`2×`), or **polish** (`1×`).
_Avoid_: priority, importance level, severity bucket

**Defect** (shown to members as "Problem"):
A broken invariant or unresolved **Needs you** conflict on a record. A passing defect never adds points to a completeness score; an open defect forces the `defect` band and caps any numeric score below `100`.
_Avoid_: hard error, critical gap

**Complete (`100`)**:
A record with at least one assessed check, zero open gaps, zero open **Defects**, and zero accepted exceptions. A record satisfied only with an accepted exception caps at `99` (`complete_with_exceptions`).
_Avoid_: perfect, clean

**Order evidence policy**:
A vendor's declared source of purchase detail: `online_account` (retrievable online history or email), `receipt_only` (paper receipts the household expects to keep, such as hardware or contractors), or `not_expected` (no document expected, including stores whose paper receipts are routinely discarded).
_Avoid_: receipt policy, capture mode
