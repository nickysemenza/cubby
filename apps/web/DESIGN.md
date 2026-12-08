---
name: Cubby Paper & Hairline
description: Warm Light and Warm Dark from one token source, flatter paper-and-hairline surfaces (8px sheets, 6px controls/wells, 5px chips), decoupled domain vs state hues, Botanica Light / Warm Bone Dark primary CTA, and quiet 1px tinted proposal borders.
---

# Design System: Cubby — Paper & Hairline

## Overview

Cubby is a household record tool built for fast scanning over large real-world inventories. Warm paper neutrals, subtle hairline surfaces, system type and SF Mono figures keep dense records calm and legible. Web and Apple share one token palette 1:1 in Light and Warm Dark.

- **One token source.** `packages/design-tokens/tokens.json` generates `packages/design-tokens/brand.css` (web) and Apple `Colors.xcassets` / `CubbyMetrics.swift`. `apps/web/src/styles.css` maps `--brand-*` values onto semantic Tailwind roles. Change `tokens.json` or `styles.css`, never generated files.
- **Appearance.** `data-theme` on `<html>` holds the resolved scheme (`system` / `light` / `dark`, see `lib/hooks/use-appearance`). Components bind semantic tokens; Tailwind `dark:` variants are banned everywhere, including `ui/primitives/**` (`cubby/no-dark-variant`).
- **Type.** SF Pro / `system-ui` for text and SF Mono / `ui-monospace` with `tabular-nums` for shortcodes, money, counts and figures. Body and fact values are 13–14px, dense controls 13px, headings 22–26px at weight 650 with `-0.025em` tracking (`heading-page`), and hero KPI figures 32px (`text-hero`) SF Mono at regular weight (400). Hierarchy comes from size, never bolder figures. Nothing renders under 11px (`text-2xs`).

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
- **Negative money.** Context-aware: expense credits/refunds use `positive` green in both tables and spend charts; net cash-flow deficits use `destructive` crimson.

## Component architecture: six owned layers

`apps/web/src/ui/` is six layers. Base UI (`@base-ui/react`) supplies behaviour (focus traps, popovers, dialogs, menus, ARIA). Visual skins are owned here; nothing is pulled from shadcn/ReUI registries.

| Layer         | Folder           | Owns                                                                                                                                                                                                         |
| ------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1. Primitives | `ui/primitives/` | `Button`, `Badge` / `Pill`, `Alert`, `Input`, `Textarea`, `Tabs` (counted), `Dialog`, `AlertDialog`, `Popover`, `Sheet`, `Tooltip`, `DropdownMenu`, `Select`, `Kbd`, `Skeleton`, `Spinner`, toasts, `Avatar` |
| 2. Surfaces   | `ui/surfaces/`   | `Tray` / `SunroomSheet` / `Well`, `Overlay`, `SidePanel`, `PeekPopover`, `NestedSheet`, page header and route tabs, layouts, popover elevation                                                               |
| 3. Data-Ink   | `ui/data-ink/`   | Entity table (46px ↔ 30px), `NivoChartCard`, spark bars, meter bars, `CurrencyValue`, `DateDisplay`, matrices, trees                                                                                         |
| 4. Machinery  | `ui/machinery/`  | `IridescentProposalFrame`, `ProvenanceGlyph`, `LifecycleStepper`, `DispatchWidget`, value marks and source stacks                                                                                            |
| 5. Domain     | `ui/domain/`     | `RecordPill`, `StateBadge`, `RecordList`, `KeyNumbers`, `ChipCluster`, `FilterChips`, `KindTag`, `MediaCover`, `IconTile`, facts and ledger                                                                  |
| 6. Forms      | `ui/forms/`      | Fields, `Picker` / entity combobox, date spans, file drop, quantity and number inputs, chips input, sortable lists                                                                                           |

Shared hooks live in `apps/web/src/lib/hooks/`. The month/fortnight/week event grid lives with its only consumer in `apps/web/src/features/calendar/event-calendar/` (it carries a CSS-grid ARIA `grid` with a continuous bar overlay per week row). Files under `ui/` never value-import from `~/features/`, `~/entity/` or `~/integrations/` (`cubby/domain-layers`).

### Primitive contract

- **Button.** It uses `rounded-control` and a warm hairline. Variants are `default` (Botanica CTA), `outline` (Sheet on hairline, Well on hover), `secondary` (Well), `ghost`, `destructive` (destructive surface + ink) and `link`. On phones, interactive controls keep their drawn size and extend a centred 44px `::after` hit target (`mobileSize="touch"`), so dense rows do not wrap. Only `default`/`lg` sizes get the 0.96 press scale.
- **Badge / Pill.** They use chip geometry (`rounded-chip`, `--pill-height`). Tones sit on their `*-surface` token with matching ink: `default`, `outline`, `secondary`, `info`, `warning`, `destructive`, `positive`, `plum`, `slate`, plus `signal` (Needs You) and `urgency` (overdue/low stock).
- **Tabs.** `TabsTrigger` takes `count` for counted tabs (`Overview · Recipes 12 · Purchases 4`). The figure is SF Mono tabular, and `0` dims instead of hiding so the row never reflows. Dossiers lead with an `All` tab. The active tab is a Sheet lifted out of the Well track, or an underline in `variant="line"`. Tab switches are instant.
- **Overlays.** `Dialog`, `Popover` and `Sheet` render on `bg-sheet` with `rounded-sheet` (Sheet edge sheets use `rounded-tray`), a hairline border, and `shadow-[var(--shadow-overlay)]` via `popoverElevationClassName`. Backdrops are a 20% ink wash with a 2px blur. Shadows belong only to floating layers.
- **Inputs.** They rest on `bg-sheet` with `rounded-control` and a hairline that strengthens on hover. When disabled they sink into the Well.

## Kitchen sink: `/system/ui`

`/system/ui` (System → UI, or ⌘K "Design system") draws every owned component on synthetic records. Its catalog lives in `src/features/system/ui-catalog/`, and its specimens are grouped by layer, with a Tokens section from `@cubby/design-tokens/tokens.json` and an Entity Chrome section for `EntityRefLink`, `EntityCover` and page-header chrome. The default **All** view is one long, un-virtualized page that ends in a completeness table. Each overlay shows its chrome inline and also has a live trigger.

- **Sandbox bar.** It is sticky, and every control lives in the URL so a view can be shared. **Search** (`q`) filters by title or file. **Theme** (`theme`) is App, Light, Warm Dark or Side-by-side, which draws each specimen in a `data-theme="light"` pane beside a `data-theme="dark"` pane. **Density** (`density`) is 46px or 30px, set through `data-table-density`. **Data** (`stress`) switches from Normal to Worst-case fixtures: long and unbreakable names, non-Latin text, emoji, and extreme or negative numbers. **Reduce motion** (`motion`) stops animations and transitions on the canvas. **Capture** (`capture`) hides the bar and the layer rail, and Esc or the floating pill exits it.
- **Nested themes.** `brand.css` and `styles.css` scope their light roles to `:root, [data-theme="light"]` and their Warm Dark roles to `[data-theme="dark"]`. Derived aliases are redeclared on every `[data-theme]` subtree, so a nested subtree resolves its own palette. Row geometry stays on `:root`, so a nested theme cannot reset density.
- **Completeness is enforced.** `catalog-completeness.unit.test.ts` fails when a non-test `src/ui/**/*.tsx` file is missing from the catalog, when a listed file no longer exists, or when a file is listed twice. A new `ui/` component ships with a specimen in its layer file (`layer-*.tsx`). A file with nothing to draw (context, hooks, a lazy wrapper) goes in `NON_VISUAL_UI_FILES` with its reason. `ui-catalog.preview.test.tsx` mounts the whole page in Chromium. It fails on any console or page error, or any specimen that throws, in Side-by-side, Worst-case and 30px modes.

## Layout & navigation

- **Everything at a glance.** The full `SIDEBAR_SECTIONS` tree stays visible on desktop (`200px` Tray, `⌘\` collapse to `48px` icon rail) with domain dots, live counts, collapsible sections, Search (`⌘K`), Quick Create (`+`), and a quiet 1-line background status footer shown only when jobs are active/queued/stuck.
- **Rows.** The default entity row is `38px` (`--table-row-height`), switching to `28px` dense mode (`[data-table-density="dense"]`) via the toolbar toggle. Lists end in a computed summary footer and hidden-record footnote. Work (`/work`) uses a Split Inbox (left compact queue list with `J`/`K`, right decision pane with `A`/`S`, quiet top status strip).
- **Detail continuum.** **Peek** (`Space`) is a floating popover; **Nested Sheet** (`Enter`) is a right slide-over; **Dossier** (`⌘Enter` or deep link) uses underlined counted tabs (`Overview` first), a compact 1-row stat strip, auto-collapsed empty field groups, and a flat `260px` hairline right rail (one merged `Gaps` list, `"Technical details"` disclosure for asks/cost/hashes, top 6 connected records, compact provenance — zero nested boxes).
- **Charts.** Analytics use `@nivo/*` with the warm theme (`lib/nivo-theme.ts`), multi-hue palette series, readable legends/center totals, and a `Rows` toggle. Finance → Insights holds financial analytics only; inventory, product and recipe analytics live in their domain hubs.
- **Motion.** Motion animates only `transform` and `opacity` through interruptible CSS transitions and `@starting-style` (`--brand-motion-exit` 100ms, `-fast` 120ms, `-standard` 180ms, `-slow` 240ms, `ease-cozy`). Hover states are gated on `@media (hover: hover)`. Every 100+/day keyboard action is instant. No `transition-all`, no skeleton shimmer, no infinite `animate-ping`.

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

These Oxlint rules hold the system in place (`.oxlintrc.json`, `tools/oxlint/cubby/`):

| Invariant                                                         | Enforcer                                                                                                                                                                            |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Semantic tokens only, no `dark:` / palette classes / rgba shadows | `cubby/no-dark-variant`, `cubby/no-hardcoded-color-class`, `cubby/no-inline-rgba-shadow`                                                                                            |
| Entity shortcodes render as pills                                 | `cubby/no-raw-entity-shortcode`, `cubby/no-placeholder-entity-ref-name`                                                                                                             |
| Owned primitives instead of raw elements                          | `cubby/no-raw-kbd`, `cubby/no-raw-table`, `cubby/no-raw-details`, `cubby/no-native-select`, `cubby/no-raw-value-control`, `cubby/no-native-number-date-input`                       |
| Ordinary overlays go through `Overlay`                            | `cubby/no-ordinary-dialog-bypass`                                                                                                                                                   |
| One record-list engine                                            | `cubby/no-hand-rolled-record-list`, `cubby/no-direct-column-layout`                                                                                                                 |
| Layer boundaries                                                  | `cubby/domain-layers`, `cubby/no-domain-barrel`, `cubby/no-deep-relative-imports`                                                                                                   |
| Formatting through shared helpers                                 | `cubby/no-ad-hoc-number-format`, `cubby/no-ad-hoc-calendar-day`, `cubby/no-hand-rolled-plural`, `cubby/no-undefined-money-class`                                                    |
| Data safety (never relaxed for UI work)                           | `cubby/no-unchecked-reconcile-now`, `cubby/require-live-record-key-filter`, `cubby/require-soft-delete-filter`, `cubby/purchase-agent-boundary`, `cubby/no-suggestion-table-insert` |
| Every type assertion states its invariant                         | `anti-slop/require-safety-comment-for-type-assertion` (`// SAFETY: …`)                                                                                                              |
