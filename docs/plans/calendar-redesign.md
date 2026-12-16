# Calendar Redesign Plan (Single-PR Execution, Web + Apple)

Goal: every calendar view on web and Apple becomes dramatically better. The docked side panel that squeezes
content is replaced app-wide by a floating inspector, and a day's full list floats beside the grid and drills
into the existing record view. One branch (`t3/yearly-calendar-redesign`), one PR, built as sequential checked
units. **Done** = merged to `main`, deployed, verified live on production in the T3 preview browser (light and
dark), Sentry clean for the release, and the Apple TestFlight workflow dispatched on `main` and green.

Visual reference (prototypes, screenshots, team reports): `.cubby-dev/design/calendar-redesign/` in this
worktree (gitignored). `index.html` there is the option hub; `team/DESIGN-BRIEF.md` is the confirmed brief;
`team/<workstream>/REPORT.md` hold the per-workstream specs. Chosen options: day detail **B + Space peek**,
grids **A** with phone agenda **B**, long periods **A + Schedule lanes**, Apple **B**.

## Operator decisions (final)

1. Week→Month lead with planning ahead; 3 months / 6 months / Year lead with looking back.
2. Floating inspector replaces every docked panel on web (calendar, tables, Decisions, every RTable inspector host).
   Apple record lists keep the native `.inspector`; only the Apple calendar gets the floating day card.
3. Web and Apple ship in **one PR**. Nothing merges until both are green. No web-first fallback.
4. Day detail: one floating card at the right edge; stays open; retargets on click, arrows and J/K; breadcrumbs
   day › record › related record; edge-jumps off the selected day; `M` minimises to a pill; Esc steps back one
   level then closes; focus returns to the opener; Space gives a read-only day peek (no hover peek).
5. Grids: Sunday weeks; Week shows next week compact below; Month and 4 weeks fold to `+N more` and fit one screen.
6. Overdue open tasks and unpaid planned expenses roll forward to Today with `Nd late` (terracotta) when the
   window contains today. When it does not, they stay on their original date with late styling.
7. Dinners x/7 is the planning metric. Count meals typed dinner; show unslotted meals honestly (e.g. `5/7 · 2
   unslotted`) rather than undercounting; hide the metric when meals are filtered out or kinds are locked.
8. Related-record breadcrumb ships: `EntityRefLink` clicks inside the floating inspector push a crumb (via a
   panel navigation context) instead of navigating; ⌘-click and middle-click still navigate.
9. Phones (web): the day sheet has detents and drills into the record inside the sheet, with ↗ to the full page.
10. 3 and 6 months end at the current month. Year stays the calendar year.
11. Drag a range → summary bar (days, spent, cooked, tasks done) with Plan meals… / New project… / Open as list;
    long periods add "Open range" into the floating card.
12. Apple: iPhone entry is Library › Plan plus Today's week strip (no fifth tab); no drag-to-move on Apple v1.
    Apple scope includes Week, Month, Year (with lenses) on iPhone and Week, 2W, 4W, Month, Quarter, Year on
    iPad/Mac.
13. Web drag-to-move gets an Undo action on its toast.

## Corrections from the cross-check (binding)

- **Roll-forward lives in the read, not the items.** Add optional `rollForwardTo: plainDate` to
  `calendarWindowInput` (`packages/schemas/src/calendar.ts`). When set and inside the window, the server also
  reads overdue open tasks and unpaid planned expenses before the window (capped; overflow reported as a count)
  and buckets them on that day in `days[day].itemIds`. Items keep their true `startDate`. Apply it in
  `getCalendarRange` / `summarizeCalendarDays`, never in `getCalendarItems` (ICS and CalDAV feeds and MCP callers
  that omit the input keep today's behaviour). Precedent: cash-flow projection's overdue handling.
- **Plantings** need an overlap read (season start/end, `season` in `19-planting.entity.ts`) so a season bar
  shows in months without a milestone; define the rule for a missing finish date (runs to the window end, open cap).
- **Additive contract only** (installed Apple builds keep calling the new server): new optional inputs and
  fields, no new enum cases on existing fields.
- **Kind spec as data:** move colour token, dash, priority and section order out of `calendar-kind-registry.tsx`
  into `packages/schemas`, register a generated Swift artifact in `apps/web/generator/artifacts.ts`. React keeps
  glyph and card presentation.
- **Shared layout module** (pure; dates as day integers): placement (weeks-aligned and month rows), span
  segmentation, lane stacking with label spill and overflow counts, row fitting. Golden vectors in
  `packages/schemas/golden-vectors/` (same pattern as `household-day.json`), asserted by vitest and by Swift tests
  in `CubbyKit/Tests/CubbyKitTests`. Period maths (ranges incl. quarter/half-year ending at the anchor month,
  366-day cap with render-only padding) shared the same way.
- **Heat steps** as tokens in `packages/design-tokens/tokens.json` (light 10/22/34/46/58%, Warm Dark
  12/21/30/39/48% mixes into Sheet), then `pnpm generate`.
- **URL param** for lenses is `shade` (not `lens`, which means Summary | Full Record), declared in
  `calendar-search.ts` (its catchall treats unknown keys as filters). Record and day selection live in the URL
  so reloads and period changes keep them; lift inspector state out of `CalendarRangeRead`'s Suspense boundary.
- **Floating inspector is one system:** one layout-level navigation stack and one key handler (fixes nested Esc
  listeners from per-`SidePanel` drill stacks), built on the continuum's key hook and elevation
  (`useContinuumKeys`, `peek-popover.tsx`). Peek → Nested Sheet stays on continuum lists; the floating inspector
  replaces only the docked presentation. Calendar Space peek uses `PeekPopover`, handled on the cell.
- **All docked hosts migrate:** `SidePanelLayout`; `entity/table/table.tsx` (padding and absolute column);
  `generic-entity-list.tsx` (incl. shelf/contact-sheet asides); `usdafoodlist.tsx`; product- and
  spending-category lists (custom `renderInspector`); RTable `inspector` hosts: `domains/email/ui/mail-coverage.tsx`,
  `domains/run/ui/run-targets.tsx`, `domains/run/ui/decision-ledger.tsx`, `domains/ai/ui/db-metrics.tsx`,
  `domains/system/ui/pages/fetches-page.tsx`, `domains/system/ui/sources/sources-observability.tsx`,
  `entity/platform/entity-records-tab.tsx`, `entity/platform/entity-manifest-grid.tsx`, `domains/ai/ui/decisions-catalog.tsx`.
  One breakpoint. Trailing scroll room so the card never hides the last columns, columns menu or pager. Undo
  toasts clear the card. Hidden in print.
- **Phone sheet:** new non-modal `Sheet` mode with detents (the primitive has neither today).
- **ScheduleGrid** packed lanes are opt-in (other callers: garden workbench, planting list slots, project schedule).
- **Kind toggle counts:** hidden kinds are excluded server-side; either always read counts for every kind or show
  counts only for visible kinds. Decide in U3 and document.
- **Week view** reads two weeks while totals and `CopyLastWeekButton` stay on one week.
- **Interaction conflicts:** range-drag vs drag-move vs slot click in dnd-kit (350ms touch delay); dragging an
  item rolled forward onto Today moves its true date.
- **Docs in this PR:** `apps/web/DESIGN.md` (lines on overdue inset, detail continuum, layout, motion) and
  `apps/apple/DESIGN.md` gain a Calendar section and the floating inspector.

## Units (sequential, each ends in a check)

Team: Opus 5.5 and Fable 5.2 agents do the mechanical work in isolated worktrees branched from this branch; the
lead merges each unit here, re-runs its check, and commits. Gemini 4 Neon reviews the final diff. No new
dependencies (lockfile frozen). Each worktree runs its own `pnpm generate` (generated output is gitignored).

| Unit                       | Scope                                                                                                                                                                                                                                                                                                                                               | Owner | After                                   | Check                                                                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| U1 contract + layout       | `rollForwardTo` read, planting overlap read, meal counts/dinner slots in day summary, weekSummary, kind spec data + Swift artifact, heat tokens, period maths, pure layout module, golden vectors                                                                                                                                                   | Fable | —                                       | `pnpm generate`, `pnpm check`, vitest `unit` + `mcp-contract`; ICS feed tests unchanged                                                |
| U2 floating inspector      | One stack/key system, all hosts above, crumbs incl. related via `EntityRefLink` context, `M` pill, edge-jump, one breakpoint, non-modal detent Sheet, print hide                                                                                                                                                                                    | Opus  | — (parallel with U1)                    | vitest `unit` + `ui`; e2e `calendar.spec.ts`, gmail, relationship specs updated; open every host locally                               |
| U3 calendar shell          | URL state for day/record/shade, toolbar (segmented periods, kind toggles, avatars, ⋯), shared range-select bar, day content in inspector, Space peek, Undo on drag-move                                                                                                                                                                             | Opus  | U1, U2                                  | vitest `ui`; five entity calendars                                                                                                     |
| U4 grids + agenda          | Refined grid A, spans in lanes, roll-forward display, fold, week gutter, dinners metric, plan-dinner slots, phone agenda B                                                                                                                                                                                                                          | Opus  | U3                                      | every grid period light/dark, 1600 and 390                                                                                             |
| U5 long periods + Schedule | Weeks-aligned 3/6/12 on the layout module, shade lenses with legend, month gutter, range → card, Schedule packed lanes (opt-in)                                                                                                                                                                                                                     | Fable | U3 (parallel with U4 only in new files) | long periods light/dark at 1600 and 1800; garden/project schedules unchanged                                                           |
| U6 Apple calendar          | Typed `calendarRange` client, period maths + layout + kind spec mirrors with golden tests, CalendarScreen (iPhone Week/Month/Year; iPad/Mac Week→Year), floating day card + non-modal iPhone sheet, drill to `EntityDetailView`, Library › Plan + Today strip entry, replace `MealCalendarListView`, coverage flips + `ListSlotRegistry`, DESIGN.md | Opus  | U1 (parallel with U3–U5)                | `pnpm generate`, `pnpm apple check` (all legs), `pnpm apple check lint`, `pnpm apple mac` local build, simulator pass via device tools |
| U7 ship                    | Gemini diff review, full `pnpm check`, local verify of every view light/dark, PR, CI green, merge, deploy watch, production verify, TestFlight dispatch                                                                                                                                                                                             | Lead  | all                                     | below                                                                                                                                  |

## Production verification (T3 preview browser, light and dark)

- `/calendar` in all eight periods plus each shade lens; day card open, record drill, related crumb, Esc order,
  reload keeps state, Space peek, range select, Undo on a move (revert the move), phone width 390.
- Entity calendars (meal, task, expense, project, planting) and every floating-inspector host listed above.
- Garden and project schedules unchanged.
- An ICS feed fetch shows an overdue task on its true date; an MCP `calendar.range` call without `rollForwardTo`
  matches old behaviour.
- Real-data stress: overdue backlog on Today, a year of purchases (payload size, worker time), refunds (negative
  amounts) in heat bins, rent/tax outliers, unslotted meals, multi-year projects, December shipment pile-ups,
  plantings without finish dates, DST weeks.
- Post-deploy doctor per `.agents/skills/verify-cubby/SKILL.md`: release commit matches `origin/main`, Sentry
  (`nicky-mcp` sentry tools) shows no new issues for the release, Neon slow queries clean outside quiet hours.
- Apple: "Apple TestFlight" workflow dispatched on `main` (fresh dispatch on retry, never rerun) and green.

## Risks (ranked)

1. Roll-forward leaking into feeds/MCP, or missing items outside the window.
2. Floating swap misses a host, or nested Esc regresses.
3. Mac app breaks after merge (PR CI never compiles it); build locally with `pnpm apple mac` before merge.
4. Inspector closing on period change (state not lifted).
5. Real data volume on Today and Year.
6. Apple scope is the long pole and gates the merge.
