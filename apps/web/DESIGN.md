---
name: Cubby Paper & Hairline
description: Warm Light and Warm Dark from one token source, flatter paper-and-hairline surfaces (8px sheets, 6px controls/wells, 5px chips), decoupled domain vs state hues, Botanica Light / Warm Bone Dark primary CTA, and quiet 1px tinted proposal borders.
---

# Design System: Cubby — Paper & Hairline

## Overview

Cubby is a household record tool built for fast scanning over large real-world inventories. Warm paper neutrals, subtle hairline surfaces, system type and SF Mono figures keep dense records calm and legible. Web and Apple share one token palette 1:1 in Light and Warm Dark.

- **One token source.** `packages/design-tokens/tokens.json` generates `packages/design-tokens/brand.css` (web) and Apple `Colors.xcassets` / `CubbyMetrics.swift`. `apps/web/src/styles.css` maps `--brand-*` values onto semantic Tailwind roles. Change `tokens.json` or `styles.css`, never generated files.
- **Appearance.** `data-theme` on `<html>` holds the resolved scheme (`system` / `light` / `dark`, see `lib/hooks/use-appearance`). Components bind semantic tokens; Tailwind `dark:` variants are banned everywhere, including `ui/primitives/**` (`cubby/no-dark-variant`).
- **Type.** SF Pro / `system-ui` for text, SF Mono / `ui-monospace` with `tabular-nums` for shortcodes, money, counts and figures, and system editorial serif (`--font-editorial`: Iowan Old Style / Georgia, 0ms load, mirroring Apple New York `.design(.serif)`) for curated **Summary** display titles and story prose while **Full Record** stays pure SF Pro + SF Mono. Body and fact values are 13–14px, dense controls 13px, headings 22–26px at weight 650 with `-0.025em` tracking (`heading-page`), and hero KPI figures 32px (`text-hero`) SF Mono at regular weight (400). Hierarchy comes from size, never bolder figures. Nothing renders under 11px (`text-2xs`).

## Colors

### Paper-and-hairline surfaces

Avoid wrapping rounded cards inside rounded outer Trays. Group sections directly on the flat Canvas with hairlines and whitespace; reserve shadows strictly for floating overlays.

| Surface    | Light     | Warm Dark | Radius              | Tailwind                                 | Use                                                                   |
| ---------- | --------- | --------- | ------------------- | ---------------------------------------- | --------------------------------------------------------------------- |
| **Canvas** | `#F6F4EE` | `#131210` | —                   | `bg-canvas` / `bg-background`            | The page behind everything                                            |
| **Tray**   | `#ECE8DF` | `#1B1A17` | 10px `rounded-tray` | `bg-tray`, `<Tray>`                      | App sidebar & floating edge sheets only (never wrapping inline cards) |
| **Sheet**  | `#FFFFFF` | `#23211E` | 8px `rounded-sheet` | `bg-sheet` / `bg-card`, `<SunroomSheet>` | Working surface: record pages, dialogs, popovers, tables, cards       |
| **Well**   | `#F3F0E8` | `#171613` | 6px `rounded-well`  | `bg-well` / `bg-muted`, `<Well>`         | Inset inside a Sheet: entity pills, disabled inputs, tab tracks, code |

Hairlines are warm (`border-border` / `border-hairline-strong`); form inputs rest on `border-input-border` (≥3:1 contrast) and strengthen to `border-input-border-hover` on hover. Controls use `rounded-control` (6px) and chips use `rounded-chip` (5px).

### Colour grammar

Each role has one job and domain hues stay ≥15° OKLCH apart from state hues:

- **Domain = Place.** Plan (plum `domain-plan`), Cook (cinnamon `domain-cook`), Pantry/Inventory (deep teal `domain-pantry`), Garden (olive `domain-garden`), House (warm umber `domain-house`), Purchases (rose `domain-purchases`), Finance (steel blue `domain-finance`). Never encodes condition.
- **Condition = State.** Positive (pine/mint `positive`), Warning (ochre gold `warning` / `warning-ink`), Destructive (crimson `destructive`), Running (ocean `running` / `info`). Always a glyph plus a label (`StateBadge`), never colour alone.
- **Attention = Citron.** `bg-signal text-signal-ink` (`#DDF065` light, `#D9F05E` dark, always with dark ink or visible hairline border — never an inkless shape) marks Needs You badges and live counts only.
- **Urgency = Terracotta.** `text-urgency` / `bg-urgency-surface` (`#B23E15` / `#F5824E`) marks low-stock countdowns, overdue tasks/cells (`inset 2px` shadow, never shifting cell text), and the telemetry "now" line.
- **Primary action.** One filled CTA per view (`bg-primary text-primary-foreground hover:bg-primary-hover`): Botanica forest `#1B4332` in Light and Warm Bone `#EFECE4` with `#131210` ink in Warm Dark (distinct from both Positive and Citron). Inline row actions use `outline`/`secondary`. Links are `text-link` blue.
- **Unconfirmed proposals.** Quiet `1px` tinted border and fill (`border-proposal-border bg-proposal-surface`) with a plain `"Suggested"` label — no rainbow conic borders, no decorative `✦` sparkles.
- **Whole-dollar money.** Money drops a whole `.00` everywhere it reads as prose or a headline (`$2,270`, `€563`), and keeps fixed cents wherever amounts stack as a digit-aligned column: web table cells (`CurrencyValue` on the table surface, or `formatCurrency(v, 2, { fixedCents: true })`), list rails, and native trailing columns (`ValueFormat.columnCurrency` / `.usdColumn`).
- **Negative money.** Context-aware: expense credits/refunds use `positive` green in both tables and spend charts; net cash-flow deficits use `destructive` crimson.

## Component architecture: six owned layers

`apps/web/src/ui/` is six layers. Base UI (`@base-ui/react`) supplies behaviour (focus traps, popovers, dialogs, menus, ARIA). Visual skins are owned here; nothing is pulled from shadcn/ReUI registries.

| Layer         | Folder           | Owns                                                                                                                                                                                                         |
| ------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1. Primitives | `ui/primitives/` | `Button`, `Badge` / `Pill`, `Alert`, `Input`, `Textarea`, `Tabs` (counted), `Dialog`, `AlertDialog`, `Popover`, `Sheet`, `Tooltip`, `DropdownMenu`, `Select`, `Kbd`, `Skeleton`, `Spinner`, toasts, `Avatar` |
| 2. Surfaces   | `ui/surfaces/`   | `Tray` / `SunroomSheet` / `Well`, `Overlay`, `FloatingInspectorLayout` / `SidePanel`, `PeekPopover`, `NestedSheet`, page header and route tabs, layouts, popover elevation                                   |
| 3. Data-Ink   | `ui/data-ink/`   | Entity table (46px ↔ 30px), `NivoChartCard`, spark bars, meter bars, `CurrencyValue`, `DateDisplay`, matrices, trees                                                                                         |
| 4. Machinery  | `ui/machinery/`  | `IridescentProposalFrame`, `ProvenanceGlyph`, `LifecycleStepper`, `DispatchWidget`, value marks and source stacks                                                                                            |
| 5. Domain     | `ui/domain/`     | `RecordPill`, `StateBadge`, `RecordList`, `KeyNumbers`, `ChipCluster`, `FilterChips`, `KindTag`, `MediaCover`, `IconTile`, facts and ledger                                                                  |
| 6. Forms      | `ui/forms/`      | Fields, `Picker` / entity combobox, date spans, file drop, quantity and number inputs, chips input, sortable lists                                                                                           |

Shared hooks live in `apps/web/src/lib/hooks/`. The month/fortnight/week event grid lives with its only consumer in `apps/web/src/features/calendar/event-calendar/` (it carries a CSS-grid ARIA `grid` with a continuous bar overlay per week row). Files under `ui/` never value-import from `~/features/`, `~/entity/` or `~/integrations/` (`cubby/domain-layers`).

### Kitchen Sink

Open **System → UI** (`/system/ui`) to browse the web component catalog. **Examples** uses synthetic records and local state. Reset restores the samples. Orchard colors and compact spacing stay scoped to those examples and their overlays. Use the layer links or search by component name or file. The URL preserves theme, table density, stress data, reduced motion and capture settings.

When adding a component under `src/ui/`, register its file in `src/features/system/ui-catalog/catalog.ts` and render it in the corresponding `layer-*.tsx`. For a file with nothing to render, add its path and reason to `NON_VISUAL_UI_FILES`. **Completeness** links files to their examples. The completeness unit test rejects missing, stale and duplicate entries. The Chromium preview test renders the whole catalog and exercises both themes, worst-case data and dense rows.

### Primitive contract

- **Button.** It uses `rounded-control` and a warm hairline. Variants are `default` (Botanica CTA), `outline` (Sheet on hairline, Well on hover), `secondary` (Well), `ghost`, `destructive` (destructive surface + ink) and `link`. On phones, interactive controls keep their drawn size and extend a centred 44px `::after` hit target (`mobileSize="touch"`), so dense rows do not wrap. Only `default`/`lg` sizes get the 0.96 press scale.
- **Badge / Pill.** They use chip geometry (`rounded-chip`, `--pill-height`). Tones sit on their `*-surface` token with matching ink: `default`, `outline`, `secondary`, `info`, `warning`, `destructive`, `positive`, `plum`, `slate`, plus `signal` (Needs You) and `urgency` (overdue/low stock).
- **Tabs.** `TabsTrigger` takes `count` for counted tabs (`Overview · Recipes 12 · Purchases 4`). The figure is SF Mono tabular, and `0` dims instead of hiding so the row never reflows. Dossiers lead with an `All` tab. The active tab is a Sheet lifted out of the Well track, or an underline in `variant="line"`. Tab switches are instant.
- **Overlays.** `Dialog`, `Popover` and `Sheet` render on `bg-sheet` with `rounded-sheet` (Sheet edge sheets use `rounded-tray`), a hairline border, and `shadow-[var(--shadow-overlay)]` via `popoverElevationClassName`. Backdrops are a 20% ink wash with a 2px blur. Shadows belong only to floating layers.
- **Inputs.** They rest on `bg-sheet` with `rounded-control` and a hairline that strengthens on hover. When disabled they sink into the Well.

## Layout & navigation

- **Everything at a glance.** The full `SIDEBAR_SECTIONS` tree stays visible on desktop (`200px` Tray, `⌘\` collapse to `48px` icon rail) with domain dots, live counts, collapsible sections, Search (`⌘K`), Quick Create (`+`), and a quiet 1-line background status footer shown only when jobs are active/queued/stuck.
- **Rows.** The default entity row is `38px` (`--table-row-height`), switching to `28px` dense mode (`[data-table-density="dense"]`) via the toolbar toggle. Lists end in a computed summary footer and hidden-record footnote. Work (`/work`) uses a Split Inbox (left compact queue list with `J`/`K`, right decision pane with `A`/`S`, quiet top status strip).
- **Floating inspector.** A selection's detail opens in one app-wide inspector, `FloatingInspectorLayout` (`ui/surfaces/floating-inspector.tsx`), on every host: the calendar, entity tables and `RTable` hosts, shelves and contact sheets, and the decisions catalog. Content keeps its full width. At `768px` and wider, the inspector is a non-modal `aside` card on `bg-sheet` with `rounded-sheet` and `--shadow-overlay`. The card is fixed 16px from the end and bottom edges, its top aligned with the content, and its width set by `--side-panel-width` and its resize handle. It stays open and retargets as the selection changes. When the card would cover the selection, it jumps to the start edge (240ms, transform only). `M` minimises it to a pill and back. Hosts pad their scrollport, toolbars and footer by `--floating-inspector-inset`, so the last column, the column menu and the pager clear the card. Toasts move aside too. Below `768px` the same stack opens in a non-modal bottom `Sheet` with short, medium and full detents (`SheetDetentContent`), and the page stays usable up to medium. Record links inside the inspector push a level behind a `PanelCrumbs` path instead of navigating. `⌘`/`Ctrl`-click and middle-click still open the page, and `↗` opens the full record. One key handler serves every level: `Esc` pops one level, then closes and returns focus to the opener; `J`/`K` step the selection. The card opens over 180ms (`ease-cozy`, opacity and scale from 0.98) and closes over 100ms. A drill slides 16px and fades. `J`/`K` and retargeting are instant. Reduced motion keeps only the fades. The inspector is hidden in print.
- **Calendar.** One toolbar serves every period: `‹ Today ›`, the period title and its spend, and a segmented period control and a `⋯` menu (Connect Calendar, Copy last week's meals) on the first row; kind toggles (a kind-colour dot, the label, and the period's count in SF Mono), member avatar toggles and Filter on the second. Kind counts cover only the kinds on screen: a hidden kind is never read (the server leaves it out), so its struck-through pill carries no figure rather than costing a second read. The URL holds the inspector's `day` and `record` (`kind:id`) and the long periods' `shade`, so a reload or a period change keeps them. A day opens in the floating inspector as its root; a record opens one level under it (`Thursday, July 16 › Seal gaps`), so `Esc` steps record → day → closed. Day cells hold one roving tab stop: arrows move it (and the open day follows), `Enter` opens the day, `Space` opens a read-only peek beside the cell (no hover peek), `J`/`K` and `←`/`→` in the card step days. Dragging across empty day space (or `Shift`+arrows; a 350ms hold on touch) selects a range, tinted like selected text, and raises a floating bar with its days, spend, meals cooked and tasks done plus Plan meals…, New project… and Open as list; a drag that starts on a record moves the record instead. Moving a record by drag toasts with `Undo`, which restores its previous date.
- **Calendar grids.** Week, 2 weeks, 4 weeks and Month share one Sunday-first grid with a week gutter (Spent, Planned, Dinners x/7 with unslotted meals counted, open tasks). The gutter drops Dinners when meals are hidden or the kinds are locked. Week shows next week below in one-line rows; its totals stay on the active week. Multi-day spans (projects, planting seasons, shipments) stack on the shared `@cubby/shared/calendar-layout` engine, at most 3 lanes per week row. Spans that get no lane count as `+N ongoing` in the gutter, and the day card still lists them. A bar that continues from an earlier row shows its title at the row start, and a short bar's title spills up to two free cells. Month and 4 weeks fit one screen: rows fold to `+N more`, which opens that day. Late tasks and planned spend roll onto Today with a terracotta `Nd late`, and `+N more late` for those past the read. An empty dinner slot on today or the next two weeks offers `+ Plan dinner`. Below `768px` the grid is an agenda: day sections with Lunch/Dinner slots, the late block on Today, and the days before today folded into `Earlier`.
- **Detail continuum.** **Peek** (`Space`) is a floating popover; **Nested Sheet** (`Enter`) is a right slide-over; **Record Page** (`⌘Enter` or deep link) offers a **`Summary | Full Record`** lens toggle in the hero (`?lens=summary|record`, `V` shortcut, smart per-domain defaults). **Summary** composes shared editorial blocks (or specialized Recipe/Project/Meal views) with a counted `"In Full Record"` footer. **Full Record** (the Dossier) keeps every field, tab, inline editor, and provenance check, with a 3-figure hairline stat strip, quiet `◐` unconfirmed-fact indicators, zero-count tabs folded into `More ▾`, and a capped `260px` hairline right rail (`Needs you`, `State`, top-3 `Gaps`, top-4 `Connected`, plus a `"Record machinery"` disclosure).
- **Charts.** Analytics use `@nivo/*` with the warm theme (`lib/nivo-theme.ts`), multi-hue palette series, readable legends/center totals, and a `Rows` toggle. Finance → Insights holds financial analytics only; inventory, product and recipe analytics live in their domain hubs.
- **Motion.** Motion animates only `transform` and `opacity` through interruptible CSS transitions and `@starting-style` (`--brand-motion-exit` 100ms, `-fast` 120ms, `-standard` 180ms, `-slow` 240ms, `ease-cozy`). Hover states are gated on `@media (hover: hover)`. Every 100+/day keyboard action is instant. No `transition-all`, no skeleton shimmer, no infinite `animate-ping`.

## Icons

Every icon is named for what it means in `packages/shared/src/icons.ts`, which pairs a Phosphor glyph (web) with an SF Symbol (Apple). To add one, add an entry named for the meaning (`archive`, not `box`), mark a reused glyph with `sameGlyphAs`, and run `pnpm generate`. Web imports `~/ui/icons/<name>.gen` (`EditIcon`); schema data (option glyphs, entity and sidebar icons) stores the name. Only the registry modules import `@phosphor-icons/*`. An entity's entry also holds its `emoji`, the text fallback for places that can't draw an icon (CLI output, notifications, share text). Generation copies that emoji into the compiled presentation, roster, summaries and Apple manifest, so entity declarations don't restate it. A record's own emoji field is separate editable data.

Option glyphs load lazily through `ui/domain/option-glyphs.gen.ts`, except two rosters drawn synchronously. `pnpm generate` turns the `productCategory.feature` and `location.type` option glyphs into `CATEGORY_ICONS` and `LOCATION_ICONS` (`~/entity/generated/{category,location}-icons.gen`), value → component. It fails on a missing, extra or duplicate value. To change a category or location icon, edit the option's `glyph` in its declaration, never a web map.

## Formatting

- Use `formatCalendarDay` for civil dates and `formatInstant` for instants in `lib/date-format.ts`. Named presets include `dateShort`, `monthDay`, weekday labels, `clock` and date-time stamps. Timestamp strings carry a UTC offset or `Z`. Use `relativeDay` from `lib/date-span.ts` for civil distances and `formatRelative` or `formatCompactRelative` for elapsed time. `DateDisplay` owns live record labels and exact tooltips.
- Use `formatCurrency` or `CurrencyValue` for money. Set `fixedCents` for aligned columns. Compact currency is for charts with full amounts in accessible labels. Use `formatCount` for grouped numbers and `formatPercent` for ratios in `lib/number-format.ts`.
- Use `tryFormatAmount` for labeled amounts and ranges, and `formatDisplayQuantity` for computed quantities in `lib/quantity-presentation-core.ts`.
- `cubby/no-inline-display-format` enforces shared formatting in handwritten app code outside root `lib/`. Its exact file and operation exceptions cover protocol and query values, scheduling, and locale-configurable calendar labels.

## Do's and Don'ts

### Do

- **Do** pick the surface by nesting: Canvas → Tray → Sheet → Well. Pick the radius from that rung.
- **Do** render every entity shortcode as an `<EntityRefLink />` pill, and every shortcut as `<Kbd>`.
- **Do** draw state with `StateBadge`, money with `CurrencyValue` / `formatCurrency`, counts with `formatCount`, and ordinary overlays with `Overlay`.
- **Do** keep 44px phone touch targets, visible focus rings, and 4.5:1 text / 3:1 mark contrast in both appearances.

### Don't

- **Don't** use `dark:` variants, hardcoded palette or hex colour classes, or inline `rgba` shadows. Bind semantic tokens instead.
- **Don't** spend citron on anything except attention, or the iridescent hairline on anything except an unconfirmed proposal.
- **Don't** add decorative cards, invented metrics, placeholder illustrations or hand-coded chart SVGs.
- **Don't** pull visual skins from shadcn/ReUI registries, or bring back the retired pre-Sunroom token aliases and 12px/22px cramped defaults.

## Enforcement

These Oxlint rules hold the system in place (`vite.config.ts`, `tools/oxlint/cubby/`):

| Invariant                                                         | Enforcer                                                                                                                                                        |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Semantic tokens only, no `dark:` / palette classes / rgba shadows | `cubby/no-dark-variant`, `cubby/no-hardcoded-color-class`, `cubby/no-inline-rgba-shadow`                                                                        |
| Nothing renders under 11px (`text-2xs`)                           | `cubby/no-sub-floor-text-size`                                                                                                                                  |
| Entity shortcodes render as pills                                 | `cubby/no-raw-entity-shortcode`, `cubby/no-placeholder-entity-ref-name`                                                                                         |
| Icons come from the registry (`packages/shared/src/icons.ts`)     | `cubby/no-direct-icon-import`                                                                                                                                   |
| Owned primitives instead of raw elements                          | `cubby/no-raw-kbd`, `cubby/no-raw-table`, `cubby/no-raw-details`, `cubby/no-native-select`, `eslint/no-restricted-imports`, `cubby/no-native-number-date-input` |
| Ordinary overlays go through `Overlay`                            | `cubby/no-ordinary-dialog-bypass`                                                                                                                               |
| One record-list engine                                            | `cubby/no-direct-column-layout`                                                                                                                                 |
| Layer boundaries                                                  | `cubby/domain-layers`, `cubby/no-domain-barrel`                                                                                                                 |
| Formatting through shared helpers                                 | `cubby/no-undefined-money-class`                                                                                                                                |
| Data safety (never relaxed for UI work)                           | `cubby/require-soft-delete-filter`, `cubby/purchase-agent-boundary`                                                                                             |
