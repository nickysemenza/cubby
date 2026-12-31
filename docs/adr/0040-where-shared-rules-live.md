# ADR 0040: Where shared rules live

Status: Accepted December 22, 2026.

## Decision

A rule that more than one client needs has one owner, chosen by its inputs:

1. **The server (TypeScript)** when the inputs are stored records. Reads return
   the finished answer, including its wording; clients display it. Coaching
   readiness, calendar card text and status, food history and list batch
   summaries live here.
2. **Generated Swift** when the rule is a table, label or limit. It is declared
   in `packages/schemas` and rendered by
   `apps/web/generator/entities/render/swift-shared-constants.ts`. Meal slot
   hours, status labels, the nutrient list and the message privacy filter live
   here. The filter is fixed at build time so the server cannot relax it.
3. **Rust, through FFI and WASM,** when real computation must run on the device
   while typing, offline or on a photo, and more than one platform needs it.
   Recipe maths, units, parsing, display formats and photo hashing live here.

Swift keeps rules that mix in live device state. The Health sync story is one:
iPhone merges its running session with the reported run, and the wording depends
on the current time.

Wording both clients show lives in `packages/schemas/src/values/shared-copy.ts`,
which web imports and the same generator renders as Swift `SharedCopy`. String
catalogs were not chosen because Cubby has one language.

Copy follows the same rule. Text that states a schedule, limit or time window
formats the constant that sets it, and never retypes the value.

A rule written twice on purpose needs a file in
`packages/schemas/golden-vectors` that both sides test. This covers calendar
layout, record state badges, the Health sync story and the plain TypeScript
number formatters.

## Duplication checks

`pnpm check` uses Fallow to detect structural TypeScript clones and jscpd to
detect token clones in Swift and Rust. Both compare against the merge base with
`origin/main`, so a new copy can fail the check even when the original file
never changed. This catches repeated source blocks. The ownership rules and
golden vectors still guide changes when two implementations have drifted.

## Considered options

- **Server or Rust only.** Labels and limits would need a network read or an FFI
  call, and widgets need them offline.
- **Rust for every shared rule.** Web would load WASM to draw a calendar or print
  a label, and PostgreSQL cannot call it, so order and tracking number matching
  would still need a second copy in SQL.
- **A repository-wide duplication limit.** Exact copies were under 1% of the
  code when this was decided. A total percentage can miss a new copy, and
  the implementations that had drifted were already written differently.

## Consequences

- Calendar status depends on the household date, so clients reload when the day
  changes. A calendar viewed offline can show the previous day's status.
- Response fields for these answers are additions; installed Apple builds keep
  their own copy of a rule until they update.
