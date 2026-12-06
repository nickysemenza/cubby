---
name: garden-plan-import
description: Turn a seasonal garden plan document (beds, per-bed per-season plantings, a dated work calendar, a shopping list, a plant index with variety/source/seed-stock, grow/skip verdicts, watering/lessons prose) into Cubby Locations, a season Project, Tasks, Plants, and planned Plantings via the MCP entity tool (create and commands actions). Use when the user supplies a garden plan, seasonal plan, bed plan, or planting plan and wants it imported or ingested into Cubby.
---

# Import a seasonal garden plan

Cubby has no bespoke garden workflow — a plan becomes ordinary generic-entity
records: `Location`s for beds, one `Project` for the season, `Task`s for its
calendar rows and shopping lines, and planned `Planting`s. This skill is the
playbook for that decomposition, not a new capability.

## Read this model first

```
Location (bed/planter/area) ──< Planting >── Plant (cultivar/species; gardenGuideKey = crop,
                                    │                verdict, days to maturity,
                                  taskId             ingredientId informational)
                                    │
                                  Task >── Project (kind: "garden")
```

- A Planting lives in **one** Location (`locationId`, nullable) and carries
  `status: planned | growing | finished`. **Every planting this skill creates
  is `status: "planned"`, even a plan row that says "plant now."** The import
  captures the plan's _intent_; sowing or transplanting is a later household edit
  (setting `season` or `transplantedOn` and flipping `status`) — this skill
  never claims work already done. Nursery-bought seedlings take `transplantedOn`
  alone with `season` unset so timelines infer their start without inventing a
  sow date.
- One `Project` per garden year (`kind: "garden"`) holds every Task and
  planned Planting for that year. The year runs from the fall reset to the
  end of summer (Sept 1–Aug 31 where winters are mild), so a fall sowing and
  the summer crop that follows it share a Project. Put dates on `Project.dates`.
  Watering schedules, lessons learned, and
  skip-lists that are prose, not a record, go in `Project.notes` wholesale (append,
  never overwrite) — do not decompose narrative into fake records to house it.
- A `Task` exists for every calendar row and every shopping-list line. A
  planting's `taskId` points at the Task that will do the sowing/transplant,
  so "what does this plan still ask of me" is always `entity_read({ action: "list", input: { entity: "task", filters: { projectId } } })`.
- A Planting names its `Plant` (`plantId`), never free-text variety. A Plant
  is one cultivar ("Sun Gold F1") or, with no cultivar, the species
  ("Fenugreek"); its `gardenGuideKey` is the crop. Plant verdicts
  (`yes | maybe | no`) carry the plan's grow/skip decisions; the reasoning
  goes in `Plant.notes`. Resolve undecided cultivars ("DiCicco or Belstar")
  using the top pick with alternates noted in `Plant.notes`. A crop-level "never
  here" is a species Plant with verdict `no`.
- Seed packets and live plants become `Product`s only once **bought** — run
  `purchase-import` at that point, set `Product.growsPlantId` and the
  Planting's `sourceProductId`. A plan's shopping list is Task rows (vendor
  URL and price in the Task notes), not Products; the seed drawer itself is
  Inventory, not modelled by this skill.
- Bed grid positions (row/section within a bed) are not modelled — no child
  Locations, no position field. If the plan places "row 2 of bed 3," that
  detail lives in the Planting's `notes` or `quantity` text, not a new
  Location. Link `parentId` only when an existing or named parent yard/property
  Location exists; do not invent a synthetic root.

## Default workflow

1. Every read tool (`entity_read`, `entity_graph_read`, `field_explanation`) uses uniform `{ action, input }` with `{ entity, id }` selectors and supports `action: "describe"` (`input: { actions: [...] }`). Read the action schema via `describe` when a required field is uncertain; consult `entities://catalog` only if needed. Use `cubby call --batch` or Code Mode to batch reads across stages.
2. Read the whole plan document before writing anything. Note every bed
   name, every dated heading, every shopping line, and every plant-index
   entry (variety, source, seed stock) — a partial read produces a partial
   import that reads as complete.
3. Resolve Locations. Search existing Locations by name before creating any
   (`entity_read({ action: "list", input: { entity: "location", filters: { search: "..." } } })` or
   `search_read.global`). Create only what's missing (batch independent creates
   via `entity.commands`): beds `type: "bed"`, pots/
   containers `type: "planter"`, open ground `type: "area"`. Set `type`
   whether or not the Location links a Product (a bought raised bed still
   carries `type: "bed"`) — the Product supplies identity and price, `type`
   states the form factor; the two are independent. Soil/condition notes
   from the plan go on `Location.notes`.
4. Reuse the garden year's `Project` (`kind: "garden"`, `dates` Sept 1–Aug 31)
   if one exists; otherwise create it. Append watering schedules, lessons, and
   skip-lists in `notes` only when not already present (avoid duplicating notes
   on replay or plan revision).
5. Snapshot the Project's existing Tasks once (`entity_read({ action: "list", input: { entity: "task", filters: { projectId } } })`)
   for replay matching by normalized name and due date before creating new
   rows, so retrying or revising a plan updates or reuses existing Tasks instead
   of minting duplicates. Batch independent Task creates/updates per stage via
   `entity.commands` (up to 50). Put heading dates on `Task.due` (calendar
   headings like November use a date inside that window).
   Resolve `subjectProductId` with `entity_read({ action: "resolve", input: { entity: "product", ... } })`
   (or `product_enrichment_read.bulk_product_candidates`) when a matching
   Product already exists; never create one for a not-yet-bought line.
6. Resolve cultivars in one batch with `entity.resolve`
   (`{ entity: "plant", plants: { name, gardenGuideKey?, ingredientName? }[] }`). `gardenGuideKey` must be
   an existing key in `packages/schemas/src/garden-guide.ts`
   (`gardenCropKeys`) — never invent one. Then batch Plant updates via
   `entity.commands` with what the plan states: `verdict` from its grow/maybe/skip lists (reason in
   `notes`), and `daysFromSowMin/Max` or `daysFromTransplantMin/Max` only
   from a packet or vendor listing the plan cites (URL in `notes`) — crop
   estimates already live in `apps/web/src/lib/garden-practice.ts`.
7. Snapshot existing Plantings for the Project's Tasks before creating planned
   Plantings so replays match by `(taskId, plantId, locationId, plannedWindow)`
   instead of duplicating rows. Batch independent Planting creates via
   `entity.commands`: `status: "planned"`, `locationId` (`null` if
   unassigned), `plantId`, `quantity` (text, as stated — never parsed),
   `plannedWindow` (text, as stated), `taskId` pointing at the Task from step 5,
   and `sourceProductId` only when the seed Product already exists. Leave
   `season` and `transplantedOn` unset at import time. No planned Planting
   carries photos — planting has no photo gallery.
8. Create or reuse one end-of-season Task in the Project, "Review outcomes and
   verdicts", due at the season's end (match by title in the step 5 snapshot so
   replays never create a second review Task): it sets each Planting's
   `outcome` (`succeeded` if it yielded anything, else `failed`, reason in
   `notes`), `status: finished`, ends `season`, and updates Plant verdicts.
9. Verify in batches: list Plantings with the created `taskId` filters and
   Tasks with the Project filter (`entity_read` with `action: "list"`), then
   compare counts and named rows to the plan. Do not make one verification read
   per row.

## What NOT to import

- Prose the plan states as reasoning or caveats (why a bed is resting, a
  watering-frequency rule of thumb) — that's `Project.notes`, not a record.
- Bed grid positions and row layout — not modelled anywhere.
- Watering timer schedules beyond a `notes` mention — Cubby has no
  reservation or timer semantics (see the trusted-household tenet in
  [README.md](../../../README.md#tenets)).
- Seed packets for lines not yet purchased — those are Task shopping lines,
  never speculative Products.
- Photos on a planned Planting — planting has no photo gallery
  (`capabilities.images: false`); garden photos live only on GardenEntry,
  added later once the household logs entries.
