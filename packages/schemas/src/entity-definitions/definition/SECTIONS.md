# Declaring a record page

Every entity declares `presentation.sections`: what a record's page shows, in order. The generator gives every field, relation and report one owner and writes the result to `presentation.page`. Web, Swift, data-quality placement, link targets and the server's reads all use that result.

- Schema: `sections-schema.ts`
- Resolver: `apps/web/generator/entities/record-page.ts`
- Resolved types: `packages/schemas/src/record-page.ts`
- Planner: `apps/web/src/entity/entity-detail/plan/plan-detail-page.ts`

## The rules

1. **One owner.** On each surface, one section draws an output. The header is an owner too: title, emoji, chip, breadcrumb, date, state, kind, progress, `lines` and `aiSummary` are taken before any section.
2. **Sharing a read is fine.** A custom section lists what it draws in `draws` and anything else it needs in `reads`. The page loads both.
3. **A figure can be a digest.** It may repeat an output only if `jump` names the section that draws it, on every surface the figure is on.
4. **You don't declare the rest.** Relations with no owner get a table where one can be derived. Details, Connected, Photos, Documents and Activity then show whatever is left. Declare a section only to name it, move it or give it a different body.
5. **Nothing goes missing quietly.** Every report, relation and timeline needs an owner on page, inspector and native. A relation drawn as a link by its own field counts as owned. If a surface should do without one, say so in `leftOut`:

   ```ts
   leftOut: [
     {
       output: "report:launch.trace",
       surfaces: ["inspector"],
       reason: "Too long for a side panel",
     },
   ],
   ```

## Section kinds

| Kind       | Draws                                                                            | Use it for                                                                                                                  |
| ---------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `figures`  | 1 to 3 values                                                                    | The numbers that answer the page                                                                                            |
| `facts`    | `fields`, or `"stored-updates"` for every stored editable field nobody else owns | A named group of fields                                                                                                     |
| `relation` | One many relation, plus `contextFields` above it                                 | A table whose columns inherit the target's `list.embeddedColumns` (minus `backReferenceColumn`), or override with `columns` |
| `report`   | One `<entity>.<slot>` report                                                     | A server report with the standard body                                                                                      |
| `chart`    | Monthly spend over a connection view                                             | `relation:<key>` or a curated view                                                                                          |
| `timeline` | The timeline                                                                     | `events` or `lifecycles`                                                                                                    |
| `custom`   | Whatever `draws` lists                                                           | A component. The section id is its key in the entity plugin's `detailSlots`                                                 |

Output keys are `field:`, `relation:`, `records:`, `chart:`, `report:` and `view:` plus a key, or `timeline`, `photos`, `documents`. Report slots are listed in `packages/schemas/src/entity-report-slots.ts`. Use `view:<id>` for data only one component reads.

## Options every section has

| Option      | Default                                           | Meaning                                                                                                                                                                                                                                                             |
| ----------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `weight`    | `reference` for figures and facts, else `content` | `answer`, `content` and `evidence` fill the main column in that order. `reference` is the side column                                                                                                                                                               |
| `fold`      | `folded` for evidence, else `open`                | Whether it starts folded                                                                                                                                                                                                                                            |
| `tab`       | none                                              | `"always"` keeps it off the overview                                                                                                                                                                                                                                |
| `surfaces`  | all                                               | Any of `page`, `inspector`, `native`                                                                                                                                                                                                                                |
| `rows`      | 6 rows, or 10 lines for a custom section          | An `answer` section's own limit, or `"all"` when a missing row would mislead (a receipt and its total). Other weights cannot set it. A custom `answer` or workflow has no limit by default. `overviewRows` still draws every row when only a few would be held back |
| `whenEmpty` | none                                              | The action that keeps the section in place at zero: a section action id or `create:<entity>`                                                                                                                                                                        |
| `when`      | always applies                                    | Declarative stored-record predicate evaluated on the server (`eq`, `neq`, `in`, `notIn`, `gt`, `gte`, `lt`, `lte`, `truthy`, `falsy`, `nonEmpty`, `empty`, plus `all`, `any`, `not`). Workflows cannot declare `when`.                                              |

`whenEmpty: "create:<entity>"` works on a table that can add that entity, a report section that declares `create`, and a custom section. A report section can also set `raiseWarnings: true` (to promote strong warning notes into `<PageNotice>`), `statedChecks` (quality checks the report states in its own words), and `create` (`{ entity, intent?, label?, seed }`). A relation section can declare `createSeed` to prefill extra target create fields from parent record paths (`{ from: "vendorId" }`) or literals (`{ value: ... }`) alongside its back-reference `prefill`. A custom section's slot supplies the form request as `create(record)`, and the page draws Add. Never draw your own: the page offers it in the heading, at zero and in More, and only to a member who may create one. The detail read answers that: its `actions` carry a verdict for every `create:<entity>` the page declares, and a client treats a missing one as no. Declare a record that cannot take the new one in `createAvailabilityRules` (`action-availability.ts`), with the reason a member reads.

Relation tables that can create a record or include descendants offer that from More when empty, so most need no `whenEmpty`. Fact groups with an editable field do the same with `edit`.

### Relation columns (`embeddedColumns`)

Every entity that appears as the target of an embedded relation table owns one column set in `presentation.list.embeddedColumns` (identity column implied). When a relation section omits `columns` (including derived relation tables), the generator resolves `target.presentation.list.embeddedColumns` minus the section's `backReferenceColumn`, and emits that resolved list to both web and Swift.

- A target without `embeddedColumns` fails generation when a section inherits from it.
- An explicit `columns` array on a relation section stays literal as a per-section override (for example, adding a context-specific column or dropping a column when `backReferenceColumn` is `null` because the filter is not a direct reference).

### Closed sections and `selfReporting`

A closed section stays unmounted and reads nothing until it is opened. The page still knows whether it is empty when it can read one of its outputs itself: a field, a report, a chart, `records:`, or a relation the record graph counts.

A closed `evidence` section's reports load with the page, in a batch of their own, so a slow or failed one holds nothing else up. The page hides the section when they are empty and shows their digest on the fold. A closed one never polls.

`loadOnOpen` is only for a report whose read grows with the record's history, such as a run's operations or debug log. Give the reason:

```ts
loadOnOpen: {
  reason: "Lists every operation the run recorded.",
  summary: ["wallTime"],
},
```

Its reports are read when its fold or tab opens. Until then the page cannot tell whether it is empty, so the section always shows, and once opened it says when there is nothing. `summary` names fields that stand on the fold in place of a digest. Leave it out when no field says something true about the section.

When a closed `relation`, `report` or `custom` section draws only what its own component can read (a `view:`, a report that loads a page at a time, an uncounted relation), the generator asks you to choose:

- `selfReporting: true`: the component calls `useReportSectionLoad`. It mounts and reads while closed, so the page can hide it when empty.
- `selfReporting: false`: the section always shows, and reads nothing until it is opened.

Open sections, tabs and workflows never need it.

### Counts

A figure needs an exact count. `relation:<key>` has one only when the record graph reaches that relation and its list has no filter of its own; the generator rejects the rest, and reports that load a page at a time. Show a count field instead. A count that has not loaded or cannot be known reads "—", never 0.

`presentation.sameOutput` groups outputs that state one thing under two names. Drawing one owns them all.

## Example: a plain record

An invented `kite` with a maker, notes and flights.

```ts
sections: [
  { kind: "facts", id: "build", title: "Build", fields: ["makerId", "span"] },
  { kind: "facts", id: "about", title: "About", fields: "stored-updates" },
],
```

`about` takes every stored editable field except the title, `makerId` and `span`. The flights table is derived. Computed fields land in Details.

## Example: a tree with two different counts

An invented `shelfGroup`. `kiteCountAll` covers the group and its subgroups; the table lists the group's own kites. Those are different facts, so both show.

```ts
sections: [
  {
    kind: "figures",
    id: "totals",
    title: "Totals",
    figures: [
      {
        title: "Kites",
        show: "field:kiteCountAll",
        including: "subgroups",
        jump: "kites",
      },
    ],
  },
  {
    kind: "relation",
    id: "subgroups",
    title: "Subgroups",
    relation: "subgroups",
    weight: "answer",
    filter: { descriptor: "parentId" },
  },
  {
    kind: "relation",
    id: "kites",
    title: "Kites",
    relation: "kites",
    filter: { descriptor: "groupId" },
  },
],
```

`including` names the relation from the record to its own kind. The figure's label becomes "including subgroups". `field:kiteCountAll` and `relation:kites` are separate outputs, so nothing clashes.

If the header breadcrumb draws the whole ancestry, group it with the parent field: `sameOutput: [["field:path", "field:parentId"]]`. Leave them apart when it draws only the parent.

## Example: a workflow with one long-lived owner

An invented `launch` that runs, asks questions and finishes.

```ts
sections: [
  {
    kind: "custom",
    id: "launch-work",
    title: "Launch",
    weight: "answer",
    workflow: true,
    draws: ["report:launch.progress", "report:launch.findings"],
    reads: ["field:status"],
  },
  {
    kind: "custom",
    id: "launch-trace",
    title: "Trace",
    weight: "evidence",
    draws: ["report:launch.trace"],
  },
],
```

`workflow: true` places the section in every state and keeps it mounted, so drafts and selection survive the record finishing, folding and a change of tab. It needs the main column or `tab: "always"`: a side section's full view is a second place, so the generator rejects that. Its slot cannot have `applies` or `useVisible`. The planner passes it `opening: "live"` or `"finished"`, which decides what its component puts first. Fix that value when the page opens. Questions, review stage and other facts stay separate inputs to the component, read from the record.

## Drawing the plan

```ts
const plan = planDetailPage({ page, surface, loadOf, can, opening, reveal });
```

- `loadOf(output)` says how far each read has got. `undefined` is pending. Map every `field:` key to the record read, or it stays pending.
- Only `empty`, or `ready` with a count of 0, can hide a section. An error keeps its place, its overflow and its full view, and lists the reads to retry.
- `can(action)` answers for this member and this record.
- `linkTargets` says where each section went. For `hidden`, plan again with `reveal` set to its id.

Link with `recordSectionLink("vendor", id, "purchases")`. A section that entity doesn't have fails to compile.

## What the page does for every section

You get these without declaring anything. Don't rebuild them in a component.

- **Notices.** Wrap what needs the member now in `<PageNotice>` (`entity-detail/page/page-notice.tsx`). It shows under the title on a phone and above the main column on a wide page. Its state stays in your section.
- **Tables on a phone.** Relation tables draw as two-line rows (`PhoneRows`), with "Show as table" for sorting. A custom table does the same with `PhoneRows` from `ui/domain/phone-rows.tsx`.
- **Checks.** Gaps lists a check only while the section that owns it is folded, in another tab or drawing nothing.
- **Facts.** A fact's filter link shows on hover. On touch, tapping the label names it and tapping anywhere else on the row edits the value.
- **Zero figures.** A context line of nothing but zeros is dropped under a 0.
- **Folded lines.** A folded facts section names its first three recorded facts and skips unset ones. A folded report shows the report's digest; one with `loadOnOpen` shows its `summary` fields until it has been opened. A folded timeline sums up only what the page has already loaded; a closed one reads nothing. A custom section passes `summary` to `useReportSectionLoad`.
- **An empty overview.** When nothing fills the main column, the page says so in one line.

## Errors you will meet

Each starts with `<entity>.presentation.sections:`.

| Error                                                   | What to do                                                                                               |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `section "a" and section "b" both draw …`               | Delete one, move it to `reads`, or make the figure a digest with `jump`                                  |
| `the page header and section "a" both draw …`           | Drop the field from the section                                                                          |
| `… (same output as …)`                                  | A `sameOutput` group already has an owner                                                                |
| `no section draws …` (or `… on the inspector`)          | Give it an owner, group it with its twin in `sameOutput`, list it in `leftOut`, or delete it             |
| `leftOut names …`                                       | A section draws it there, or it never needed an owner. Delete the entry                                  |
| `… names report …, which does not answer for one …`     | The slot is another entity's, an operator view or a report over a collection. Declare one of your own    |
| `quality rule … has no placement`                       | Set the rule's `placement` to the field or section showing its evidence                                  |
| `quality rule … points at …`                            | The field or section is gone. Point at its new owner; `images` and `documents` follow whoever draws them |
| `figure "…" jumps to "…", which is not …`               | Use an id that exists on each of the figure's surfaces. A derived table's id is in the generated page    |
| `figure "…" counts …, which has no exact count`         | See Counts                                                                                               |
| `… starts folded and only its own component …`          | Set `selfReporting`                                                                                      |
| `… sets loadOnOpen, but …`                              | The section starts open, or the page loads no report for it. Delete it                                   |
| `… keeps create:…`                                      | The table adds something else or nothing. Fix or drop `whenEmpty`                                        |
| `… reads …, which only the section drawing it can load` | Read a `view:` of the component's own                                                                    |
| `… uses a reserved section id`                          | Rename it. The generic sections' ids, `tabpanel`, `side-details` and anything starting `tab-` are taken  |
| `… has no field left`                                   | Other sections own every stored editable field. Delete the section                                       |
| `… names field …, which is not a readable field`        | Check the key against the model                                                                          |

The resolver checks declared outputs only. If a custom component quietly repeats a number, review has to catch it.
