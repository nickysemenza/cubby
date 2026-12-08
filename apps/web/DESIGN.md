---
name: Cubby Sunroom Hybrid
description: Botanica-default Sunroom Hybrid for the household record tool — warm Light and Warm Dark from one token source, a concentric Canvas → Tray → Sheet → Well ladder, colour that only ever means place, state, attention or urgency, and an iridescent hairline reserved for unconfirmed machinery proposals.
---

# Design System: Cubby — Sunroom Hybrid (Botanica)

## Overview

Cubby is a household record tool that you scan more than you read. Sunroom Hybrid keeps every record one glance away while softening the surface: warm paper neutrals, concentric radii, system type and SF Mono figures. Web and Apple OS 27 share one palette 1:1. Light and Warm Dark are both first-class, and neither is a cool-vs-warm split.

- **One token source.** `packages/design-tokens/tokens.json` generates `packages/design-tokens/brand.css` (web) and the Apple `Colors.xcassets` / `CubbyTokens.swift`. `apps/web/src/styles.css` maps those `--brand-*` values onto semantic Tailwind roles. Change the tokens or `styles.css`, never the generated output.
- **Appearance.** `data-theme` on `<html>` holds the resolved scheme (`system` / `light` / `dark`, see `lib/hooks/use-appearance`). It is set before first paint. Components never branch on theme: they bind semantic tokens, and `styles.css` redefines those tokens under `[data-theme="dark"]`. Tailwind `dark:` variants are banned (`cubby/no-dark-variant`).
- **Type.** The system stack is SF Pro / `system-ui` for text and SF Mono / `ui-monospace` with `tabular-nums` for shortcodes, money, counts and figures. It loads in 0ms. Body text is 14px, dense controls 13px, headings 21–26px at weight 650 with `-0.025em` tracking, and hero KPI figures 28–36px SF Mono at regular weight (400). Hierarchy comes from size, never from bolder figures. Nothing renders under 11px.

## Colors

### Concentric surface ladder

Each surface nests inside the one before it, and each inner radius is smaller than the one around it.

| Surface    | Light     | Warm Dark | Radius               | Tailwind                                 | Use                                                                  |
| ---------- | --------- | --------- | -------------------- | ---------------------------------------- | -------------------------------------------------------------------- |
| **Canvas** | `#F6F4EE` | `#131210` | —                    | `bg-canvas` / `bg-background`            | The page behind everything                                           |
| **Tray**   | `#ECE8DF` | `#1B1A17` | 18px `rounded-tray`  | `bg-tray`, `<Tray>`                      | Grouping band: sidebar, section trays, sheet edges                   |
| **Sheet**  | `#FFFFFF` | `#23211E` | 13px `rounded-sheet` | `bg-sheet` / `bg-card`, `<SunroomSheet>` | Working surface: record pages, dialogs, popovers, tables, calendar   |
| **Well**   | `#F3F0E8` | `#171613` | 9px `rounded-well`   | `bg-well` / `bg-muted`, `<Well>`         | Inset inside a Sheet: entity pills, inputs at rest, tab tracks, code |

Hairlines are warm: `border-border` (`#E1DDD3` / `#2F2D28`), and `border-hairline-strong` (`#CFCAC0` / `#423F38`) for hover and emphasis. Controls use `rounded-control` (9px) and chips use `rounded-chip` (7px). Shared surface primitives live in `ui/surfaces/sunroom.tsx`: `Tray`, `TrayHeader`, `TrayTitle`, `SunroomSheet`, `Well`, `DomainDot` and `MonogramTile`.

### Colour grammar (non-negotiable)

Colour always means something. Each role has exactly one job:

- **Domain = Place.** A record's home area tints its dot, monogram tile, calendar edge and sidebar section: Plan (plum `domain-plan`), Cook (amber `domain-cook`), Pantry/Inventory (teal `domain-pantry`), Garden (olive `domain-garden`), House (terracotta `domain-house`), Purchases (rose `domain-purchases`), Finance (cobalt `domain-finance`). Each also has a `*-surface` tint for monogram fills. A domain hue never encodes condition.
- **Condition = State.** Positive (pine/mint `positive`), Warning (amber `warning` / `warning-ink`), Destructive (crimson `destructive`), Running (ocean `running` / `info`). Each pairs with its `*-surface` fill. A state is always a glyph plus a label (`StateBadge`, `STAGE_PRESENTATION`), never colour alone.
- **Attention = Citron.** `bg-signal text-signal-ink` (`#DDF065` light, `#C8E65B` dark, always with dark ink) is used only for Needs You badges, the Needs You stage pill, and live counts. It never means success, warning or focus. Use `<Badge variant="signal">` or `<Alert variant="signal">`.
- **Urgency = Terracotta.** `text-urgency` / `bg-urgency-surface` (`#C8553D` / `#EC7D5E`) marks low-stock countdowns, overdue tasks and the telemetry "now" line. Use `<Badge variant="urgency">`.
- **Primary action = Botanica.** The one filled CTA per view is `bg-primary text-primary-foreground hover:bg-primary-hover`: forest `#1B4332` in light and electric citron `#C8E65B` with dark ink in Warm Dark. Links are `text-link` blue with `bg-link-surface` for selected link chips.
- **Iridescent hairline = unconfirmed AI proposal only.** The `conic-gradient` border (`--brand-iridescent-border`, `IridescentProposalFrame` in `ui/machinery/`) marks a machinery proposal the household has not yet confirmed or dismissed. It disappears on decision. It is never decoration, a focus ring, or an ordinary card border.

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

- **Everything at a glance.** The full `SIDEBAR_SECTIONS` tree (`Today · Work`, `Plan`, `Cook`, `Inventory`, `Garden`, `House`, `Purchases`, `Finance`, `Records`) stays visible at once on desktop (~232px Tray). It has domain dots, live counts, collapsible sections, `⌘\` collapse to a 48px icon rail, Search (`⌘K`), Quick Create (`+`), and the pinned **Dispatch** live-work card at the bottom.
- **Universal `/command` composer.** `⌘K` opens one palette for global search, `entity:` scopes (`inventory:m18`), shortcodes, quick-add verbs (`add`, `buy`, `log`, `task`, `where's`) and slash commands: `/meal` drafts a Meal, `/recount` narrows to Inventory to recount, `/receipt` opens the photo inbox, and `/task` drafts a Task. Typing `/` lists them. Every draft opens the existing editor; nothing is saved until the member confirms.
- **Rows.** The default entity row is **Compact Two-Line + Data-Ink** at 46px. It holds a monogram tile, the title over a mono shortcode and subline, an entity-specific HTML/CSS data-ink slot (stock burn, inline Gantt, event barcode, spark bars), a data-quality/proposal badge and the unit figure. A one-click toolbar toggle switches to the **30px Dense** mode (`[data-table-density="dense"]`) for bulk editing. Row selection raises a floating bulk bar. Lists end in a computed summary footer and an honest hidden-record footnote (archived/merged counts with a Show toggle). Action-queue rows (Today, Tasks, Needs You, Purchases) group by decision with inline primary actions (`Approve`, `Mark done`, `Confirm`, `Review`, `Snooze`).
- **Detail continuum.** **Peek** (`Space` or single click) is a 380px floating popover with quick facts, inline recount `− / +` and provenance. **Nested Sheet** (`Enter` or double-click) is a 44% right slide-over with editable overview, proposals and linked records. **Dossier** (`⌘Enter` or deep link) is the full route with a lifecycle stepper, counted tabs, and a 300px right validation rail (data-quality meter, `✦ What needs to happen` gap cards, connected `<EntityRefLink />` pills).
- **Charts.** Analytics use `@nivo/*` with the warm Sunroom theme (`lib/nivo-theme.ts`), native SVG pattern `defs`/`fill` hatching for projected or unreconciled series, and a `⇄ Rows` toggle on every chart card that flips to an exact table with totals and HTML bars. Inline table micro-visuals are plain HTML/CSS bars, not hand-drawn SVG.
- **Motion.** Motion animates only transform and opacity, through CSS transitions, `@starting-style` and View Transitions (`--brand-motion-exit` 100ms, `-fast` 120ms, `-standard` 180ms, `-slow` 240ms, `ease-cozy`). Spring motion is limited to gesture surfaces: the photo review deck, Peek → Sheet morphs, and draggable drawers. Every 100+/day keyboard action (`J`/`K`, `⌘K`, tab switches, sidebar navigation) is instant. Motion respects reduced motion. There is no `transition-all`, no staggered row entrances and no skeleton shimmer.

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
