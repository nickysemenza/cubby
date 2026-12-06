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

1. Read tools (`entity_read`, `entity_graph_read`, `field_explanation`) take `{ action, input }` with `{ entity, id }` selectors and support `action: "describe"`. Inspect unfamiliar action schemas via `describe` before consulting `entities://catalog`; batch reads via `cubby call --batch` or Code Mode.
2. Read the entire plan first: every bed, dated heading, shopping line, and plant entry.
3. Resolve Locations (`entity_read` `{ action: "list", input: { entity: "location", filters: { search } } }` or `search_read.global`), then batch missing creates via `entity.commands`: beds `type: "bed"`, containers `type: "planter"`, open ground `type: "area"`. Set `type` even when linked to a Product; put soil notes in `Location.notes`.
4. Reuse or create the garden year's `Project` (`kind: "garden"`, `dates` Sept 1–Aug 31). Append watering, lessons, and skip-lists to `notes` only when absent so replays stay idempotent.
5. Snapshot existing Project Tasks once (`entity_read` `action: "list"`, `entity: "task"`, `filters: { projectId }`) and match replays by normalized name and due date before creating new rows. Batch Task writes (up to 50) via `entity.commands`; put heading dates on `Task.due`. Resolve existing `subjectProductId` via `entity_read` (`action: "resolve"`, `entity: "product"`) or `product_enrichment_read.bulk_product_candidates`; never create a Product for unbought lines.
6. Resolve cultivars in one `entity.resolve` (`{ entity: "plant", plants: { name, gardenGuideKey?, ingredientName? }[] }`), using only existing `gardenCropKeys` from `packages/schemas/src/garden-guide.ts`. Batch Plant updates via `entity.commands` for stated `verdict` (`notes` for reasoning) and packet/vendor maturity windows (`daysFromSowMin/Max`, `daysFromTransplantMin/Max`); crop defaults live in `apps/web/src/lib/garden-practice.ts`.
7. Snapshot existing Plantings for those Tasks and match replays by `(taskId, plantId, locationId, plannedWindow)`. Batch creates via `entity.commands`: `status: "planned"`, `locationId` (nullable), `plantId`, raw `quantity` and `plannedWindow` text, `taskId`, and existing `sourceProductId` only. Leave `season` and `transplantedOn` unset; Plantings carry no photos.
8. Create or reuse one season-end Task ("Review outcomes and verdicts") matched by title in the step 5 snapshot: it later sets `outcome`, `status: finished`, ends `season`, and updates Plant verdicts.
9. Verify in batches (`entity_read` `action: "list"` for Plantings by `taskId` and Tasks by `projectId`), comparing counts and named rows to the plan instead of reading row by row.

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
