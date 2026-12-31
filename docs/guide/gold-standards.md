# Gold standards

Canonical craft, design, and engineering references that Cubby anchors decisions
and audits to. Cubby's local product and visual contracts live in
[README.md](../../README.md#ethos) (Ethos & Tenets),
[Web Design System](../../apps/web/DESIGN.md), and
[Apple Design System](../../apps/apple/DESIGN.md). Consult this guide when
building, reviewing, or auditing surfaces, schemas, copy, or modules across
disciplines so decisions follow proven standards rather than ad-hoc intuition.

## Reference index

| Discipline                                    | Canonical references                                                                                                                                                                                                                                                                            | Cubby surfaces & modules                                                                                                    |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Charts & data visualization**               | Edward Tufte (_The Visual Display of Quantitative Information_), Stephen Few (_Information Dashboard Design_, _Show Me the Numbers_), Financial Times _Visual Vocabulary_, Cleveland & McGill perceptual hierarchy, Tamara Munzner (_Visualization Analysis & Design_), Okabe-Ito & ColorBrewer | `ui/data-ink/`, `domains/plot/ui/`, `domains/*/insights`, telemetry & health charts                                         |
| **Financial, accounting & tabular reporting** | Stephen Few (_Show Me the Numbers_), FT / Economist / SEC 10-K table conventions, GAAP / IFRS reconciliation & double-entry principles                                                                                                                                                          | `ui/data-ink/matrix/`, `ui/data-ink/table/`, `domains/finance/ui/`, `domains/project/ui/`, `domains/inventory/ui/`          |
| **Typography & micro-typography**             | Matthew Butterick (_Practical Typography_), Robert Bringhurst (_The Elements of Typographic Style_)                                                                                                                                                                                             | `packages/design-tokens/`, `apps/web/src/styles.css`, `CubbyTokens.swift`, editorial summaries & dense tables               |
| **Color & perceptual contrast**               | WCAG 2.2 AA/AAA, APCA perceptual contrast, OKLCH uniform color space                                                                                                                                                                                                                            | `packages/design-tokens/tokens.json`, `lib/chart-theme.ts`, `CubbyTokens.swift`                                             |
| **Accessibility, navigation & speed**         | WAI-ARIA Authoring Practices Guide (APG), WCAG 2.2, Fitts's Law, Nielsen Norman usability heuristics, Linear / Superhuman keyboard-first latency budgets                                                                                                                                        | `ui/primitives/`, `ui/surfaces/floating-inspector.tsx`, `EntityTable`, `RelationalMatrix`, `Calendar`, `Work`               |
| **Motion & micro-interactions**               | Apple WWDC _Designing Fluid Interfaces_, Emil Kowalski / Rauno Freiberg interaction craft, `prefers-reduced-motion`                                                                                                                                                                             | CSS transitions (`--brand-motion-*`), inspector dodge, drawers, Apple SwiftUI springs & detents                             |
| **UX writing & error recovery**               | GOV.UK Design System content guide, Apple HIG writing, Stripe error-message conventions                                                                                                                                                                                                         | UI copy, empty states, `InlineLoadFailure` / `LoadFailureView` / `ActionFailureNotice`, confirmations, operator diagnostics |
| **Native Apple platforms**                    | Apple Human Interface Guidelines (iOS, iPadOS, macOS, Liquid Glass), Swift 6 strict concurrency & modern SwiftUI (`@Observable`)                                                                                                                                                                | `apps/apple/` (`CubbyDesignSystem`, `CubbyFeatures`, macOS/iOS shells)                                                      |
| **Software architecture & data systems**      | John Ousterhout (_A Philosophy of Software Design_ — deep modules), Martin Kleppmann (_Designing Data-Intensive Applications_)                                                                                                                                                                  | `packages/schemas/`, `apps/web/src/server/`, `apps/web/src/ui/`, pipelines & Runs                                           |
| **Domain & wire standards**                   | RFC 3339 / ISO 8601 / IANA tzdb, SI & US culinary units, USDA FoodData Central, RFC 5545 (iCalendar / CalDAV), RFC 5322 (Email), GS1 UPC/EAN, RFC 4180 (CSV/TSV)                                                                                                                                | `lib/date-format.ts`, `lib/quantity-presentation-core.ts`, CalDAV, Gmail intake, nutrition, exports                         |

---

## 1. Charts & data visualization

- **Match chart form to analytical relationship** (_FT Visual Vocabulary_): bars/columns for magnitude comparison, lines/slopes for change over time, ranked bars/lollipops/dot plots for ranking, heatmaps/cross-tab matrices for two-dimensional relationships, histograms/strip/box plots for distribution, and waterfalls/Sankeys for flow. Avoid pies, donuts, and 3D charts; reserve sunbursts strictly for true nested hierarchies with direct drill-down.
- **Encode primary quantities on the strongest perceptual channels** (_Cleveland & McGill_): position along a common scale first, then length, before area or color intensity.
- **Keep baselines honest and scales single-unit**: start bar, column, and area value axes at zero. Zoomed baselines belong strictly to line/scatter charts studying rate of change, with explicit axis bounds. Never overlay dual Y-axes with different units or stack incompatible units in one bar; split separate units into synchronized stacked grids (`gridIndex` + shared `SeriesCursorProvider`).
- **Maximize data-ink ratio** (_Tufte_): eliminate chartjunk (boxy borders, heavy gridlines, background gradients, redundant legends when direct labels fit). Keep ticks sparse and readable; let data marks carry the visual weight.
- **Represent missing data and uncertainty truthfully**: leave breaks in sparse time series rather than inventing zeros; visually distinguish projected, committed, estimated, and unfinished periods (hatching, dashed tails, partial labels).
- **Provide tabular parity and synchronized inspection**: pair charts with an accessible Rows/table readout (`ChartCard` Rows view), share cursors across comparable time series (`SeriesCursorProvider`), and dock clicked slices in an inspectable table rather than dead-end tooltips.
- **Maintain perceptual series separation** (_Okabe-Ito_ / _ColorBrewer_): limit simultaneous series hues, keep categorical series visually distinct from semantic state hues, and pair color with shape, label, or hatching.

## 2. Financial, accounting & tabular reporting

- **Declare units once at the boundary** (_Few_, _FT / 10-K tables_): state the currency or unit once in the readout toggle, column header, sticky `Total` column, or footer label (`Booked spend ($)`, `Project total ($)`). Omit repeated `$` symbols on every interior cell of dense matrices and cross-tabs so leading digits scan cleanly and columns stay compact.
- **Align by data type**: right-align numeric values with `tabular-nums`, left-align text labels, and match every column header's alignment to its cell values.
- **Match numeric precision to the scan task and route through shared formatters**: use `lib/number-format.ts` (`formatCurrency`, `formatCount`, `formatPercent`, `formatCompactMatrixCurrency`) instead of raw `.toFixed()` calls; use fixed decimals (`$1,234.56`) in vertical ledger columns so decimal points align, and compact figures (`45k`, `2.1k`, `550`) in dense matrix cells while preserving exact figures in sticky totals, tooltips, and TSV exports.
- **Use true typographic minus and consistent sign semantics**: render negatives with U+2212 (`−`), never an ASCII hyphen-minus, and preserve domain sign color meaning (expense credits/refunds vs net cash-flow deficits).
- **Structure with hairlines and whitespace**: separate rows with quiet horizontal hairlines and clear visual grouping rather than zebra striping or heavy vertical box grids; anchor summary and footer rows with deliberate top ink rules.
- **Preserve accounting and provenance invariants**: `Expense` is the single spend truth (`SUM(Expense.cost)`); settlement transactions and stated receipt totals reconcile against it without double-counting, and every total or exception links to its underlying records and undo trail.

## 3. Typography & micro-typography

- **Lead with scale and tone, not heavy weight** (_Butterick_, _Bringhurst_): build visual hierarchy through type size, spacing, and ink contrast (`foreground-strong` → `foreground` → `muted-foreground`) rather than bolding everything; keep KPI, readout, and hero figures at regular weight (`400`) in tabular mono across `KeyNumbers`, `ChartCard`, and `LiveReadout`, reserving semibold strictly for summary/total rows.
- **Control reading measure**: keep narrative and summary prose between 55 and 75 characters per line with generous line-height; keep dense controls and table cells crisp with `tabular-nums` on every count, price, date, and shortcode.
- **Use real typographic punctuation**: en-dash (`–`) for date/number ranges, em-dash (`—`) for empty values or asides, middle dot (`·`) for inline metadata separators, true multiplication (`×`) for matrix axes and dimensions, single-glyph ellipsis (`…`), and straight quotes only in code.
- **Respect the legibility floor**: keep all web text at `≥11px` (`text-2xs`), use semantic text styles on Apple, and pair any truncation with a full-value tooltip.

## 4. Color & perceptual contrast

- **Meet WCAG 2.2 AA and verify perceptual contrast (APCA)**: maintain `≥4.5:1` contrast for normal text and `≥3:1` for large text, icons, and chart marks in both Light and Dark appearances.
- **Author tokens in OKLCH**: keep lightness steps uniform across surfaces (`Canvas → Tray → Sheet → Well`), keep domain hues perceptually balanced, and keep domain hues clearly separated from condition/state hues.
- **Never encode meaning by color alone**: pair every state, warning, exception, or series cue with a text label, icon, dot, or hatch pattern so color-vision deficiency never loses signal.

## 5. Accessibility, navigation & keyboard speed

- **Follow WAI-ARIA APG widget contracts**: use semantic HTML (`<table>`, `<fieldset>/<legend>`, `<button>`, `<th scope>`) and standard keyboard interactions (arrow keys / roving focus for composite grids and tabs, `Escape` to pop a level or clear/close, `Enter`/`Space` to activate, visible `:focus-visible` rings).
- **Apply Fitts's Law to targets**: keep ≥44px touch targets on phones and coarse pointers while keeping desktop controls tight (28–34px rows) with full-cell or full-row clickable hit areas.
- **Budget latency for high-frequency actions** (_Linear / Superhuman_): make 100+/day actions (sidebar navigation, tab switches, row stepping `J`/`K`, filter toggles, triage) feel instant (<50ms feedback), preserve URL/filter/scroll state, and keep keyboard shortcuts consistent across views.
- **Prefer reversible undo over blocking modals** (_Nielsen Norman_): execute routine mutations immediately with a clear undo path; reserve blocking confirmation dialogs for irreversible external side effects or permanent data loss.

## 6. Motion & micro-interactions

- **Animate compositor properties only**: transition `transform` and `opacity` through short, interruptible curves (`100–240ms`, `ease-cozy`) on web and native springs on Apple (_WWDC Fluid Interfaces_, _Emil Kowalski_).
- **Reserve motion for spatial continuity**: animate drawers, floating-inspector dodges, popover origins, and gesture detents to show where elements came from; keep instant high-frequency keyboard actions un-animated.
- **Honor reduced motion**: collapse travel animations to subtle opacity fades or instant switches under `prefers-reduced-motion` and Apple Reduce Motion.

## 7. UX writing & error recovery

- **Write plainly and actively** (_GOV.UK_, _Apple HIG_): front-load the object and action, cut filler ("Successfully updated", "Please note that"), and label buttons with the concrete outcome ("Reclassify 4 expenses", not "Submit" or "OK").
- **Make errors diagnostic and recoverable** (_Stripe_): state what failed, surface raw diagnostics for authorized household members without multi-tenant sanitization, and pair every error with the concrete recovery action (retry, inspect run, or open source).
- **Make empty states directional**: distinguish "no records yet" (offer the primary create/import step) from "no records match active filters" (offer one-click filter reset).

## 8. Native Apple platforms

- **Embrace native platform idioms** (_Apple HIG_): macOS owns three-column split navigation, menu bar commands, a dedicated `Settings` scene, native resizable tables, and `⌘` shortcuts; iOS owns Liquid Glass tab bars, swipe actions, sheet detents, Dynamic Type, and VoiceOver traits.
- **Write modern, race-safe Swift**: prefer value types, `@Observable` state flow, Swift 6 strict concurrency, and native SwiftUI layout primitives over web-style custom chrome.

## 9. Software architecture & data systems

- **Design deep modules** (_Ousterhout_): build components and services with small, clean interfaces that absorb real complexity (such as `RelationalMatrix` owning sticky geometry, crosshair hover, keyboard navigation, sorting, readout modes, and TSV export) instead of scattering shallow wrappers or duplicating bespoke logic per domain.
- **Maintain one source of truth and clean layer ownership**: drive generated clients, validators, icon registries, and cross-platform design tokens from declarations (`packages/schemas/`, `packages/design-tokens/`); promote any chart, matrix, or table wrapper used by more than one domain into `ui/data-ink/` instead of leaving shared primitives under `domains/*/ui/`; merge or delete overlapping components in place rather than keeping parallel forks.
- **Engineer idempotent, auditable data flows** (_Kleppmann_): preserve immutable source evidence, make sync and import pipelines resumable and idempotent, guard writes with server fingerprints and dependency-tested undo, and degrade gracefully by showing the last known good state with explicit staleness markers.

## 10. Domain & wire standards

- **Separate civil dates from UTC instants** (_RFC 3339 / ISO 8601 / IANA tzdb_): store calendar days (`YYYY-MM-DD`) without timezone shifts and instants with explicit `Z`/UTC offsets rendered in the household IANA timezone.
- **Keep measurement basis explicit**: label pack price, unit price, and inventory valuation separately; preserve explicit SI and US culinary unit conversions and USDA FoodData Central provenance on nutrition totals.
- **Conform strictly to external protocols**: honor RFC 5545 for CalDAV/iCalendar feeds, RFC 5322 for email threading and headers, GS1 standards for UPC/EAN barcodes, and RFC 4180 quoting/escaping for CSV and TSV exports.
