---
name: Cubby Orchard
description: Orchard colors and Ink density for shared web surfaces, controls, and record views.
---

# Cubby design system

## Overview

Cubby uses Orchard colors and Ink density. Shared colors come from the same light and dark palette on web, Apple, and Chrome. Desktop layouts use compact spacing. Touch layouts keep larger targets. Canonical visualization, financial-table, typography, contrast, interaction, motion, and writing references live in [Gold standards](../../docs/guide/gold-standards.md).

- **One token source.** `packages/design-tokens/tokens.json` generates `packages/design-tokens/brand.css` (web/Chrome), `packages/design-tokens/inline-css.json` (inlined with `packages/design-tokens/orchard.css` into MCP Apps), and Apple `Assets.xcassets` / `CubbyMetrics.swift`. Shared surface/pill/domain/image-well primitives live in `packages/design-tokens/orchard.css` and are consumed by web (`apps/web/src/styles.css`), Chrome (`apps/chrome`), and MCP Apps (`apps/web/src/server/mcp/entity-preview.html`). Change `tokens.json`, `orchard.css`, or `styles.css`, never generated files.
- **Appearance.** `data-theme` on `<html>` holds the resolved scheme (`system` / `light` / `dark`, see `lib/hooks/use-appearance`). Components bind semantic tokens; Tailwind `dark:` variants are banned everywhere, including `ui/primitives/**` (`cubby/no-dark-variant`).
- **Type.** SF Pro / `system-ui` for text, SF Mono / `ui-monospace` with `tabular-nums` for shortcodes, money, counts and figures, and system editorial serif (`--font-editorial`: Iowan Old Style / Georgia, 0ms load, mirroring Apple New York `.design(.serif)`) for display titles and story prose, such as a recipe or a project report. Record pages otherwise stay SF Pro and SF Mono. Body and fact values are 14px (`text-base`, 20px leading), dense controls 13px (`text-sm`, 20px leading), section headings 14px (`text-base`, 20px leading, weight 600), page titles at weight 600 (`heading-page`): 16px (`text-lg`, 24px leading) in the 40px desktop frame row and 20px (`text-xl`, 28px leading) on phones and in hosted views, and hero KPI figures 32px (`text-hero`, 36px leading) SF Mono at regular weight (400). Hierarchy comes from size, never bolder figures. Nothing renders under 11px (`text-2xs`, 16px leading), and arbitrary `text-[…]` sizes are banned (`cubby/no-arbitrary-text-size`).
- **Spacing.** Strict 4/8pt spacing scale (`4/8/12/16/24/32/48px` — `space-1` through `space-12` in `tokens.json`, allowing only `0` and `2px` hairline micro-gaps inside compact chips/cells). Arbitrary pixel spacing is banned repo-wide (`cubby/no-arbitrary-spacing`), and core primitives, surfaces, shell, navigation, Today, and record-page chrome enforce the scale (`cubby/strict-spacing-scale`).

## Colors

### Paper-and-hairline surfaces

Avoid wrapping rounded cards inside rounded outer Trays. Group sections directly on the flat Canvas with hairlines and whitespace; reserve shadows strictly for floating overlays.

| Surface    | Light     | Dark      | Radius               | Tailwind                        | Use                                                                   |
| ---------- | --------- | --------- | -------------------- | ------------------------------- | --------------------------------------------------------------------- |
| **Canvas** | `#F4F3EF` | `#101110` | —                    | `bg-canvas` / `bg-background`   | Sunlit warm-white ground behind everything (`≥1.10:1` vs Sheet)       |
| **Tray**   | `#EAE8E2` | `#161715` | 12px `rounded-tray`  | `bg-tray`                       | App sidebar & floating edge sheets only (darker than Sheet in dark)   |
| **Sheet**  | `#FFFFFF` | `#1C1D1B` | 12px `rounded-sheet` | `bg-sheet` / `bg-card`, `Panel` | Working surface: record pages, dialogs, popovers, tables, cards       |
| **Well**   | `#EFEEEA` | `#252624` | 8px `rounded-well`   | `bg-well` / `bg-fill-2`         | Inset inside a Sheet: entity pills, disabled inputs, tab tracks, code |

Hairlines use warm neutrals (`border-border` / `border-hairline-strong` / `shadow-sheet` inset 1px edge) and interactive fills step through `--fill-1` (4%), `--fill-2` (6.5%), and `--fill-3` (11%) alpha ink. Controls use `rounded-control` (8px, inner 6px), chips use `rounded-chip` (4px), segmented controls use `rounded-full` pills, and sheets/cards/trays/overlays use `rounded-sheet` / `rounded-tray` (12px).

### Colour grammar

Each role has one job and domain hues stay ≥15° OKLCH apart from state hues:

- **Domain = Place.** Plan (vivid violet `domain-plan`), Cook (tangerine `domain-cook`), Pantry/Inventory (cerulean `domain-pantry`), Garden (bright emerald `domain-garden`), House (warm saffron `domain-house`), Purchases (flamingo rose `domain-purchases`), Finance (cobalt blue `domain-finance`). Never encodes condition.
- **Condition = State.** Positive (emerald `positive`), Warning (gold `warning` / `warning-ink`), Destructive (crimson `destructive`), Running (azure `running` / `info`). Always a glyph plus a label (`StateBadge`), never colour alone.
- **Attention = Persimmon.** `bg-signal text-signal-ink` (`#CE4907` with white text in light mode, `#FF7D38` with dark ink in dark mode) marks Needs You badges and live counts only.
- **Data-ink series.** `series-1` through `series-6` (Cobalt, Persimmon, Orchid, Forest, Crimson, Marigold) supply Rich Orchard graphical fills (`≥3:1` non-text contrast on Sheet) for charts, waffles, solid domain tiles, and avatar orbs while text labels stay in crisp ink (`≥4.5:1`).
- **Urgency = Persimmon.** `text-urgency` / `bg-urgency-surface` (`#C73E08` / `#FF7640`) marks low-stock countdowns, overdue tasks/cells (`inset 2px` shadow, never shifting cell text), and the telemetry "now" line.
- **Primary action.** Use one filled primary action per view (`bg-primary text-primary-foreground hover:bg-primary-hover`). Cubby uses crisp white on vivid emerald `#0D7D45` in light mode and `#0A140E` on `#34D38B` in dark mode. Links use `text-link`. The current navigation row uses the primary fill, and inactive icons keep their domain colors.
- **Unconfirmed proposals.** Quiet `1px` tinted border and fill (`border-proposal-border bg-proposal-surface`) with a plain `"Suggested"` label — no rainbow conic borders, no decorative `✦` sparkles.
- **Whole-dollar money.** Money drops a whole `.00` everywhere it reads as prose or a headline (`$2,270`, `€563`), and keeps fixed cents wherever amounts stack as a digit-aligned column: web table cells (`CurrencyValue` on the table surface, or `formatCurrency(v, 2, { fixedCents: true })`), list rails, and native trailing columns (`ValueFormat.columnCurrency` / `.usdColumn`).
- **Negative money.** Context-aware: expense credits/refunds use `positive` green in both tables and spend charts; net cash-flow deficits use `destructive` crimson. An expense summary prints credits with a minus, so charges, committed and credits add up to the net (`expenseSummaryMetrics`). Analyze shows, sorts and compares credits the same way; its CSV keeps the server's magnitude.
- **Missing amounts.** A spend total over unpriced expenses says how many it leaves out (`unpricedExpensesText`). When none has an amount, every figure reads Unpriced, never $0.
- **Suggested spend.** A category total names the part whose category is only a suggestion ("includes $66 suggested"). A share without a category reads Uncategorized; Unclassified is only for a line whose receipt role is unknown.

## Component architecture: six owned layers

`apps/web/src/ui/` is six layers. Base UI (`@base-ui/react`) supplies behaviour (focus traps, popovers, dialogs, menus, ARIA). Visual skins are owned here; nothing is pulled from shadcn/ReUI registries.

| Layer         | Folder           | Owns                                                                                                                                                                                                                                                     |
| ------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Primitives | `ui/primitives/` | `Button`, `Badge` / `Pill`, `Alert`, `Input`, `Textarea`, `Tabs` (counted), `Dialog`, `AlertDialog`, `Popover`, `Sheet`, `Tooltip`, `DropdownMenu`, `Select`, `Kbd`, `Skeleton`, `Spinner`, toasts, `Avatar`                                             |
| 2. Surfaces   | `ui/surfaces/`   | `Panel` (`default` / `muted` / `warning` / `record`), `Section`, `SectionFrame`, `Overlay`, `FloatingInspectorLayout` / `SidePanel`, `PeekPopover`, `NestedSheet`, page header and route tabs, layouts, popover elevation                                |
| 3. Data-Ink   | `ui/data-ink/`   | Entity table (34px ↔ 28px desktop, 38px touch), `ChartCard` & `EChart`, spark bars, meter bars, `AllocationBar`, `CurrencyValue`, `DateDisplay`, matrices, trees                                                                                         |
| 4. Machinery  | `ui/machinery/`  | `IridescentProposalFrame`, `FieldValueMark` & `ProvenanceGlyph`, `DecisionLevels`, `SourceStack`, value changes                                                                                                                                          |
| 5. Domain     | `ui/domain/`     | `RecordPill`, `StateBadge`, `RecordList`, `PhoneRows`, `KeyNumbers`, `ChipCluster`, `FilterChips`, `OptionGlyph`, `KindTag` & `KindExplanation`, `MediaCover`, `IconTile` / `DomainDot` / `MonogramTile` (app font, flat domain color), facts and ledger |
| 6. Forms      | `ui/forms/`      | Fields, `Picker` / entity combobox, date spans, file drop, quantity and number inputs, chips input, sortable lists                                                                                                                                       |

Shared hooks live in `apps/web/src/lib/hooks/`. The month/fortnight/week event grid lives with its only consumer in `apps/web/src/domains/calendar/ui/event-calendar/` (it carries a CSS-grid ARIA `grid` with a continuous bar overlay per week row). Files under `ui/` never value-import from `~/domains/<name>/ui/`, `~/entity/` or `~/integrations/` (`cubby/domain-layers`).

### Kitchen Sink

Open **System → UI** (`/system/ui`) to browse the web component catalog across the six `src/ui/` layers plus **Entity chrome** (`src/entity/`) and **Domain widgets** (`src/domains/*/ui/`). **Examples** uses synthetic records and local state. Reset restores the samples. Examples inherit the same colors and spacing as the app. Use the layer links or search by component name or file. The URL preserves theme, table density, stress data, reduced motion and capture settings, and the **Tokens** drawer lets you tweak `--brand-*` colors, radii, spacing and motion live in memory (with **Copy CSS** / **Copy diff**).

When adding a component under `src/ui/`, register its file in `src/domains/system/ui/ui-catalog/catalog.ts` and render it in the corresponding `layer-*.tsx`. For a file with nothing to render, add its path and reason to `NON_VISUAL_UI_FILES`. Also pair the file with its Apple counterpart in `packages/schemas/golden-vectors/component-map.json`, or say there why it is web only. **Completeness** links files to their examples. The completeness unit test rejects missing, stale and duplicate entries. The Chromium preview test renders the whole catalog and exercises both themes, worst-case data and dense rows.

### Primitive contract

- **Button.** It uses `rounded-control` and a thin border. Variants are `default` (Emerald CTA), `outline` (Sheet on hairline, `--fill-1` on hover), `secondary` (`--fill-2`, `--fill-3` on hover), `ghost`, `destructive` (destructive surface + ink) and `link`. On phones, interactive controls keep their drawn size and extend a centred 44px `::after` hit target (`mobileSize="touch"`), so dense rows do not wrap. Only `default`/`lg` sizes get the 0.98 press scale.
- **Badge / Pill.** They use chip geometry (`rounded-chip`, `--pill-height`), sizes `xs` (16px), `sm` (18px), and `default` (22px). Tones sit on their `*-surface` token with matching ink: `default`, `outline`, `secondary`, `info`, `warning`, `destructive`, `positive`, `plum`, `slate`, plus `signal` (Needs You) and `urgency` (overdue/low stock). `ActionChip` and `ActionGlyph` live in `badge.tsx`.
- **Tabs.** `TabsTrigger` takes `count` for counted tabs (`Overview · Recipes 12 · Purchases 4`). The figure is SF Mono tabular, and `0` dims instead of hiding so the row never reflows. Record pages have their own strip; see [Record pages](#record-pages). The active tab is a Sheet lifted out of the Well track, or an underline in `variant="line"`. Tab switches are instant.
- **Overlays.** `Dialog`, `Popover` and `Sheet` render on `bg-sheet` with `rounded-sheet` (Sheet edge sheets use `rounded-tray`), a hairline border, and `shadow-[var(--shadow-overlay)]` via `popoverElevationClassName`. Backdrops are a 20% ink wash with a 2px blur. Shadows belong only to floating layers.
- **Inputs.** They rest on `bg-sheet` with `rounded-control` and a hairline that strengthens on hover. When disabled they sink into the Well.

## Layout & navigation

- **Desktop sections and phone tabs.** Today, Work, Plan, Records and Explore organize both layouts. The desktop sidebar keeps frequent destinations visible across sections and shows more links under the active section. Records opens the full list chooser. Search (`⌘K`) and Quick Create (`+`) sit above. Collapsing the sidebar (`⌘\`) keeps the five roots and the active section’s main links as icons. Keep local views and filters reachable when the sidebar is hidden.
- **One navigation catalogue.** `packages/schemas/src/sidebar-manifest.ts` declares each page's route, owner, aliases and client availability. The sidebar, phone tabs, page menus, Records chooser, `⌘K` and generated Swift all use it.
- **Roots.** Work, Plan (`/calendar`), Explore and Meals keep their tab row when the sidebar is collapsed, narrow or hidden. Keep tabs for views the sidebar does not cover, including Projects, Garden and Shipments. Records (`/records`) lists every record type by topic; its filter finds pages under any root. System tools and Settings open from the account menu.
- **Phones.** The tab bar holds the five roots. The top bar holds Back (not on a root), Search, Create and the account menu on every page. Targets are at least 44px.
- **Public pages.** Docs, legal and sign-in pages use one header and never show Create, the account menu or workspace links.
- **Rows.** Desktop tables default to 28px Compact rows with a 34px Comfortable option. Respect the saved choice. Narrow screens, touch devices and hosted workspaces use 38px rows and 30px headers. Desktop controls are 28px tall (`sm`/`xs` 24px). Lists end in a computed summary footer and hidden-record footnote. Work (`/work`) uses a Split Inbox (left compact queue list with `J`/`K`, right decision pane with `A`/`S`, quiet top status strip).
- **Columns.** A table never drops a visible column to fit. Cells draw in full while every column fits; when they do not, the whole table goes tight: dates shorten to an age or a month and year, members to their avatar, quality to its number, and side padding to 4px. The whole value stays in the tooltip and accessible name. What still does not fit scrolls under the pinned name. Room left over goes to the name, then to values cut by their cap. An embedded table without a toolbar shows a strip only after a header filters or hides something, with chips to undo each change.
- **Held rows.** A list that draws only its first rows says so under them, at the start edge: how many of how many, beside the action that opens the rest. It never states a total nobody knows, and never holds back a handful (`overviewRows` in `plan-detail-page.ts`). Totals beside it say they cover every row.
- **Floating inspector.** A selection's detail opens in one app-wide inspector, `FloatingInspectorLayout` (`ui/surfaces/floating-inspector.tsx`), on every host: the calendar, entity tables and `RTable` hosts, shelves and contact sheets, and the decisions catalog. Content keeps its full width. At `768px` and wider, the inspector is a non-modal `aside` card on `bg-sheet` with `rounded-sheet` and `--shadow-overlay`. The card is fixed 16px from the end and bottom edges, its top aligned with the content, and its width set by `--side-panel-width` and its resize handle. It stays open and retargets as the selection changes. When the card would cover the selection, it jumps to the start edge (240ms, transform only). `M` minimises it to a pill and back. Hosts pad their scrollport, toolbars and footer by `--floating-inspector-inset`, so the last column, the column menu and the pager clear the card. Toasts move aside too. Below `768px` the same stack opens in a non-modal bottom `Sheet` with short, medium and full detents (`SheetDetentContent`), and the page stays usable up to medium. Record links inside the inspector push a level behind a `PanelCrumbs` path instead of navigating. `⌘`/`Ctrl`-click and middle-click still open the page, and `↗` opens the full record. One key handler serves every level: `Esc` pops one level, then closes and returns focus to the opener; `J`/`K` step the selection. The card opens over 180ms (`ease-cozy`, opacity and scale from 0.98) and closes over 100ms. A drill slides 16px and fades. `J`/`K` and retargeting are instant. Reduced motion keeps only the fades. The inspector is hidden in print.
- **Field and quality inspector.** "How this is determined" opens the same floating inspector, from a list cell or a record page; inside a panel it pushes a level, and inside a dialog or popover it stays a popover. It first opens beside the value it explains. Pin docks that card at the end edge without remounting it, so its path and unsaved form stay. On a list, choosing another row keeps the field; an unsaved form holds its record. Hover and keyboard focus show the row's own values and never fetch an explanation. Quality leads with the score, then one ledger of check, current value, source and points with gaps first; zero-weight diagnostics sit outside the score. A linked record's preview leads with its relationship to the page, then its own facts.
- **Calendar.** The toolbar keeps the period title, exact spend and date controls together. A compact picker replaces the period buttons when space runs short. Each visible category has a count for the active period. Option-click, Alt+Enter or hold a category or member to show only that choice. Restore categories and members independently. The URL keeps the day, record, shade, Year layout, Schedule zoom and Schedule layout.
- **Day selection.** Arrow keys move the focused day. Space opens a read-only peek. Enter opens the floating inspector. Open a record within a day and Escape steps back to that day before closing. Drag empty days or use Shift with the arrow keys to select a range. Drag a movable record to reschedule it. Undo restores its original date.
- **Desktop grid.** Week and 2 weeks show full detail. Week has a collapsible preview of next week. Month and 4 weeks reserve the date, overflow count and one daily title before adding lines. Timed appointments come first, then due work and meals. A weekly disclosure lists hidden spans once. The gutter shows weekly totals. The weekday row stays pinned when the minimum height exceeds the viewport. Below 768px the agenda groups records by day.
- **Long periods.** Three months, six months and Year use daily summaries. Day and range inspectors load details for the selection with the same filters and roll-forward rules. A selected range totals recorded and planned spend, meals logged up to today, and the days that show a completed task, because a multi-day task sits on each day it covers. Year defaults to all-day calendar events. Calendars shows the effective scope and lets readers include timed events or restore the view default.
- **Schedule.** The one-month view uses daily ticks. Three months uses weekly ticks and twelve months uses monthly ticks. Previous and Next move by the visible interval. Switching between packed lanes and rows keeps the same dates. Restoring tasks and plantings leaves the grid's category choices intact.
- **Desktop frame.** Align the sidebar brand, page title and record identity on a shared 40px row (`PageBand`). Truncate long record titles; let touch controls wrap. Fold empty fields and hide zero gaps instead of giving absence a row. Build details open from the account row. Keep the bottom edge for contextual keyboard hints.
- **Detail continuum.** **Peek** (`Space`) opens a floating popover. **Nested Sheet** (`Enter`) slides in from the right. **Record page** (`⌘Enter` or a deep link) shows everything; the inspector draws the same sections in one column.
- **Charts.** Use the lazy Apache ECharts client in `ui/data-ink/echarts.tsx`. Full charts use Canvas. Sparklines, sparkbars, bullet bars and range pills use ECharts SVG. Use `ActivityCalendarCard` for server-rendered daily grids and `LivelineCard` for active Run streams. Keep the `ChartCard` Rows view available. Draw a legend mark with `ChartSwatch`, matched to the series: fill, line, dashed line or pattern. Draw parts of one whole with `AllocationBar`, and name every part and amount in text beside it.
- **Reading a series.** Share a `SeriesCursorProvider` across comparable charts and table rows. Match dates by key so a missing observation stays empty. Put the active figure and delta in the header, restore the window total on leave and preserve a locked reading until released. Item charts keep their tooltips. Use a side breakdown when the chart has room to keep its labels legible. Move the breakdown below on narrow screens. Show the selected records in a table. Highlight a selection across compatible panels and wait for Filter report before changing totals. Explore brushes the URL date window.
- **Uncertainty.** Use Orchard tokens from `lib/chart-theme.ts`. Hatch projected and committed values, dot estimates, shade ranges and personal norms, and mark an unfinished bucket with a dashed line tail or faded bar and a partial label. Hatch the unimported horizon behind the series. On a quality score bar, a missing point is hollow; an essential gap is solid urgency.
- **Inline history.** Use a shared time cursor for comparable rows. Hover previews an actual observation. Leaving restores the latest reading. Click or tap to lock, then open the dated source. Support arrows, Home, End and Escape. Match dates across sparse series, leaving missing dates blank. Draw real zeros at the baseline. Label pack price, unit basis and valuation separately.
- **Impact.** Put changes first, then collapsible preserved overrides. Keep the editor tied to its source. Preview again after any draft change. Save and undo both require a current server fingerprint.
- **Errors and loading.** Inline loading uses `LoadingLine` (default `"Loading…"` from `SHARED_COPY.loading.label`). Failed reads beside loaded content use `InlineLoadFailure` (or `QueryError` wrapping it): amber warning triangle, amber message, small mono technical IDs with Details / Copy / Sentry actions, and a plain green Retry with a refresh icon and `"Retrying…"` state, with no box. Whole-page or panel load failures use `LoadFailureView` (`title` names what failed to load: `"Couldn't load <title>."`). Failed member actions and form submissions use `ActionFailureNotice` (red alert, `role="alert"`, optional refusal list and technical diagnostics). Record previews keep known identity above loading, deleted (`"{label} (deleted)"`), and failed-read states.
- **Motion.** Motion animates only `transform` and `opacity` through interruptible CSS transitions and `@starting-style` (`--brand-motion-exit` 100ms, `-fast` 120ms, `-standard` 180ms, `-slow` 240ms, `ease-cozy`). Hover states are gated on `@media (hover: hover)`. Every 100+/day keyboard action is instant. No `transition-all`, no skeleton shimmer, no infinite `animate-ping`.

## Record pages

One page draws every record type (`entity/entity-detail/page/`). An entity lists its sections in `presentation.sections` and the page does the rest. [Declaring a record page](../../packages/schemas/src/entity-definitions/definition/SECTIONS.md) is the reference for options and errors.

- **Title row.** Cover, name, state and the record's commands sit above both columns. When the title scrolls away, one line keeps the name and the current section in view.
- **Two columns.** Content fills the main column. The facts rail (296px) sits at its right from `47.5rem` of pane. Narrower, and in the inspector, everything stacks: title, notices, figures, facts, then content.
- **Facts rail.** Needs you, up to three key figures, named groups of facts, connected records, photos, gaps, then **How Cubby knows this**. Labels share one edge. Click a value to edit it where it stands. Empty fields fold into a count.
- **Key figures.** One to three numbers that answer the page. Each may jump to the section behind it and says what it counts when that is wider than the table ("including subcategories"). An unknown count reads "—", never 0.
- **Sections and weights.** `answer`, `content` and `evidence` sections fill the main column in that order; `reference` sections go in the rail. `SectionFrame` draws the heading, count, commands, loading line and a failed read with Retry. Sections share one sheet and are ruled by hairlines, so never put a card inside one.
- **Rows.** The overview shows the first six rows. **View all** opens the rest in a tab.
- **Folds.** Evidence, traces, setup and logs start folded. The closed heading keeps a one-line summary of what is recorded, and never lists an unset value. A closed section reads nothing until it opens.
- **Tabs.** Overview and up to four more, with counts; Activity is the last. Later tabs, empty sections that can be added to, and **All sections** (for browser search) are in **More**. Drafts survive a change of tab. The URL fragment names the open section.
- **Notices.** What needs the member now goes in `PageNotice`: above the main column, or under the title on a phone. Say each thing once.
- **Add.** A section's Add sits in its heading. When the section is empty and hidden, the same Add is in **More**. Only members who may create that record see it.
- **Record pills.** A linked record is an `<EntityRefLink />` pill with its picture or icon. A bare shortcode appears only in How Cubby knows this.
- **Phones.** The first four facts show and **All details** opens the rest. Tables become two-line `PhoneRows`: name and amount, then one quiet line. **Show as table** brings back sorting and every column.
- **Nothing recorded.** Hide an empty section. When the overview has none left, one plain line says so.

## Icons

Every icon is named for what it means in `packages/schemas/src/values/icons.ts`, which pairs an Iconify-compiled web glyph (Phosphor or brand sets) with an SF Symbol (Apple). To add one, add an entry named for the meaning (`archive`, not `box`), mark a reused glyph with `sameGlyphAs`, and run `pnpm generate`. Web imports `~/ui/icons/<name>.gen` (`EditIcon`); schema data (option glyphs, entity and sidebar icons) stores the name. Only `apps/web/generator/icons.ts` reads the Iconify JSON sets. An entity's entry also holds its `emoji`, the text fallback for places that can't draw an icon (CLI output, notifications, share text). Generation copies that emoji into the compiled presentation, roster, summaries and Apple manifest, so entity declarations don't restate it. A record's own emoji field is separate editable data.

Option glyphs load lazily through `ui/domain/option-glyphs.gen.ts`, except two rosters drawn synchronously. `pnpm generate` turns the `productCategory.feature` and `location.type` option glyphs into `CATEGORY_ICONS` and `LOCATION_ICONS` (`~/entity/generated/{category,location}-icons.gen`), value → component. It fails on a missing, extra or duplicate value. To change a category or location icon, edit the option's `glyph` in its declaration, never a web map.

## Formatting

- Use `formatCalendarDay` for civil dates and `formatInstant` for instants in `lib/date-format.ts`. Named presets include `dateShort`, `monthDay`, weekday labels, `clock` and date-time stamps. Timestamp strings carry a UTC offset or `Z`. Use `relativeDay` from `lib/date-span.ts` for civil distances and `formatRelative` or `formatCompactRelative` for elapsed time. `DateDisplay` owns live record labels and exact tooltips.
- Use `formatCurrency` or `CurrencyValue` for money. Set `fixedCents` for aligned columns. Compact currency is for charts with full amounts in accessible labels. Use `formatCount` for grouped numbers and `formatPercent` for ratios in `lib/number-format.ts`.
- Use `tryFormatAmount` for labeled amounts and ranges, and `formatDisplayQuantity` for computed quantities in `lib/quantity-presentation-core.ts`.
- `cubby/no-inline-display-format` enforces shared formatting in handwritten app code outside root `lib/`. Protocol and query values, scheduling, and locale-configurable calendar labels opt out with `oxlint-disable-next-line cubby/no-inline-display-format -- <reason>` at the site.

## Do's and Don'ts

### Do

- **Do** pick the surface by nesting: Canvas → Tray → Sheet → Well. Pick the radius from that rung.
- **Do** render every entity shortcode as an `<EntityRefLink />` pill, and every shortcut as `<Kbd>`.
- **Do** draw state with `StateBadge`, money with `CurrencyValue` / `formatCurrency`, counts with `formatCount`, and ordinary overlays with `Overlay`.
- **Do** keep 44px phone touch targets, visible focus rings, and 4.5:1 text / 3:1 mark contrast in both appearances. One exception: a record page's fact rows are 34px on a phone, so the facts fit above the content.

### Don't

- **Don't** use `dark:` variants, hardcoded palette or hex colour classes, or inline `rgba` shadows. Bind semantic tokens instead.
- **Don't** spend persimmon signal on anything except attention, or the iridescent hairline on anything except an unconfirmed proposal.
- **Don't** add decorative cards, invented metrics, placeholder illustrations or per-screen chart SVGs. Tiny time series use shared data-ink primitives.
- **Don't** pull visual skins from shadcn/ReUI registries, or bring back the retired pre-Sunroom token aliases and 12px/22px cramped defaults.

## Enforcement

These Oxlint rules hold the system in place (`tools/vite/lint.ts`, `tools/oxlint/cubby/`):

| Invariant                                                             | Enforcer                                                                                                                           |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Semantic tokens only, no `dark:` / palette classes / rgba shadows     | `cubby/no-dark-variant`, `cubby/no-hardcoded-color-class`, `cubby/no-inline-rgba-shadow`                                           |
| Nothing renders under 11px (`text-2xs`) and no arbitrary font sizes   | `cubby/no-sub-floor-text-size`, `cubby/no-arbitrary-text-size`                                                                     |
| Strict 4/8pt spacing scale, no arbitrary pixel/rem spacing            | `cubby/no-arbitrary-spacing`, `cubby/strict-spacing-scale`                                                                         |
| Entity shortcodes render as pills                                     | `cubby/no-raw-entity-shortcode`, `cubby/no-placeholder-entity-ref-name`                                                            |
| Icons come from the registry (`packages/schemas/src/values/icons.ts`) | `eslint/no-restricted-imports` (`@phosphor-icons/*`, `@iconify*/*`)                                                                |
| Owned primitives instead of raw elements                              | `react/forbid-elements` (`kbd`, `table`, `details`, `select`), `eslint/no-restricted-imports`, `cubby/no-native-number-date-input` |
| Ordinary overlays go through `Overlay`                                | `eslint/no-restricted-imports` (dialog/sheet primitives)                                                                           |
| One record-list engine                                                | `eslint/no-restricted-properties` (`setColumnOrder`, `setColumnPinning`, `column.pin`)                                             |
| Layer boundaries                                                      | `cubby/domain-layers`                                                                                                              |
| Formatting through shared helpers                                     | `cubby/no-undefined-money-class`, `cubby/no-inline-display-format`                                                                 |
| Data safety (never relaxed for UI work)                               | `cubby/require-soft-delete-filter`, `tools/vite/lint.ts` purchase-agent boundary override                                          |

## Food and Health readings

- Add Food and Quick Log share the manual name and nutrient fields and the food write contract. Add Food targets a specific meal and keeps the edit revision. Quick Log chooses a meal or creates a diary slot and keeps the capture flows.
- Diary budget progress and nutrient charts use a solid lower bound for certainly eaten portions and a faded extension for rough, possible, or planned amounts. The budget bar uses urgency on the solid fill once certain intake exceeds a budget. Protein and fiber are minimum goals.
- The weekly nutrient chart shows each day as a vertical bar with separate eaten, possible, and planned segments. A missing reading stays distinct from a recorded zero. Each day opens its food log.
- Food editors load direct history impact before recipe details expand. Health sync reports the number of measurements with samples, and vital tiles show the server's personal-normal range.
