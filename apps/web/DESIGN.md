---
name: Cubby Dense Utility
description: Dense, flat desktop workspaces in light or dark appearance, on a white or near-black surface with cool grey panels, one blue for links and primary controls, colour only for meaning, and record context beside every list.
---

# Design System: Cubby

## Overview

Cubby is a very dense desktop utility, because vertical space is the scarce resource on a desktop record tool and width is not. A flat white working surface (#FFFFFF), a cool grey sidebar (#F7F8FA), 1px dividers, aligned facts and state marks make household records easy to scan and edit. Colour carries meaning only: state, progress, links and the primary action, money direction, and the area marker in the sidebar and breadcrumb. Mobile web remains usable; native Swift apps own fieldwork. Web follows the system light or dark appearance unless this browser's Settings → Appearance picks Light or Dark; hosted native workspaces always follow the system. The resolved scheme is `data-theme` on `<html>`, set before first paint; the dark palette is defined in the design tokens and `src/styles.css`, and components take dark colour only from those tokens.

**Key Characteristics:**

- Dense desktop workspaces with visible information and actions: 12px body, 24px navigation items, 22px table rows (54px with a second line) and 22px column headers.
- Density belongs to fine-pointer desktops. Below 768px, on coarse pointers and in hosted native workspaces (`:root[data-hosted-workspace]`), the base scale stays: 13px body, 28px navigation, 32px rows (54px with a second line), 44px phone targets, and those hosted workspaces keep their shipped colors and radii. One block in `src/styles.css` owns the switch; components consume `--table-row-height`, `--table-header-height`, `--nav-row-height`, `--pill-height`, `--record-pill-height`, `--fact-row-height`, `--control-height*`, `--input-height` and `--section-gap` rather than fixed heights. `rowDensity` (`ui/data-table/density.ts`) reads the same variable, so the virtualizer agrees with the painted rows.
- Lists open records in a side inspector; the full record page is one sheet on a cool grey canvas: figures run across, properties run down the side, and records fill the middle.
- Restrained color, the system sans with system mono figures, and flat 1px separators; record pages, the inspector, Settings, Today and the Work queue group their content in flat bordered cards on the page canvas.

The canonical token source, `packages/design-tokens/tokens.json`, owns the palette, spacing, fonts, and separate web geometry. Generation writes `packages/design-tokens/brand.css`; `src/styles.css` binds the web theme and carries the web workspace palette (Cool neutral: #FFFFFF surface, #F5F6F8 page canvas, #F7F8FA sidebar, #F4F5F7 inset, #1F2328 ink, #656D76 secondary ink, #E5E7EB hairline, #EEF0F3 current row, #2563EB link and primary) and its dark counterpart (#0D1117 surface, #010409 page canvas, #10151C sidebar, #181E26 inset, #E6EDF3 ink, #9198A1 secondary ink, #2A3038 hairline, #1C232C current row, #58A6FF link and primary), which override the shared colors on web only. Generation also writes each role's `dark` value into a `:root[data-theme="dark"]` block of `brand.css`. Change those sources rather than generated outputs. Native geometry and appearance remain independent.

## Colors

### Primary

One blue (#2563EB) marks links, focus rings, primary controls and needs-you pills; white ink sits on it (5.2:1). Ink (#1F2328, strong #111418) carries text and secondary ink (#656D76) carries labels. Work state has its own meaning-only colours: running #0E6A86, done #2D6A39, failed #A8251C, and stalled #744A08 on its #F7E8C6 tint, each with a quiet `*-surface` tint where it fills a pill. Queued and missing are hollow (#848D97 outline), paused is #7D8590, and completed progress is #32383F on a hairline track. Every text pair measures at least 4.5:1 on the surface, sidebar, row hover and its own tint, and every mark or fill at least 3:1 against what it sits on, in both appearances. In dark, the blue lightens to #58A6FF and takes dark ink (#0D1117, 7.5:1); ink is #E6EDF3 (strong #F0F6FC), secondary ink #9198A1, running #39B8D6, done #3FB950, failed #F85149, stalled #D29922, queued and unchecked #6E7681, paused #8B949E and completed progress #C9D1D9, with dark `*-surface` tints. Identity glyphs and enum choices may use the separate category-blue token; their labels and interaction affordances distinguish them from links. Current domain navigation rows use a quiet domain tint; current utility navigation and the inspected table row use the flat current-row tone (#EEF0F3); a batch-selected row takes a faint blue wash that deepens on hover only as far as text keeps 4.5:1. Citron remains one cell of the ink shelf-grid logo and a sparse focus mark; it never means success or warning, and needs-you uses the primary blue.

### Secondary

Record identity glyphs use color. Identity and navigation use seven shared domain hues: purple for Plan, ochre for Cook, teal for Pantry, olive for Garden, terracotta for House, rose for Purchases, and blue for Finance. Sidebar glyphs retain the section hue when idle and active; current rows use its 13% surface tint with strong ink labels. Section headers carry a 6px rounded square in that hue. Top, Records and Dev glyphs use muted ink and their current rows stay gray. Positive (done), warning, destructive (failed), info (running) and neutral-status (not started, none) communicate condition with text or icons, each with a matching quiet `*-surface` tint. Domain hues mark wayfinding only; identity glyphs and category pills outside navigation stay neutral.

### Option roles

Every enum roster explicitly declares a role, a named color token, and a glyph pair for web and Apple. Field-level `optionRole`, `optionColor`, and `optionGlyph` provide contextual defaults; individual options override color or glyph where useful. Status tones supply their standard glyph when no override is declared. Categories may share a meaningful roster glyph and stable domain color. Unknown choices explicitly use neutral ink. The compiler resolves presentation once and rejects missing metadata; renderers never infer meaning from value spelling, color, or array order. Category chips use a quiet tint, foreground labels, and colored glyphs; status chips retain their condition surface and ink. Labels always remain visible. Product and spending category references use the shared neutral record pill and canonical identity marks, in tables, details, suggestions, audit values and reviews alike, with the full root-to-leaf path as their accessible name. A category's own emoji replaces any image in its mark; without one, a Product Category shows borrowed product photos, then its family glyph. Compact pills lead with the leaf in ink and follow it with the muted ancestor path, which truncates first; pickers and the detail ancestry row read root to leaf. Category label adapters resolve vocabulary facts; they do not own a separate link presentation. Named domain tokens own wayfinding hues on both clients; the category ramp is available for deliberate assignments.

### Action

Action color marks the outcome of a pending decision: create is blue, link/attach is neutral graphite and inset, change is muted ochre, and remove uses destructive. This third channel never substitutes for navigation identity or condition ("what state?"). Primary buttons use the primary blue; action color belongs on chips, glyphs and step marks, and the create hue is that same blue. `ActionChip` and `ActionGlyph` (`ui/text/action-chip.tsx`) draw it: bulk edit, move and reparent mark their pending values as change, delete and discard mark their rows as remove, attach dialogs mark the selection as link, and a merge decision is change (fill) or link (merge both, merge unique), with keep left unmarked.

### Neutral

The white surface (#FFFFFF), the #F5F6F8 page canvas (`--page-canvas`, `bg-page-canvas`) that record pages, the inspector, Settings, Account, Today and the Work queue lay their white cards on (list pages keep the white surface), #F7F8FA sidebar, #F6F8FA row hover, #F4F5F7 inset, secondary ink and #E5E7EB hairlines separate regions without decorating every record. Dashed empty slots use #D1D5DB, and unchecked controls #848D97 (3.4:1). In dark, the surface is #0D1117 on a #010409 page canvas, with a #10151C sidebar, #151B23 row hover, #181E26 inset, #2A3038 hairlines, #3D444D dashed slots and #6E7681 unchecked controls (4.1:1). Hosted native workspaces use warm dark values from the native dark tokens: #1A1917 surface, #211F1C sidebar, #F2EFE9 ink and primary, #B0A89C secondary ink, #3A3631 hairline and a #91B5FF link.

## Typography

The system sans (`system-ui`, SF Pro on Apple platforms) for identity, body, labels, controls, and tables; the system mono (`ui-monospace`, SF Mono) for shortcodes, money, counts and other tabular figures in tables, timelines and facts. The desktop scale is 11/12/13/15/20px with leading of at least 1.3x: captions, pills and column headers 11px on 15px (`text-xs`, `text-2xs`), body 12px on 16px (`text-sm`), row titles and facts 13px on 18px (`text-base`), section titles 15px on 20px semibold (`text-lg`), page and record titles 20px on 26px semibold (`text-xl`); control labels are 12px everywhere (`text-md`). Nothing renders under 11px, so `text-2xs` and the legacy `text-3xs` are both 11px. The base scale for phones, coarse pointers and hosted workspaces is 13px body, 15px section titles, 20px page titles and 12px captions. Hierarchy comes from size and weight, with sentence-case labels (`text-xs text-muted-foreground font-medium`). `cubby/no-uppercase-utility` enforces sentence case; `cubby/no-arbitrary-font-size` requires the type scale. Key-number strips use the page-title size in semibold sans with tabular figures.

## Layout

Cmd+K and full search retain record identity and subtitle, followed by up to two
declaration-owned fact columns and the visible shortcode. Desktop facts align
across rows; counts, unformatted numbers and booleans retain quiet labels. Dates
use the shared compact presentation. On narrow surfaces all facts wrap beneath
identity with labels. Missing
facts preserve their column positions. The full entity type appears on shortcode
hover and keyboard focus and remains in its accessible name. Existing Product
family expansion and search ranking remain authoritative.

The desktop shell has a collapsible navigation sidebar containing global search and create, with contextual identity and actions in the page itself. There is no global desktop command header. The expanded sidebar is 176px wide, with 24px rows and 12px labels on desktop; the collapsed 40px rail keeps section flyouts and direct top-block leaves. `SIDEBAR_SECTIONS` in `packages/schemas/src/sidebar-manifest.ts` owns the order: an unheaded Today/Work block, Plan, Cook, Pantry, Garden, House, Purchases, Finance, Records, Dev. Settings stays in the desktop footer. Sections start open except Dev; persisted fold overrides remember explicit folding and unfolding, and a folded section keeps its current route visible. Each hub (sibling pages such as Garden's Overview, Plantings, Plants and Log) is one sidebar row, current on every page under it; the hub's pages are its URL tabs and stay findable by name in search. Counts remain quiet tabular text. The mobile More sheet shows the same sections in order, always open, with 36px rows and the same glyphs, header chips and current-row tints. Its title and destination search stay pinned while the list scrolls; Settings is a small bottom row. The modeless inspector is direct record context, with a sheet at intermediate widths and full detail navigation on phone. Preserve safe areas, virtual-keyboard behavior, and browser history.

Hub pages share one 36px hub row at the top of the page: the hub name in the page title style, then underline tabs, each an icon, a label and at most a quiet mono count or a warning glyph. The underline is ink and slides between tabs; colour marks only problems. The row stays put across tab switches, and the page's own band (saved views, count, search, controls, actions) follows as row two with no second title. Records and create pages under a hub show no hub row. On phones the top bar names the hub, the tabs become a 44px strip that scrolls sideways and scrolls away with the page, and the sticky band below it drops its title; view tabs are 44px there too.

Layout widths follow the pane, not the viewport: a list or record pane of 1100px or wider is full width, and a narrower pane (912px is the reference) steps once. List column widths step down by column kind, and a table wider than its pane scrolls sideways inside it; and the record page puts its summary column beside its main column from about 1000px of pane.

A list row's primary identity opens the record in the side inspector; checkboxes own batch selection and other cells retain editing/copying (J/K and visible step buttons move between rows, Enter opens the full page): a panel with a 15px title and mono key over the record page's own sheet at the panel's width; below 768px it is a full-screen sheet. Wherever it docks beside the list, its left edge resizes it for the session, and the list reserves that width rather than sliding under it. Embedded relation tables, search results and the calendar keep the sheet: they host no docked panel.

A grouped list puts an add row directly under each section header when the section's values are an exact create seed (Inventory by place, Tasks by status or project): a 22px row with a plus, reading "Add to {section}…". Where the create editor takes the record's name it is an input, and Enter opens the editor seeded with the name and the section's values; otherwise it is a button. Nothing is saved until the member saves the editor. `/new` routes still open the same create editor, and entities with a create page or no create get no add row. The page band's Copy link copies the URL, which carries the view, filters, sort and grouping; views are declared, never saved by members.

⌘K reads "Search, go, or add…". Five verbs draft a record instead of searching: `add 2 lb flour → pantry` (Inventory), `buy eggs` (a Task about the Product; the shopping list stays derived from planned meals), `log lunch: lentil soup` (a Meal today), `task fix gate latch` and `where's the drill` (narrows the palette to Inventory). The draft sits first, as one item listing what it resolved: the Product and place as name and mono shortcode, or a muted line saying none matched. Enter opens that entity's existing editor seeded with the draft; the palette never writes, so money and identity are never saved unconfirmed. The empty palette lists one example per verb; choosing one fills the input.

A list mixing record types (Entities › Records) inspects, selects and copies the same way but offers read-only actions only: Copy codes on the selection and row menu, never batch edit or delete.

The full detail page is one sheet for every entity (`RecordWorkspace`, `record-workspace.css`): figures run across, properties run down the side, records fill the middle. It draws white cards on the page canvas with a 1px divider border, a 12px radius, 16-20px padding and 14px gaps. Record chrome reads on the desktop type scale (11, 12, 13, 15 and 20px): 13px body, 15px band titles, 11px labels; tables inside the sheet keep the dense rows of `ROW_DENSITY`. The identity row leads and scrolls away: the breadcrumb with the area marker and, on its right, the previous and next step with "N of M" in the list the member came from; then a 56px cover (or the emoji) beside the 20/26px semibold title, the mono record code, the kind tag (`KindTag`) and the state once (`StateBadge`, or for an entity with a machinery capability its stage line); Edit, the declared quick actions and the overflow on the right; and one muted context line of the declared time and `lines`. The machinery lines and the labelled AI-written summary, held to three lines until More, follow on their own rows. The cover image is always the record's canonical image: the identity row crops it square, the Properties rail of a gallery entity shows it at 4:3 with a "1 / N" count that opens Images, and the sticky line repeats it at 20px.

The glance strip follows at full width: up to six declared cells (`KeyNumbers` with `glance`), each a label, one figure and one line of context. A report cell prints the server's `figure` and `context`, a chart cell its total beside bare spark bars (`SparkBars`), a records cell its count. Six cells run in one row from 62rem of pane, three across from 40rem and two across below. A cell opens the section that holds its detail; a cell with no section opens its content in a popover. The Needs you bar sits under it only while something waits: the count pill, then one numbered item per declared need, Work queue row, pending Suggestion group and failing quality check, each with its own action or a link to its owning field or section; pending Suggestions review in place under the bar. Once the title scrolls away a 28px sticky line takes its place under the app chrome: the 20px cover, the title and the band anchors (the lead, Relations, Evidence, Activity) with the current band marked by scroll position. It takes no room in the flow, is absent while the title is in view, and narrow panes swap the anchors for a Jump to menu.

Below, the main column sits beside a 320px Properties rail from 62rem of pane; narrower panes put Properties after the lead, in one stack. The lead is the first declared section that is not known to be empty, open at the column's width with its heading, count and actions. Sections declared `standalone` stay open under it, then Notes (the record's prose fields at a 68ch measure), then three bands. Relations is one band of groups, each with its count, total, first rows and a link to all. Evidence lists every other section as one closed line: chevron, name, a one-line digest and its count. Relation tables digest to their money total and first names, custom slots report a line through `useSectionDigest`, and server-composed reports carry an optional `digest`. Enter, a click or L opens a line in place; H closes it; a section holding a quality gap starts open. Sections with a known count of zero end the band as one "Nothing recorded: …" line. Activity is the last band. The Properties rail holds every singular fact as rows of an 11px label beside its value, grouped under the declaration's fields sections, each group anchored by its section id; the first group shows and "All N properties" opens the rest, with the record id and timestamps in a closed System group. A group's absent fields fold into one "+ N not recorded" line. The rail ends with "Quality N · M checks", which lists every check, and "Changed … by …", which opens Activity. What the member opens and closes is remembered per record type in localStorage; a URL fragment for a band (`#relations`, `#evidence`, `#activity`), a section or a field opens what holds it and scrolls to it.

On a fine-pointer desktop the page has keys: J and K move a row cursor through the open sections' rows, Enter opens the row, H and L close and open the current section, E moves focus to the first property, 1 to 9 focus the Needs you items and [ and ] step to the neighbouring record. A 20px hint line at the foot names where the cursor is and the keys that apply; keys that belong to a field, a menu or a dialog are left alone. Properties edit in place there: a scalar opens its cell editor, a structured field opens its one-field form in a popover beside the row, and the whole-record form is "Edit all" in the overflow. Phones and coarse pointers read one stack (identity, glance two across, Needs you, the lead, Properties, then the bands) and Edit opens the whole-record sheet; cards may run edge to edge, and nothing scrolls sideways except a table inside its card. The inspector draws the same sheet at its own width: the pane's width alone decides the layout. Hosted native workspaces keep their shipped look: no canvas or card boxes, no sticky line, every section open.

Activity groups entries by household day under a date heading; Load more continues the existing cursor pages. A record's Activity merges its change history with its dated records and carries three chips: People, Cubby (MCP and unattended system writes) and Records. It opens on People and Records, with each run of consecutive Cubby writes folded to one "Cubby made N changes" line that opens in place; pressing Cubby lists them in full. Every other audit list (the Activity page, a Run's changes) carries toggle chips for Created, Updated and Deleted, and for People or Agents. The audit read applies those, so every page is narrowed; chips are not kept in the URL, and a list already limited to one channel omits the writer chips. Summary fields use the effective values the detail read carries; related records and report cells reuse their bounded canonical readers. Monthly spend readouts use portalled tooltips so strip clipping cannot hide edge values. The chart has one tab stop; arrow keys, Home and End move between labelled months without a second hidden copy of the data. An empty editable stored field reads as a quiet "Add…" that opens the editor, and a derived one as a dash. Fact lists give labels a fixed share and start every value on one left edge, with no dotted leaders. Needs you shows a count of visible attention rows. Field info icons appear on row hover or focus; a row with a quality finding keeps a visible marker. The full gallery appears later in Images. Commands wrap in the identity row. Lists retain compact workbench controls and horizontal table overflow rather than horizontal page overflow. Ownership evidence uses the shared RecordList in one content column.

The hosted native Run evidence workspace shows its declared report and timeline sections before record facts. Facts remain available afterward; record metadata must not push the transcript and logs several screens below the initial view.

Long analytical workspaces (expense analytics, portfolio analytics, and cash flow) use `IndexedSections`: a continuous column of open sections with sticky contents navigation at 800px available width and phone “Jump to”, stable section hashes that preserve search parameters, and mounted drafts. A focused jump destination stays anchored while streamed content changes the layout, until the member navigates or scrolls. Keep controls and summaries above the indexed body. Settings and Account use the record page's cards (`IndexedSections layout="ledger"`, `Page canvas`): each group is a card on the page canvas, and each section a ledger line whose digest states its current setting ("On for 1 of 2 mailboxes", "Gmail connected") and opens in place, remembered per page. Settings groups connections, mail and purchases, household access and maintenance; connection diagnostics remain behind an explicit disclosure. Use tabs for distinct workflows rather than sections of the same page.

Today/Home (`TodayPage`) titles itself with the household day and keeps Log meal and New task in the page header. One line under the date states Work ("2 Runs running · healthy", or the stuck count) and links to Work. Its sections are the record page's white cards on the page canvas, each with its heading and action link. Needs you leads the main column as the member's one review list (`NeedsYouList`, the `today.needsYou` report): a header with the total and one chip per kind that has rows, then a split pane once the card is 44rem wide, with a 19rem ranked list beside the selected row's card; below that the card sits above the list. A list row is two lines: glyph, title and age, then the kind, its detail and an Overdue, Waiting or Your call tag. The card shows the kind, how long ago it was asked, the title, the subject record, the row's existing review (Suggestion evidence and actions, the booking editor, the record's pair proposals, its machinery decisions), then an inset block listing exactly what accepting writes, and a footer of answers with their keys. J/K (or the arrows) move, Y accepts, N rejects, E edits, S skips to the end of the list, Enter or O opens the row's page; a hint row under the pane names them. Accept is offered only where the write is safe as one key. On a money or identity row Y and E put the member in its existing editor or dialog, which confirms the write; the footer says nothing is written until then. An answered row leaves at once and the row below takes the selection. Below Needs you, one summary card of key figures (Tasks due, Needs you, Spent this month, Pantry on hand), two to a row on a phone, and Records as a folded card. From 1000px of pane a second column of cards holds Coming up (the next tasks as plain task and project names with quiet commands, then Meals), What changed grouped by household day with the day in a quiet gutter (each line names the record, the action and changed fields, the writer avatar with the client, device or non-web channel that carried the write and a Run icon link, then the time), Money (recorded spend by month), Today’s nutrition, Pantry by location and Your views; below it that column follows the first. Money months, Pantry locations and Your views are ledger lines with nothing to open (`HomeLedgerLine`: name, digest, figure). The exploratory Insights views live at Finance → Insights. Every figure is an existing query value; never invent pace, progress scores, risk predictions, or AI panels.

Background refetches keep loaded content mounted. Lists, inspector previews and
full detail pages reserve a compact status line for muted “Updating…” after
300ms of continuous activity; clearing it does not move the content. Failures
retain the loaded values, raw diagnostics and Retry. The shell retains its
reserved Syncing slot for household-wide activity. These browser read states
never imply that a computed value has been rebuilt.

Loading placeholders use Skullet through the shared Skeleton primitive, with a
single static theme painted with the inset token. Use its explicit boxes:
measured sample rendering must not mount record readers or actions, and automatic
shape persistence must not introduce browser storage. Keep record geometry and
accessible region labels; missing images may retain their semantic identity mark.

Actual value changes use one quiet info-surface tint across table cells, detail
facts and summary figures. It holds briefly and fades within two seconds without
moving content. Initial render, hydration and remount establish a quiet baseline;
unchanged reads, formatting-only changes and status/timestamp updates never flash.
Identity includes the record, field and semantic filter or projection scope.
An optimistic value followed by its identical server result highlights once.
Selection, focus and validation remain visible. There is no separate motion
setting.

Mail coverage is one flat table under a health line per mailbox (last poll, searches done of total, new-mail catch-up, automatic import) with Refresh beside it: one row per Vendor × mailbox, ordered gaps first (charges with no order by amount, then unlinked order Email, failed or review-bound requested imports, Can't search, running or queued searches) until the member sorts a column. A Mailbox column appears only when more than one mailbox is connected; the Vendor Account lives in the inspector. Columns are State, Orders, Order mail with no order (retained order Emails linked to no Purchase, linking to those Emails), Charges with no order (exact amount and count) and Search (done of total, last searched and queue on one line); every column sorts, and counts and amounts sort descending first. State is one line: the declared glyph and label (`mailCoverageStatePresentation`: filled Searched, ring Mail found, dash No mail, half Searching, hollow Not searched, dotted Can't search), with Can't search followed by its server-derived problem (`searchGap`). Mail found means Gmail returned matches, never that orders are missing. Above the tabs a headline totals charges with no order; buttons filter to charges with a Vendor and open Charges with no Vendor and Unattributed senders per mailbox. Charges count once per member, on the member's first mailbox. Tabs are All Vendors, Charges with no order, Order mail with no order, Can't search and Runs, each with its own empty state. Unattributed senders counts unmapped and disputed senders, never exclusions. Poll freshness, historical search scope, classification and import stay distinct, and discovery completion never implies import outcomes; local counts never imply Gmail-wide coverage. Source addresses belong to Vendors through verified mappings, and Unattributed senders uses exact-address attribution, never a shared domain as proof of sharing. A row or summary button opens the shared inspector: a coverage row holds why it can't search with its fix (open Unattributed senders, or edit the Vendor), its Vendor Account, counts linked to Emails, linked Purchases, charges, every search with its Run, domains, selectable addresses and controlled import with date bounds; Unattributed senders holds the senders needing attribution and the latest unresolved Emails; Charges with no Vendor holds each merchant's charges, amount, mail search state and candidate Vendors. Settings keeps mailbox switches. Address controls show the saved Vendor, learned or member origin, disputed or shared state and original evidence; member exclusions survive learning. On phones State, Orders, Order mail, Charges and Search become meta lines of the row.

The calendar is white with hairlines: no weekend shading, a white weekday header and Week column, and today marked by its filled day number in the month and fortnight, an outline in the overview grids and one faint column in the week view. The month calendar prints each day's number first, with the day's recorded spend and any planned spend (warning ink) at the end of that row, then bar lanes, then chips and "+N more". Its grid ends at the window's bottom edge: empty weeks keep a short row, busy weeks share the rest, and "+N more" appears only when a day overflows its share. Single-day chips are flat ledger rows: identity mark, title, one muted context slot that truncates first and leaves narrow columns, then mono money; only bars crossing days keep a tint, and a combined calendar adds each chip's source dot. A Project bar shows its name and status; its length shows its dates. When the period has spending, a trailing Week column carries the week's recorded total, its largest spending categories and the Projects its spending names, and the period title is followed by inline recorded and planned totals. Two or more bars crossing at least five days of a row fold into one "N ongoing" lane across their combined extent, in the month, fortnight, week and overview grids alike; its popover lists them and the remaining bars close up beneath it. Day lists (the day popover, the day sheet and each phone agenda day) use the same rows, with that day's ongoing items behind one "N ongoing" disclosure after its own events.

Week and fortnight cards are three tight lines: a 28px image when the record has one (20px in fortnight), else the kind icon before the title; a title of up to two lines (one in fortnight); then one muted line of a meaningful status, context and figures. Not started is unsaid, a spending row's context never repeats a vendor its title already names, and an unknown meal cost is omitted. Each week day header holds the day and its recorded and planned spend, over one quiet count line.

Record-summary previews always offer their collection count/link when populated,
even for one or two records. A matching web relation table is the destination:
full pages jump to its compiled section id, and inspectors open the full record
at that section. Views without a table keep Connections. Empty lead relations
retain a zero-count link and their table's creation affordance. Location leads
with Child locations, showing direct children and Add child location with the
parent prefilled; the table remains visible when empty.

## Elevation & Depth

Resting list and analytical sections are open and flat, separated by 1px hairlines and whitespace. Section headings are plain semibold text; no gray bands. Record pages, the inspector, Settings, Account, Today and the Work queue group content in flat cards on the page canvas: a 1px border, no shadow. Rounded, shadowed containers are reserved for things that float: the inspector, popovers, menus and dialogs. Floating primitives share `popoverElevationClassName` and `--brand-elevation-popover`; the responsive schema inspector uses the same token only while floating. `cubby/no-shadow-utility` rejects sized and arbitrary shadow utilities; these floating surfaces carry explicit lint exceptions. Resting surfaces and table boundaries use flat hairlines. Motion marks arrival and consequence, and the keyboard outruns it. It respects reduced motion and uses only the shared tokens (`--brand-motion-exit` 100ms, `-fast` 120ms, `-standard` 180ms, `-slow` 240ms; `--brand-ease-cozy` for entrances and exits, `--brand-ease-move` for on-screen travel; shifts of 4, 8 and 16px). J/K, Enter, Esc, typing, search results, scrolling and cell focus stay instant. Hover and selection change color in at most 120ms. Pointer-opened popovers and menus rise from their transform origin in 180ms; dialogs take 240ms and sheets 180ms; every exit takes 100ms. Only opacity and transform animate. Images fade in over 120ms. Do not add page-load choreography, staggered or entering virtualized rows, sort reordering, height or width animation, skeleton shimmer, hover zoom or transition-all.

## Shapes

Web controls use 6px radii (26px buttons and inputs on desktop, 32px and 30px on the base scale, 24px navigation items), chips 4px (18px tall on desktop, 20px on the base scale), floating panels 8px, and record cards 12px (`record-workspace.css`). These web tokens are independent of native geometry. Inputs use the surface color and a hairline border; nested surfaces keep concentric corners. Record pills are outlined with a hairline on a transparent surface, fill only on hover and use the 4px chip radius. Images use a faint neutral outline. `cubby/no-large-radius` rejects `rounded-xl`, `rounded-2xl`, `rounded-3xl` and their directional variants; use `rounded-md` or `rounded-lg`. `cubby/no-hand-rolled-panel` requires `Panel` for any rounded, bordered box; its `.oxlintrc.json` exemptions cover shadcn copies, `Pill`, pickers, overlays, ReUI, the date-picker input, text and code blocks, `EmptyState`, and two Home files.

## Components

### Suggestions and date spans

A saved value looks the same whoever set it: Cubby's own values carry no chip,
sparkle or mark in cells or fact rows, and an empty field stays empty. Who set
it is one line in Why this value and a row in Changes by Cubby. A below-bar
guess appears only as the pinned first "Cubby's guess" group of that field's
picker. A Disagreement (Cubby would change a person's value) or a needs-you
proposal renders beneath its detail fact row as "Cubby would pick X · 93%
sure" with Use X and Keep Y; a prune proposal reads "Cubby would remove X".
Review surfaces distinguish Current from Proposed with a quiet ochre action
surface (destructive for a proposed removal); confidence appears once, as
"N% sure" in sentences and accessible names. A field whose question has no
usable answer says why in one destructive line beneath it. Accept stays the primary action, while reasons,
alternatives, source evidence and raw failures retain their existing review
disclosure. Activity rows may stack provenance beneath the primary change; an
arrow stays attached to its destination value rather than wrapping alone, is
hidden from assistive technology, and the change reads "changed from X to Y".
Proposal badges show a complete known count normally. Incomplete publication
coverage adds a plus to a positive count, or a question mark when none are known;
the accessible label and disclosure explain missing, stale or failed coverage.
These static indicators never imply that refresh work is executing.
Record and workspace Suggestions keep coverage visible above retained rows and
say “No known pending suggestions” for incomplete empty results. A failed read
keeps the last result beside its raw error and read Retry control.

A declared `dateRange` field uses one labelled control and saves both calendar-date
bounds together. Deadline fields offer Single date and Date range; period fields
keep independent optional Start and End controls. Typed entry and the shared
calendar remain available. Opening or dismissing the picker preserves end-only
values; Single date explicitly clears the end. Periods display From or Through
when only one bound is known. Scoped and bulk edits use the same compound value.
Record references and inheritance sources use EntityRefLink.

### Component sources and boundaries

Interactive design previews of existing workspaces run inside the actual
`AuthenticatedAppShell`, retaining its sidebar, navigation, logo and account
controls. Do not recreate app chrome in generated mockups or prototype code;
exploration changes only the explicitly requested content region. Prototype
records are synthetic and writes stay in memory until production implementation
is explicitly in scope. Representative previews compose existing shared controls
and field renderers, retaining rich pickers, enum glyphs, inheritance, suggestions,
validation and date behavior; native dropdowns and hand-built imitations do not
establish whether an existing Cubby workflow improves.

`components.json` configures the shadcn Base UI/Mira family. `src/ui/primitives`
holds only whole shadcn registry copies that `shadcn add <item> --overwrite`
refreshes; Cubby-owned components never live there. `src/ui/reui` holds copied ReUI
items, including Badge and Alert (source and license in [`src/ui/reui/SOURCE.md`](src/ui/reui/SOURCE.md)),
and every other folder is Cubby-owned. Base UI owns accessible interaction,
while Cubby owns styling and composition. Registry copies keep their unused
parts so refreshes diff cleanly; Cubby's deltas on them (brand tokens and
motion, Phosphor deep imports, popover elevation, hydration gates, mobile
sizing) stay small and are re-applied after each refresh, and density or color
belongs in theme tokens rather than class strings. Classes merge through the
`cn` package with stock tailwind-merge, so custom font sizes use t-shirt names
(`text-md`) that it classifies as sizes. Filters and file upload are
Cubby-owned. Prefer existing shared components before importing registry items,
and a ReUI item over plain shadcn where ReUI has one. Buy no paid UI kits:
recreate a block from its public preview with Cubby components. Keep upstream
`dark:` classes verbatim in every copy; tune dark colour only through tokens.

To refresh a registry copy, run `pnpm --dir apps/web exec shadcn add <item> --dry-run --diff`
and read what upstream changed, then `shadcn add <item> --overwrite --yes`. Revert
anything the CLI wrote outside the item (`styles.css`, `package.json`, the lockfile,
`components.json`). Re-apply the Cubby deltas listed above from the previous copy
with `git diff`, keep call-site APIs, and run typecheck and lint.

Cubby-owned shared UI is grouped by job: `text` (inline labels, pills, links),
`values` (formatted scalars, money, dates), `records` (record lists, ledgers,
facts, people), `media` (images, glyphs, documents), `dates` (date inputs and
the DayPicker calendar), `tree`, `forms`, `feedback`, `overlays`, `layout`,
`navigation` and `data-table`. `ui/hooks` holds only generic hooks. Hooks that read
entity data live under `entity/`; the household-date and auth hooks live in `lib/`.

Use `RemoveButton`, `MoreMenuTrigger`, `PrevNextButtons`, `TileOverlay`,
`InlineEditActions`, and `KeyHint` for shared controls and legends.
`SubtaskProgress` owns task checklist badges.

Different jobs justify different public components, not duplicate engines or
styling. Share lower-level behavior and tokens where the contracts agree:

- Date and date-range selection use DayPicker; event scheduling uses the ReUI calendar's
  range geometry, event placement and drag/drop. They are separate workflows.
- `Picker` owns values; Command and DropdownMenu own navigation/actions.
  Switch owns a boolean and Tabs own content panels; `RouteTabs` owns sibling
  pages, each its own URL. The
  [value-control contract](docs/web-ui.md#value-pickers) owns mode selection and binding.
- Interactive lists, static tables, matrices, record evidence and detail facts
  retain their distinct structures; [table contracts](docs/web-ui.md#tables)
  own the choice of shared renderer.
- `Overlay` owns ordinary dialogs and workspace panels: placement, independent
  body scrolling, explicit primary/native-form actions, summary and raw diagnostics.
  Phone writes use a full-height sheet with Cancel/title/primary in its header;
  desktop actions stay in the fixed footer. Pending-action spinners are decorative;
  the action text supplies the button's accessible name and stays mounted while
  pending, including pagination. Mark each spinner decorative even when a caller
  sometimes supplies an explicit `aria-label`. Form owners pass the same form id to
  `primary.form` and `FormWrapper`, hide the form's own actions, and forward
  `onSubmittingChange` into the overlay's `pending` state. This covers resolver
  validation, custom commits, suggestion receipts and completion callbacks.
  Cancel, close, Escape and backdrop dismissal are blocked throughout a primary
  write; controlled success closure still restores focus. Independent row actions
  remain dismissible. Command search, the full photo viewer, desktop calendar popover and modeless/graph
  inspectors retain their specialized presentations; AlertDialog retains explicit
  confirmation semantics. Dialog and Sheet remain low-level Base UI surfaces.
  `cubby/no-ordinary-dialog-bypass` rejects their composition imports (including
  aliases, namespaces, re-exports and static dynamic loads); `DialogTrigger`
  stays available to ordinary callers. Exact-path lint exceptions cover only
  Overlay itself, the Dialog/Sheet implementations, cmdk's command presentation,
  the full photo viewer, the relationship graph inspector, the modeless entity
  preview, and the shared `SidePanel`'s
  below-xl sheet (the docked record panel keeps its J/K row stepping and resize
  handle when it becomes a sheet). New exceptions require a
  specialized interaction reason here, not a directory-wide exemption.
  Long phone action labels wrap within their share of the header; it grows
  beyond its 52px minimum rather than clipping controls. Raw overlay diagnostics
  wrap unbroken values and scroll within 30dvh so forms retain space.
- Chart, relationship-map and specialized layout engines follow the
  [visualization contracts](#data-visualization); a common frame does not require
  one renderer.
- `Section` owns headings, actions, body spacing and optional disclosure across
  pages, dashboards and forms. Its disclosure defers children until open;
  `keepMounted` is explicit when a caller accepts eager work. Drafts that must
  survive closing belong in the form state owner, not a disclosure child.
- Badge owns named semantic tones. EnumPill picks the declared role's renderer:
  `StatusValue` (glyph, tone surface, tone ink) for states and `CategoryValue`
  (quiet matching tint, foreground label, glyph in the option color) for kinds; booleans without
  a roster use `BooleanValue`. Pill owns shared geometry, compact icon spacing
  and suggestion treatment.
- `SidePanel` (`ui/overlays/side-panel.tsx`) is the one docked record panel —
  the entity inspector and specialist detail panels such as AI Decisions: a
  sticky header with eyebrow, title and code, banded sections, a J/K/Esc
  footer, and a resize handle that sets `--side-panel-width` for the session.
- Apple keeps native SwiftUI controls and platform geometry; shared semantic
  tokens and declarations do not require a shared rendering implementation.

Dashboard frames use `Section` with the same flat heading row and body
inset as page and form regions. Heading actions are siblings of disclosure
triggers, so using an action never opens or closes its section. Canvas text uses the shared system font token;
web typography needs no bundled font faces.

### Page building blocks

One look per job: a page composes these instead of styling its own header, figure strip, box or empty message. `cubby/no-hand-rolled-panel` keeps rounded bordered boxes inside `Panel`.

- **`PageHeader`** (`ui/layout/page-header.tsx`) — every page's identity row. `stacked` puts a breadcrumb over the title and a fact line under it (record details, Home); `inline` keeps facts beside the title (list and tool pages). One status chip, actions that wrap before squeezing the title.
- **`KeyNumbers`** (`ui/records/key-numbers.tsx`) — headline figures. `strip` is a hairline-ruled row of label, value and context that reflows on narrow widths (detail pages, dashboards); `glance` makes the strip the record sheet's glance: equal cells that wrap six, three, then two across, each with an optional spark beside its value. `inline` is one muted line of bold values (compact summaries). `onSelect` and `active` make a figure a drill-through filter.
- **`Section`** (`ui/layout/section.tsx`) — every resting region: a semibold section title with optional mono count, quiet actions and a takeaway caption over a hairline. `compact` for nested regions; `empty` mutes a region with nothing in it; `disclosure` folds it.
- **`Panel`** (`ui/layout/panel.tsx`) — the only bordered box. `tone` is required: `default` (hairline) for focused flows and repeated items, `muted` (fill, no border) for supporting material set apart inside a flow (previews, diagnostics), `warning` (tinted fill) for a callout that needs attention. Optional `title`, `caption`, quiet `actions` beside the title, edge-to-edge `media` above it, and `flush` for tables.
- **`EmptyState`** (`ui/feedback/empty-state.tsx`) — `inline` is a dashed slot inside a section with an optional link; `page` centres an icon, message and one action for a whole empty list or search.
- **`Toolbar`** (`ui/layout/toolbar.tsx`) — a labelled `toolbar` with `start` controls, `end` search and a `below` row for applied filters; search wraps onto its own line on phones.
- **`Disclosure`** (`ui/layout/disclosure.tsx`) — a quiet chevron summary with `meta` and an `aside` that stays on the summary row; bodies mount when opened unless `keepMounted`.
- **`Facts`** (`ui/records/facts.tsx`) — labelled values; see [Records, forms, and tables](#records-forms-and-tables).

### Custom-built signature components

These are Cubby's own components, designed and built here rather than adopted from a component library; the headless pieces under them (Base UI popups and focus, TanStack Table state) carry no visual design. Required native-browser previews own their rendering:

- **`Picker`** (`ui/combobox/picker.tsx`) with `PickerField`, `PickerVisual` and `PickerOption` — every value choice: choose, search and segmented modes, single and multiple values, records with pictures and options with glyphs.
- **Records ledger and timeline** — `RecordsBlockView` (`entity/entity-detail/records-block.tsx`), `Ledger`/`LedgerRow`/`LedgerCell` (`ui/records/ledger.tsx`), and `RecordList` with its `Record*` parts (`ui/records/record-list.tsx`).
- **`RTable`** (`entity/table/table.tsx`), reached through `ListWorkbench`.
  Thematic column groups are metadata, not a header band. Columns exposes whole-group visibility and
  movement; leaf sorting, filtering and sizing stay on individual headers.
  `CellMagnitudeBar` and `CellBar` (`ui/data-table/visuals/cell-visual.tsx`)
  supplement readable values with explicit scales.
  Project lists declare an own-task completion bar, with "No tasks"
  for an empty denominator. Deadline cell treatment follows
  [the shared date rules](docs/web-ui.md#dates-and-times).
  An entity that declares a state field draws it with `StateBadge`, and one
  that declares a progress field draws it with `ProgressMeter`; neither has an
  entity-specific cell.
- **`StateBadge`** (`ui/records/state-badge.tsx`) — one state on a row, a batch row and the detail header, drawn from the option's declared stage, never its colour. Needs you and Stuck are filled pills (Needs you a square mark, Stuck an X, or a warning glyph when work stalled); Working, Waiting, Done and Ended are a dot or glyph with a label (Working is the running colour, Waiting a hollow dot or a pause glyph while paused, Done the done colour). `StateMark` gives the detail side's Needs you rows the same square and X. The reason follows in muted text. A wait adds its queue position and estimate ("1st of 3 · about 2 min"); the header size adds what the estimate rests on.
- **`KindTag`** (`ui/records/kind-tag.tsx`) — the record's kind as a small neutral tag with its glyph, in the title cell at full width and in the detail header.
- **`ProgressMeter`** (`ui/feedback/progress-meter.tsx`) — every progress surface: 12 or fewer units draw one segment per unit (named when the value has parts), more draw a proportional bar, and an unknown total draws a dashed track with the running count. Hollow means queued or missing. A `row` meter is a 40×5 track beside its label with the note appended; a `block` meter is a full-width track over its label. Paused work draws its completed share in the paused colour.
- **`IndexedSections`** (`ui/data-table/indexed-sections.tsx`) — the continuous grouped page with its sticky contents index and Jump to menu for analytics pages, or (`layout="ledger"`) Settings as cards of ledger lines. It owns the section card, the ledger line and card (`LedgerCard`, also the Work queue's Summary) and the remembered open state; `record-workspace.css` also draws the ledger line with nothing to open (`.record-ledger-line`); `RecordWorkspace` (`ui/data-table/record-workspace.tsx`) lays them out for record pages and the inspector.
- **`LocationTree`**, `DateDisplay`, `EnumPill` and `FilterBar`.

Debug JSON remains read-only and expandable through `ui/text/json-renderer.tsx`.

### Shared headings and actions

`Page` is the sole list/detail shell; `PageHeader` (`ui/layout/page-header.tsx`) draws every identity row and `src/entity/page/entity-page-header.tsx` composes it for records and lists. Detail identity is an open header with a structural bottom divider, thumbnail, wayfinding, readable title, quiet metadata, and inline stats. Keep Edit and the main workflow action visible; remaining review and destructive actions use accessible overflow. `Section` owns the flat heading row (strong text over a hairline rule) for details, forms, dashboards and Home, with sentence-case headings, explicit heading levels and a shared disclosure trigger. `Panel` is the bordered box, kept for focused flows (sign-in, consent, triage stops), repeated list items and callouts.

### Controls and suggestions

Default desktop buttons, non-form controls and form controls share 26px. Small buttons and menu items are tighter (24px). Phone interactive targets retain at least 44×44px. Primary buttons use ink; outlined, secondary, ghost, and destructive variants retain distinct treatments. Focus uses a visible ring without layout shift; invalid and disabled states remain distinct.

Every value choice is one `Picker`, dense like a menu, never like a form card. Record popups grow to 36rem or the field's width, bounded by the available viewport; fixed choices retain the field width (growing to at most 16rem for narrow fields). Lists have 4px padding and no row gap. Rows have a minimum height of 28px desktop and 44px on phones: one fixed 20px leading mark (the record's picture, else the option's tinted glyph, else a swatch — never two), a flexible wrapping name, aligned secondary/status and right-aligned mono data columns, and a reserved checkmark column. Missing metadata leaves its column empty. Enum subtitles retain the declared label and semantic color through `EnumPill`; figures are tinted only for a real condition. On phones metadata wraps beneath the name. Search-match and disabled reasons remain beneath identity; trees use quiet sentence-case group headings and indent. Opening a populated search picker reveals the selected row without reordering the roster, scrolling the page, moving input focus, or repeatedly resetting manual scrolling. Typing searches the full candidate scope. The closed field repeats the selected row's mark and, when it has room, its first chip. Segmented mode is the same picker inline for a handful of view modes or formats.

Record-option discovery follows the declaration's fixed, entity-backed or
relationship-scoped source. Growing rosters search the full eligible scope,
load the next page near the scroll boundary, and retain a keyboard-accessible
Load more action. Opening alone never drains a record roster. Fixed choices
and deliberately complete vocabularies search locally. Canonical entity marks
are shared across result rows, selected values and filter chips; counts occupy
the trailing mono column rather than becoming part of the name. Selected
records remain named and removable outside the current result page or search.
Searching, Loading more, no matches and failed reads are distinct. A failure
retains known rows, exposes its raw diagnostic and offers Retry; it never
claims no matches. Paging preserves input focus and manual scroll position.

Status, enum, category, and suggestion values share `Pill` geometry. Status values read their declared option stage: Needs you and Stuck carry attention surfaces; routine stages stay quiet. Category values use quiet matching tints. A value Cubby saved is the value's ordinary pill or text, and an empty suggestible cell is blank like any other; table cells and phone rows make no suggestion reads. When the editor of a suggest field opens on a saved record it reads Cubby's stored guess: the guess and its stored runner-up pin as the first "Cubby's guess" group, each with its percentage in the trailing mono column and an accessible name ending "Cubby's guess, 62% sure". The guess row is never selected and its check column stays empty; Enter with an empty search, or a click, picks it. Typing filters the pinned rows like any other. Picking the guess accepts it; picking another value is an ordinary edit, which the server records as the correction. With no guess the picker opens unchanged. Forms keep their live proposal under the same "Cubby's guess" label. On detail pages and inspectors, a Disagreement or needs-you proposal sits beneath its owning fact row with Use and Keep on desktop and phone alike. `AiProposalCard` remains for prose proposals and uses the same confidence and Accept wording. An answer the server already saved (a location's analyzed contents) reads Previous and Saved with one Done action; it never offers an acceptance it cannot make.

### Records, forms, and tables

List controls share the compiled list-field vocabulary. Columns lead with the
visibility checkbox and field label; the canonical entity mark follows the
right-aligned type label. Headers and record links retain leading marks. Group
and Sort choices lead with the canonical entity or type mark. Group selection
shows 1st, 2nd and 3rd explicitly; multivalue guidance explains whole-record
filtering. Column actions disclose field descriptions and unavailable operations.
Supported hidden fields remain available in Sort. The section action reads
"Exclude matching records" and explains its effect on every group; Collapse
closes only that section. Phone controls keep the base target size and grouped
list layout.

List money keeps whole-record totals separate from relationship-attributed
amounts. Compact footers and group rows show Seller spending and Unattributed
spending; a focusable information control opens contributor definitions,
coverage, plans and reimbursements. Unknown costs read as Unknown or partial
beside a known subtotal. Footer facts wrap on phones. Pivot's Measure control
offers the same declared metrics with signed values and distinct contributor
totals. Record counts still explain membership and overlap; money does not use
count percentages or count heat shading.

Pending Suggestion counts sit beside a record's identity as quiet, focusable
badges that open the shared record review in a popover. Record details host
that review as a section. Automatic decisions have their own RecordList and detail section, with
family and review-status pickers in the list’s compact control row, with a quiet count beside the page title, affected-record links, a readable decision and
Wrong. Unverified legacy applications say so beneath the decision; raw payloads
stay in an explicit Technical evidence disclosure. Family declarations choose
the actions and evidence; clients do not create another family review screen.

Rows are one line (22px) by default. An entity whose fields declare a subtitle slot offers a two-line row (54px) through Display › Rows: line 1 is the title and kind tag, line 2 the subtitle fields joined by " · " in muted `text-xs`, truncated, and a column drawn on line 2 hides so no fact appears twice. Embedded tables stay single, and a table inside a record's section draws no row quick command, which stays in its row menu. Column widths come from the column kind (progress, state, activity, money, date, text), never the entity, and no column leaves for width: a table wider than its pane scrolls sideways inside it, never painting past its card, with the identity pinned and "+N columns ›" at the end of the header row. An entity that declares a state field opens grouped by phase: Needs you, Active, then Recently finished, each header a role mark, a count and a hint, with empty groups drawn as nothing. Automatic children of one kind fold into a batch row whose label rolls up its members ("16 Email imports · 9 active, 5 queued, 2 done"), whose progress counts members and whose state is the worst member phase; batch and parent rows carry the same quick commands (pause, resume, retry, restart), and needs-you rows always show their primary command.

Entity declarations own names, domains, images, fields, view choices, relations, sections, and action availability. Generated route shells and `GenericEntityList`/`GenericEntityDetail` render them. An entity-specific page may supply a declared slot or necessary query adapter; it does not introduce its own page chrome. List workbenches use one compact desktop row: system-sans identity and a quiet count, search, `Filter`, a `Display` popover holding layout, sort, group and columns, then actions. Saved views follow as line tabs whose single underline travels between them; under a hub row they lead the tools row instead. Controls wrap when their content needs room; the title never steals the search input’s usable width. Inactive filters stay inside the disclosure. Active-filter chips appear beneath the band only when filters are active. Full filtered totals and suggestion status live in an always-visible footer as tall as a table row, with the sweep action in Actions; errors and diagnostics remain visible with their controls. A list with an active result filter whose membership is unknown or has unresolved records keeps that state and its Show unresolved / Show known matches control in the footer; a list with no result filter has no such concept and shows nothing. During tab, sort, filter and group changes totals keep their prior values dimmed, and "Unavailable" means a failed read. Phone identity and query tools get full-width rows; view and creation follow in the same reading and focus order. The filter/sort sheet remains. Filtered empty tables, phone rows, and cards share the same clear-filter recovery action. Every declared filter, column-hosted or not, lives in the Filters disclosure; a deep-linked scope shows as an active chip like any other filter. Card placeholders use a quiet entity symbol rather than a repeated decorative title. The external USDA catalog remains an external-reference exception.

A complete record uses a clear human identity, optional true media, compact metadata, declared facts, direct relationships, supporting evidence, and actions the entity can actually perform. Fact, workflow and relation sections follow the declaration’s authored section order, and a field a summary cell shows is not repeated in a later fact section. Fact groups and workflow sections use distinct headings so record navigation stays unambiguous. Detail titles and primary actions align on desktop. Available `detail.quickActions` render as header buttons, the first filled and the rest outlined, ahead of the primary verb and its menu, and `list.quickActions` lead each row menu. The declaration-owned summary cells feed the record's summary card and facts card: field cells lead the facts, and chart, report and record cells are summary lines that open the full cell. Direct links omit a redundant “Direct” caption, while indirect witnessed paths and coverage notes remain visible. Field, record and report references batch their covers through the shared display-image resolver, including transitive images; path intermediates use that same image context. Content determines height and wraps without a fixed-height clamp. Optional empty relationships disappear, while unknown, loading and failed values remain explicit. Scalar facts use the shared `Ledger` facts layout: semantic label/value rows, quiet horizontal rules, aligned values, and a separate right-aligned action rail. Labels have a bounded readable column rather than taking half the record width. Derived provenance uses the shared leading mark; decision and reset actions live in the value explanation. Read-only fact rows may be tighter than controls; phone links and actions keep their 44px target. Prose gets full-width space. Supporting metadata uses compact inline text. Summary lines carry no decorative fills or isolated zero counts. Sections keep declaration order, and the full gallery stays in the declared Images section. Section actions wrap at narrow widths, and overflow-enabled sections remain unclipped by their plane. The header uses only a small identity thumbnail; gallery and image-management controls stay in the declared media section. J/K record stepping adds no movement, and images never hover zoom. An inspector draws the record page's cards in one narrow column (`RecordDetailBody variant="inspector"`): the summary as one figure list, Needs you and quality, facts two to a row, the open section cards and the ledger lines, then Activity. Its compact header has a small cover, wrapping identity, Open record, and full Edit; it does not reserve a large image card. Ledger lines mount their section only once opened and remain mounted after. Inspectors retain detail click-to-edit behavior when hosted by a table. Portaled scalar editors keep their controls within both viewport axes, including during resize, and scroll when their content exceeds the available height. A row click inspects; a checkbox selects for batch work.

Detail summary cells use one column on phones, two at intermediate widths, and
four on wide pages, so the first row is the record's glance: the first four
declared cells. Keep fact labels beside their values and omit single-fact cells whose
value is absent; the complete facts remain below. Preview at most two linked
records, retain totals and destinations, and keep pill names on one line. Compact
spend plots are 40px high. Routine report explanation and longer previews expand
with Show more; warning, destructive and strong notes remain visible.
Later contextual cells fold under More context; field groups and alert reports
remain visible. Expanding context retains the complete linked evidence and facts.

A failing quality check and an accepted exception show their result beside the declared field or owning section; a satisfied check prints nothing there. The Needs you bar lists the failing ones, and "Quality N · M checks" at the foot of Properties lists every applicable check, satisfied included. A fact's filter and explanation controls show on hover or focus. No check takes a page-level heading on a record page: the display-image check lives in Images, scores print without decimals, and Needs you counts only real attention rows, never loading rows or diagnostic status lines. Absence reads as one muted "Not recorded" with Add on hover; named domain states stay. Satisfied labels describe the recorded fact positively; missing data, defects, accepted exceptions, and neutral coverage retain distinct meanings. A compact quality summary links to the owning result. Explanations expand beneath their row; weights, caps, and score arithmetic remain on demand. Contributions describe checks, not invented per-field point deltas. Ordinary supported field values edit directly while full Edit remains available for coordinated changes, including declared editor exceptions. A value's edit pencil sits right after the value; only a table cell overlays it on the value's trailing edge, so it reserves no column width. Inherited values display their effective value and retain an explicit way to return to inheritance. A conditionally hidden section cannot own an invisible quality result or a dead summary link; those checks need a visible fallback.

Full record details are one mounted sheet. The first non-empty declared section leads; other relations join Relations, `standalone` sections stay open under the lead, every other section is a line in Evidence, and Activity is last. Links scroll and focus their stable section targets; explicit jumps retain URL fragments and browser Back/Forward. The lead and standalone sections start open and fold to their heading line without losing a draft; Evidence lines start closed, and execution evidence mounts once opened. Existing pagination and Show more controls remain. Relations and sections with a known count of zero fold into one "Nothing recorded: …" line whose names unfold them; unknown and failed reads stay expanded and are never reported empty. List sections (relations, Connected records, photos, documents, sources) show their row count, 0 included, beside the heading; other sections show no number, and an empty one is announced as Empty to assistive tech only. Every generic entity detail includes one grouped Connected records section under Relations — every declared local relationship and inverse, including same-type links, joins curated multi-step routes in one group per target entity kind; each populated group shows its first three distinct records and a link to the complete view, while empty groups fold into one "No connections" line. Rows align a Via column with a short relationship explanation that expands to linked witnessed records and every distinct path. Tables, summaries and header context share the same path presentation. Equal labels for distinct records include their shortcodes — then Relationships, which on a detail page is the graph explorer alone: the record's own relations, similar products and physical connections already appear elsewhere, so it never lists them again. Loading and failed reads never count as empty. Drafts stay mounted. Navigation starts immediately; section jumps never smooth-scroll. Apple uses native Contents navigation; Run evidence and Connections use isolated hosted sheets. Related-record links return to native routes. The authentication and bridge contract lives in `apps/apple/DESIGN.md#hosted-workspaces`.

The generic record editor lays fields out like the Ledger facts it edits: a quiet label column beside each control, stacked below a 26rem form width (the phone sheet). Identity fields lead; the declaration's edit sections order the rest. A field shows an AI suggestion only when it can act on it; the form's one status line and its breakdown report agreements, declines, and below-bar picks. A direct reference does not repeat "Linked to" under its picker. A date clears with its own ×; a separate clear button appears only for a named state such as "Date unknown". An update dialog's subtitle names the record being edited. A form taller than the dialog scrolls between a fixed header and footer.

Read-only detail lists use `ui/records/ledger.tsx`: `Ledger`, `LedgerRow`, and `LedgerCell` share container-aware columns, separators, trailing alignment, and compact row geometry. Facts preserve `dl`/`dt`/`dd`; record rows preserve list semantics. The two structural variants are facts and records, with composed leading, primary, secondary, trailing, actions, and expanded-detail slots. Links, editable values, choices, commands, raw diagnostics, and image sizes remain with their existing renderers. Rows with photos or form controls put their evidence below identity instead of squeezing controls into a leftover column; the photo spans those lines. Labelled values are facts, never "·"-joined prose, and a record link is never followed by a "·" fact: `Facts` (`ui/records/facts.tsx`) writes a muted label and a foreground value, `layout="inline"` in rows and evidence and `layout="list"` for detail and inspector properties (headline figures use `KeyNumbers`), and a list whose rows share facts declares columns so each value sits under one quiet header label, wrapping to inline labels below 40rem; values wrap rather than clip. Read-only record lists use `ui/records/record-list.tsx` on that geometry: table-height rows with hairline rules and a muted trailing fact (time, score meter, hop count, writer and time), quiet sentence-case group headings with counts, a closing "+N more" row, one folded line for absent results, and loading, error and empty states that never read as each other. Activity record links use the available row width, with single-line desktop identities and an aligned shortcode column. Phones stack codes beneath naturally wrapping identities. Full identities remain available on hover and keyboard focus. Activity feeds batch-resolve display images for the loaded records. All record pills consume the shared canonical image context; the shared app provider batches mounted references that no collection already owns. Home’s Today tasks keep the task and project on separate lines beside a compact stacked due date. Its timeline variant draws Activity and entity timelines: a rail through action- or kind-colored dots, a heading per household day, and rows that print only their time. Entity timeline kind chips use member-facing labels: a declared-date kind reads as its field's label and its row does not repeat that label as detail. Lifecycle bars and markers carry their span, or date and kind, as accessible names, not only as hover text. Connected records, relation evidence, similar products and recommendations, relationship branches, physical connections, graph list rows, sources, report rows, Run attention rows, and Activity all render through it; RTable and charts keep their own layouts.

Every report `records` block draws as one ledger, and ordered stages (a pipeline, run progress) declare `timeline`, which adds a rail from the first mark to the last: one aligned line per row with its `state` mark or thumbnail, its title (the chip of the record it opens, when it opens one), any state other than done spelled out beside it, its badges, its result and evidence lines one under another, its figure and time, and commands. Each quiet line clips on a wide row with its whole text as a tooltip. A block's own commands follow its rows, as on native. The server folds a run of the same timed event into one row with a `×N` figure and each event's time and evidence in its detail, and the AI usage report groups calls by operation, model, transport and outcome under Charged, Standard and Savings figures, because a sweep repeats one call hundreds of times. A badge or line every row would repeat (a log's source, a call's transport) is a muted line, not a chip. States have distinct marks: done, warning and failed are filled condition dots, running is an ink dot with a slow pulse (a still halo under reduced motion), skipped is a hollow ring, and not reached a faint point — never a dashed ring, which reads as loading. Machine codes in evidence read in mono. Failures and warnings wrap in full. Row commands are quiet ghost buttons inside the row's height, links out carry an outbound arrow, and once any row has commands every row keeps that column so times share one right edge; on phone, commands sit under the text, aligned with it. A command that needs input opens beneath its own row rather than standing open. Timed rows that share a household day print only their time, with the day once in the block heading (or as the list's first line for an untitled block); rows spanning days print day and time; relative time is in the tooltip. Sources follow the same shape: the document and its shortcode, one line of the fields it supports (or the path it is related through), when it was seen, and its citations (field, variant, quote, when and by whom) behind a disclosure that starts open only for a lone source. A state mark sits on its row's first line.

Run phase progress shows known processed/total counts, percentage, remaining
units, and a qualified rate/ETA. Unknown totals use the dashed indeterminate
track; its dashes are static. Progress owns its activity animation separately
from intentionally static loading skeletons.

A step-ledger Run's detail (`features/run/run-detail.tsx`) never blends steps into one percentage. `RunStepStrip` draws one `ProgressMeter` segment per step, named by the step: done segments in the done-progress ink, running and waiting steps in the running colour, and unstarted or paused steps hollow. Steps sit on the RecordList timeline. Running is a pulsing ink dot and waiting the same dot held still (`RecordDot state="waiting"`). Each card states its purpose and input mode (Counted input, Provider estimate, Tally). Only count mode draws a meter, percentage, rate and ETA with the "Frozen at step start" boundary; waiting steps draw it paused and say "Rate paused"; an unstarted step reads "Not started" and "Counts its inputs when it starts". The moving step adds one "Speed set by …" line, the last page's time per phase (or "not measured"), value-first tallies (`KeyNumbers layout="tallies"`), wait reasons as a tone pill over the raw detail, and the "Where the items went" funnel.

Run detail leads with purpose and meaningful results, then specialized review tools in Work; the full record-facts roster belongs in Evidence. Photo groups keep their comparison editors and purchase findings their domain commands. Input targets render in an embedded `RTable` (Record, Status, Outcome / reason, Source) with search, status filters and the shared inspector; name links open source records and row clicks inspect evidence. Suggestion rows reuse the shared review actions and evidence. Needs attention is the initial view only for supported decisions; otherwise Results, where processing, skipped and blocked items stay discoverable. Refresh values in place, keep admitted row order and inspected items, hold arrivals behind Show new items, and keep resolved attention rows until the member refreshes. Photo batch approval uses ready items in the filtered view unless an explicit selection takes precedence, and shows that scope and its effects first.

Run figures and funnel rows drill into the decision ledger: the step's declared results family through a family presenter, with facets, search, J/K/Enter, `/` and Esc, stacked rows on phone and evidence in a `SidePanel`. Steps, Decisions and Diagnostics keep their declared anchors. Execution evidence follows Work; steps, progress reports, diagnostics, transcripts and usage start folded on web, and a direct jump opens its section. On web the system and agent log has no section of its own: the Run's Changes timeline merges its rows by time with its audit rows, each marked with its source (Run, Server or Mac log), a repeated event folded into one ×N row; a filtered timeline shows changes only. The thin live phase summary stays mounted to synchronize Run status. Completed Runs keep results and supported corrections or retries; completion is never a success claim for every item.

Background Work presents the complete backlog grouped by state and reason in a compact table, aligning work, counts, reasons, next opportunities and public targets. Phone rows stack the same cells and keep their actions visible. A ranked breakdown switches between Reason and Work, filters the same full-snapshot groups locally and keeps the snapshot total separate from the matching count. Unknown targets are summarized once per group. View items opens a paginated read of that group only when requested, including each item’s existing authorized actions. Expanded targets use a compact table: shared group details stay in the summary row, while differing details and opportunities get conditional columns. Complete single pages omit pagination. Schedule windows are edited in Pacific hours and minutes with an explicit daily-maintenance setting; saving checks the observed schedule version. A conflicting save retains the local draft and requires explicitly loading the newer saved settings before another save. Per-item Run now controls appear only with server-declared authority. Refresh is explicit and countdowns advance locally. Section headings carry counts; Refresh and the observation age sit in the page header; each target record appears once per group and unsampled items read as +N; one Pacific-times footnote ends the page.

The Work queue is a workbench across record types with a Summary / Pivot / Records picker, where layout is URL state; each layout sits in a white card on the page canvas. Summary is one "Work by reason" ledger card headed by the filtered total: one line per reason ranked by full-population work-item count, its share of the total and the earliest record day among its items (`summary.cells[].oldest`, a record's own day, not when the work arrived) as the digest, and the count as the figure. Enter or a click opens a reason in place: that reason's records as an embedded Records table within the current filters, read only once opened and unmounted when closed, with Open in Records. Pivot is `EntityPivot` over Reason × Type; both drill into Records without dropping scope. One record may have several work items and an item several reasons, so reason counts overlap while totals and Type margins count each item once. Incomplete-coverage notices stay above every layout.

- **Band and filters.** Line tabs (All, Review, Research, Waiting, Automatic) show each view's server total in mono and preset the View filter, beside any-of Type, Waiting for, Kind, Source, Reason and Vendor filters with is / is not, including Filter… in header menus. Type includes Problem; Reason choices use stable branch or Problem keys with declared labels. A gap row belongs to each failing check, labelled by its message, and excluding a check keeps unrelated work and complete explanations. Finding summaries stay in Record with Reason Finding.
- **Columns.** Image, Type, Record link, Quality count (unsortable), Vendor chip, sign-toned Amount, Reason, Waiting for (member avatars, Either or Unresolved with its explanation) and Details with one Review or Open. Next action, Kind, Date and Source are Columns-menu toggles. Filters, sort and Group by (Type, Waiting for, Next action, sectioned by the server) are URL state; the infinite pager loads on scroll. Reason is enriched after paging and stays unsortable.
- **Rows.** A click inspects the record (J/K, Enter opens it); Suggestion, Run and Problems rows open their own link, and Run titles link to the Problems overview. Checkboxes select record-backed work independently of the inspector; the floating selection bar offers only Copy codes (deduplicated source shortcodes) and Select all N matching. Aggregate Problems rows are not selectable.
- **On records.** A record's own rows appear on its detail page and inspector as a compact Work queue ledger (gap chips or reason, muted next action, Waiting for pill), absent when there is no work. Problems and Research saved views link into this projection without creating assignments.

The Suggestions workspace has Pending and Changes by Cubby line tabs. Pending
counts only actionable proposals; its Fields view lists Disagreements and
needs-you rows, reading "Cubby would pick X · 93% sure" against the current
value with Use X and Keep Y, and a Needs filter (Disagreement, Needs you,
Guess) that leaves guesses out by default. Changes by Cubby lists values
Cubby set on its own, newest first, under one heading per cause and day (New
records, Import, After records changed, Because you corrected a similar value,
Model update, You let Cubby decide; older rows by day): record, field, old → new, confidence in mono secondary ink, and
date, with Keep and "Wrong, clear it" named for the value and record. A
result line stays after either action. Mail and statement decisions keep
their summary, evidence and Report incorrect. Empty, it reads "Cubby hasn't
changed anything yet. Values it fills in on its own are listed here." Statement
review expansions use Source, Proposed result (Applied result in history), and
Evidence as flat, ruled sections. The result includes transaction and spending
relationships, existing/new vendor and alias, purchaser basis, explicit vendor
account state and recorded-spend effect. Draft changes replan on the server;
loading and raw errors never present the previous draft as the current result.
Provider category keeps one label with each named provider's observed value;
conflicting observations remain separate. Statement Rows browses all imported
observations by default and links into scoped Suggestions for reconciliation.
The family choice stays in a bounded horizontal scroll strip, and scope chips
sit beneath it. Impact chips lead with one caution-first label and count the
remaining labels as "+N".

The Problems overview is one `IndexedSections` page grouped Needs you,
Fixes automatically, Coverage & cues and Upkeep. Its headline reads inline
"N need you · M fix automatically · K coverage gaps", each figure the sum of
its group's contents counts, and the Fix button shows M. A section's count is
the true size of its detector keys, never its sampled rows. Rows render through
`RecordList`: each row leads with its record's cover (or the entity mark), its
name links the record with a hover preview, and its facts — including other
records it names, as chips — align into the section's columns, derived from the
rows' labels. A row with its own severity keeps a dot; a row whose title names
something other than its route's record keeps a plain title and an Open
button. Messages wrap, actions are ghost buttons on one line; a sampled section closes with "+N more" into its exact list,
and auto-fix sections preview three rows. "How it works" folds each query's
assembly; a stale input is one warning line in the section it affects. Checks
with nothing to report fold into one "N checks passing" line after the groups.

Specialist workflows such as photo review, import, calendar, Gantt, camera, reconciliation, and matrices keep their task-specific controls inside the shared frame. Preserve status wording and raw diagnostics where the product contract requires them.

Photo review shows item and label media together when both exist, without an empty
label tile for items that have no label. Show Unreadable when a retained label
completed analysis without readable text. Pending/failed/skipped analysis and skip
reasons stay explicit. Ready identity details remain folded; genuine concerns or
missing inventory destinations expand for attention. Run defaults collect storage
location once; an explicit batch apply shows Product and stock effects and does not
overwrite item exceptions. Do not repeat absence beside every form field; use
Not shown on label only where a field comparison needs it. Evidence compares
the current saved Product: comparison marks and name-derived values use saved
fields too, independently of pending Product changes. New-product comparisons
use the creation draft. Show loading and failed saved-record reads explicitly;
never substitute pending proposal values when saved evidence is unavailable. Label
identifier types and issuers; an unclassified printed code is evidence, never
an inferred model or external identifier based on which field is empty. Size
and colour comparisons derived from the Product name say so. Show selected
changes first, disclose unchanged fields, and name set/replace/clear outcomes.
Confirmation summarizes selected detail changes independently of adding photos.
Proposed text and expanded applied activity share the inline word diff: green
insertions, red struck-through deletions, and explicit before/after text for
assistive technology. Full review diffs wrap; compact incidental diffs truncate.

RTable owns interactive record work: virtualization, pinned and resizable columns, in-session layouts, filters, selection, clipboard, grouping, inline editing, and aggregate footers. Desktop data rows are 22px with 22px headers (`rowDensity`), and every cell holds one line; the base scale keeps 32px. Every cell has 8px side padding, so a long value never meets the next column's text; decorated cells render through `CellFrame`. A column is as narrow as its values: info, relation and resolution controls appear only on the hovered or focused row, over the cell's free edge, and reserve no width; a derived value reads muted, and cells carry no suggestion marks. Columns have no vertical rules; only horizontal row hairlines and the pinned-column boundary divide the grid. Counts, quantities and money in cells read right-aligned in mono at `text-xs` so a column aligns by digit, and their header and total end on the same edge; dates use tabular figures. An empty cell is blank; an editable one shows a faint Add… on row hover or focus, while N/A, loading, failed and unknown stay visible, and an unknown owner is a dashed avatar beside Unknown. Boolean No is blank and Yes a 12px check. A column bar is a 3px bar at the cell's foot. Quality scores remain numerically sortable but their pills start at the same padding as other categorical values. Table thumbnail frames match the row height and the image column reserves exactly that frame. The identity column pins beside selection and image, capped at 240px and yielding on narrow panes; the pinned boundary appears only while scrolled. Every table of records leads with its image column: the record's own image, else one borrowed through its declared relationships, else its entity icon; a row about another record (a Suggestion, a recipe line, a link candidate) shows that record's. RTable throws in development when a table has neither an image-role column nor a stated `withoutImages` reason, which only rows that are not records give (usage tallies, aggregates, nutrients, unmatched statement lines). EntityRefLink defaults to one neutral record pill: 18px high on desktop (22px on the base scale) with a 14px (18px) canonical image or record mark. Inside RTable, a normal enum value reads as a 6px dot and text, and only warning and destructive tones keep a filled pill; labels are never clipped. Sentence columns declare `prose` and fit their text up to 480px. The table name column opts into `bare`, which renders only linked text; other record-reference cells use the default pill, which rests flat (mark and name, no outline) and takes its outline on the hovered or focused row. Image resolution is batched by the owning collection and follows declared transitive relationships. Every entity uses the same slots; entity declarations supply the qualifier and fact rather than custom pill layouts. Option pills hold enum values only; a person or a record is never an option pill. The structural selection column is fixed at the row height; info controls use a 16px desktop footprint with a 10px glyph and preserve the coarse-pointer touch floor. Hover, inspected-current, and batch-selected states stay distinct, including pinned cells, and a selected inspected row shows both. A cell range takes an 8% link-blue surface inside one hairline perimeter, and the anchor cell an inset focus outline. Group bands differ from the row hover surface. Resizing shows a live 1px link guide; unpinned overflow fades at the scrolling edge, and the sticky header gains a hairline once rows pass beneath it. Overdue dates read in destructive ink with a 2px start edge rather than a filled cell. The totals strip meets the table directly; a portaled empty toolbar must not leave a separator or spacer behind. The shared table fits columns to rendered headers, aggregate footers, and a bounded sample of current values, within their declared limits. Fits remain stable while inspecting or editing, manual resizing wins, and no column grows past its kind's cap to fit one long value, and spare width goes only to the record's identity, up to 240px; the rest is a trailing gutter, so row rules reach the pane's edge and columns never stretch ([column widths](docs/web-ui.md#column-widths)). Header labels use their short form on one line, fitting their column up to 160px and truncating past it with the full label in the title; a count of one entity's records is headed by that entity's icon and "#", and a column of links to one entity carries that entity's icon in its header rather than on every row. A header's sort arrow takes width only while the column is sorted, and its source icon appears on hover or focus. A clipped single-line value spills over its neighbours at the same row height on hover or focus; the spill belongs to its source cell, so the pointer can travel across it to the copied explanation control, and presses on it reach the source cell. A popup opened from a cell's rail keeps that cell and row active until it closes, so crossing other cells on the way to it does not close it; codes (barcodes, order ids) keep their first and last four characters, and other long labels keep their tail. Record pills truncate in dense cells and wrap in prose. A pill has six slots in one order: mark, type, title, qualifier, one fact and state. The mark is the record's image or glyph, so a vendor is never also spelled in the title: a title that begins with its declared qualifier drops that prefix. The type is the mono shortcode prefix (EXP, PUR). The title leads in ink; the qualifier (a hierarchy path, or the shared part of a title) follows muted and truncates first. The fact is the entity's one declared money or date value, in mono behind a hairline, and never truncates; negative money reads in destructive ink. State appears only when abnormal: a deleted record is dashed with its last name struck, a reference to a merged-away record links to the survivor and leads with the struck old code and an arrow, and the page's own record is filled and is not a link. The pill never chooses its slots; the surface it sits in does (`RecordPillHost`). Prose and explanations show mark and title. Lists that mix record types add type, qualifier and fact. A table cell shows title and qualifier, because the column header names the type and facts have their own columns. A detail section whose rows are one kind of record draws its facts as ledger columns under the header that names them, with the type and the person the row is for as leading cells, no slot repeated in the pill, and the total as the ledger's closing row (`RecordTotal`). Anywhere else a pill shows the qualifier and fact its reference already carries. No pill starts its own read to fill a slot: a by-id reference and an Activity row, which hold only a code or a name, take both from the one batched title read they share per entity. Activity rows use the What changed line: record pill with its fact, action and fields with +N omitted, the writer avatar with client, device or non-web channel and a Run icon link, then the time; below a 32rem pane the writer and time wrap under the record. The full diff and provenance open from a row action, and timestamp or date values in a diff use the household date presets. A pill that shows a type or a fact holds one line and truncates its title. Quality scores drop "/100". Quality scores stay visible even at 100; complete records use muted numerals and retain their spoken status. Every RTable identity/name cell shows one line of name text, with no caption, subtitle, account pill, or other content underneath. Secondary facts belong in their own columns or review evidence; custom renderers follow the same rule. The native `list.titleSubtitle` setting has no effect on web tables. Shelf cards retain their declared subtitles. Record pills and enum pills have separate semantic owners; filter record choices reuse the noninteractive record-pill presentation. Dates and timestamps use one `DateDisplay`: full date/year and timestamp clock time followed by muted relative text outside tables; in tables, the day and compact distance share one line ("Oct 13 · 3 min ago"; months use "3 mo ago", and another year leads, "’25 · 1y ago"), and chip lists hold one line and count the rest as "+N"; secondary context is type hierarchy, never parentheses. A table view never becomes a stack of decorative cards on desktop. Phone rows use a semantic projection with a 44px minimum target: one truncated name line, one subtitle line, and one contained trailing value; further trailing values lead the subtitle.

The shared Columns control is a searchable, compact checklist with quiet group
headings and row hairlines. Checked means shown; hidden rows keep readable muted
text and a neutral fill. Explicitly hidden columns say Hidden; automatically folded
columns say Empty in these rows and can be revealed in place. Group checkboxes
show mixed visibility. Row menus hold keyboard movement and pinning actions;
pinning explains when it moves the whole group. Changes apply immediately and
Restore defaults uses the existing layout owner. Entity marks derive from the
manifest target in headers and column controls, including related previews;
header identity does not change record-cell imagery. Field types stay visible in
column and filter lists; exact supported operations are disclosed in the shared
focused filter editor from its capability metadata. Scalar types do not add glyphs
to ordinary table headers. Phone controls retain the shared touch-target floor.

Headers carry their label, with relation entity glyphs only, and drag sideways to reorder through the existing column-order owner. Each opens a column menu from a caret on hover or focus (the caret holds its own slot, leading on numeric columns, so it never covers the label or sort target): sort ascending or descending, Filter… on every filterable column (opening the shared focused filter editor with the table's draft and facets: in the filter bar's panel, or beside the header when the table has no toolbar), Clear filter while that column is filtered, Group by when the entity declares that grouping, pin, and hide. A filtered column shows an info-toned funnel beside its label. A column empty in every loaded row leaves the grid, in page lists and record tables alike, for one quiet "+N empty" menu that names and reveals them, unless the person sized, sorted, filtered or pinned it. `TableColumnCue` draws it beside "+N columns ›", which scrolls the pane: at the end of the header row, or in a heading that places the cue instead. Created and Updated stay hidden unless sorted. Right-clicking a row or cell opens that row's own action menu at the pointer; native editing and selection menus win, and touch keeps long-press. Its menu keeps the same hover caret and stays mounted as rows and visible columns change, so a live filter edit can continue through an empty result. Embedded relation tables take their declared section grouping and sort (Project Tasks group by Status, latest due first), omit the column that points back at the record they sit on, and may regroup or filter from a header for the visit. Their filters live in the table's own state, not the URL, so several relation tables share a record page; they show no chip row, only the header funnel. The server applies them through the relation's own list query and facets; a filtered-empty result keeps the table so the filter can be changed, and the section count and empty state still describe the unfiltered relation.

Tables expose a Group control only for declared grouping choices. Declared problem views tint their counts from the existing problem classification. Active-filter chips are 18px with 4px corners and 11px text; toolbar search and buttons are 26px. Headers, the Filters button and active chips open the same focused filter editor. All filters returns to its searchable field list. Record choices show the canonical identity pill with useful secondary facts below and counts separately; enums remain compact, while dates and numbers use typed bounds. Edits apply immediately through the existing shared draft and URL state. Filter sections use sentence-case labels, typed rows, inline boolean choices and a live count. Whole-table empty states use `EmptyState` page geometry. Initial desktop loading draws ten row-height skeletons under the actual columns. Group headers stick while their rows scroll, with totals under their money columns (the sum, then a muted mean) and the grouped column hidden. On desktop and tablet, a list with two groupable choices offers Pivot in Layout: the first Group by field makes rows, the second columns and a third collapsible sub-rows, drawn with `CrossTabTable` and the matrix chrome. Cells show the count with a Count / Row % / Col % / All % segmented choice, shaded on the shared heat scale against the chosen row, column or grid total (Count shades against the largest cell). Total column and row count each record once and a quiet note explains overlapping values. Columns order by total; beyond 12, a single-valued column field folds the rest into a "+N more" column that expands on click. No value sorts last as its own row or column. Headers sort the pivot only. Each cell is a button on one roving tab stop moved by arrow keys; an eligible cell opens the table filtered to it, and an ineligible one stays focusable with its reason. Phones keep the grouped list. A footer appears when a visible money column has numeric loaded values; it uses the server aggregate when present, otherwise labels loaded-row totals explicitly. A record's embedded table closes with one ruled 22px footer from two rows: the row count under the identity and sums in mono under the money columns additive for that record; a related record's lifetime or derived aggregate (a Product's expense total under a Purchase) prints none. The floating selection bar rises 8px in 180ms, keeps query controls visible, totals each visible loaded money column separately, and renders only the list's existing bulk actions, with its count, three primaries, a More overflow and Clear.

### Contact sheet

Every generic entity list offers Contact sheet in Display → Layout. It shares
Cards' list reader, grouping, search, filters, sorting, pagination and inspector.
Each record contributes only its resolved main image, in a fixed 32×32px square
with 1px gaps and no tile padding or captions. This explicitly requested contact
sheet density stays 32px on phones too; the other controls retain their normal
touch targets. Fit is the default and contains the complete image; Fill crops
it to cover the square. Hover and keyboard focus reveal the record name, and
activation opens the existing inspector. Modified link clicks retain normal
navigation. Image-less records leave no placeholder; the omission count explicitly
covers loaded records and updates as more pages arrive. Loading, errors, empty
results and the next-page sentinel retain the shared list lifecycle, even when
an entire loaded page has no images. Contact sheet and Fit/Fill are local to the
mounted screen, with no URL or saved-preference state.

### Data visualization

Data colors are independent of neutral interaction ink. The eight categorical
chart tokens use the existing blue, plum, teal, ochre, violet, terracotta, olive
and slate palette, with the shared tokens' dark values in dark appearance. The shared sequential heat scale
runs from paper to blue, switching to paper ink on its deepest two fills. Spend-strip
bars, comparison glyphs and the cash-flow net line use these same data roles;
negative spend retains its semantic negative tone. Labels, axes and grid lines
remain neutral, with counts and text preserving meaning without color.

Location browsing keeps a compact navigation outline beside a continuous,
scrollable gallery of the full filtered hierarchy. Sidebar names jump to mounted
location sections; scrolling the gallery highlights and reveals the current
location in the outline, like the entity-detail contents index. Outline disclosure
never hides gallery sections. Gallery indentation is 12px per level, capped at
36px so deep trees retain content width. Inventory contents are disclosed per
location on demand. Open record and inventory links retain their record
destinations; breadcrumbs jump through the hierarchy. Phones keep the same
continuous gallery with collapsible location navigation.
The page shell owns creation; the browser toolbar does not repeat New.
Search and type/contents filters retain matching locations and their ancestor
paths, rather than revealing every descendant of a matching name; Clear filters
remains available with no results. Clearing filters restores manual expansion.
`TreeOutline` owns shared keyboard traversal, focus, disclosure and geometry;
`LocationOutline` supplies location identity and inventory semantics. Desktop
outline rows are 28px with 12px indentation per level and quiet numeric rollups;
phone and coarse-pointer actions retain a 44px minimum target. Roots initially
expand one level. Collapsed branches unmount their descendants, and frequent
tree navigation and disclosure have no movement animation. Other disclosures
rotate their chevron and fade their body over 120ms, without animating height.

Share the visual grammar, never the domain arithmetic. Statistical charts (ranked bars, donuts, spend trends) use `ui/charts/kit.tsx` (`RankedBarBreakdown`, `CategoryDonut`, `SpendTrend`) with `lib/nivo-theme.ts`, `ChartTooltip`, and `Visualization`: one implementation of ranking, sizing, empty state, tooltip, keyboard-safe click, no-motion policy, and screen-reader summary. Nivo owns tooltip placement through `ChartTooltip`.

- **Money stays server-owned.** Filtered SQL aggregates preserve `SUM(Expense.cost)`, credits, null-date treatment, and principal spend versus adjustments. Signed monthly and ranked net bars keep refunds below zero; positive-only donut arcs show a true-net center; the trade x cost-type matrix is the corrective detail for negative nets that stacked bars cannot show.
- **Bucket labels carry record emoji.** A category or project bucket leads its label with the record's emoji in tables, legends, tooltips, axis and node labels; screen-reader summaries keep the plain name. In a table column, a bucket without one keeps the mark's width so labels stay aligned.
- **Money reads to the cent.** Totals, summary strips, tooltips, matrix cells and screen-reader summaries format with cents so they reconcile against statements. Only axis ticks and labels painted inside a bar or arc may round to whole dollars.
- **Specialized renderers stay specialized** when the semantics differ: dependency graphs (directed edges, worker layout, transitive reduction, cycle checks), Gantt (date geometry, drag, dependencies), calendar heatmaps, nutrition bars (uncertain ranges), the recipe cost treemap, the unit-mapping graph, the ingredient network, the entity reference graph (a schema overview, not record traversal), location hierarchy views, product-category donut (count and drill-navigation), task status board, and operational layouts (calendar grid, task board, project tree). They may reuse `visualization.tsx` presentation and shared pivot helpers, not force-fit into the chart kit.
- **Graph workspace.** `/connections`, `/graph`, and detail-page relationship maps share `relationships/graph-explorer.tsx` (React Flow, incremental worker placement, viewport culling, retained camera). Compact 224px map nodes carry a 40px cover, identity, and two curated facts; selection opens the full eight-fact inspector. The inspector and minimap start closed. Many-record relationships are counted branch buttons, and only direct singleton relationships open automatically. Descendants and siblings stay hidden until their branch is expanded; Show wider network explicitly reveals the loaded branches, including siblings. Loading a record never grants visible expansion intent. The entity's preview roster owns the facts; canonical selected-field list readers supply prices, recorded spend, quantities, and progress in batches by entity kind. Never invent a card-specific money calculation. The focus sits at the center, relationship branches radiate around it, and descendants fan outward in their parent's direction. Existing positions and camera stay put during expansion. Fit focus frames the first ring at a minimum 85% zoom; manual zoom stops at 85%, and Collapse all returns to relationship summaries. Maps start at one link; deeper traversal and distant path search remain explicit. Fit map, a collapsible inspector, and a linked paths list support different densities. Direction arrows and relationship labels retain canonical edge ownership even when a path traverses backward. Selection inspects loaded facts; branch expansion is explicit; pages reveal 12 records at a time; one map holds at most 500 records and 1,000 connections. The depth picker supports one through four links without increasing those budgets. Destination-path search keeps its server bounds. `/connections` without a record offers a starting-record picker; existing view-specific URLs retain their connected-records table and offer the map. Recipe and work dependency views keep their own layout and adapters above the generic relationship read.
- **Connection context.** Detail headers and the connections workspace surface up to four populated curated connected views, with linked targets and expandable witnessed paths. A shared vendor or location is not purchase intent. Product purchase-project context follows the product's own Expenses to their assigned Projects; a mixed order must not assign a sibling line's Project to this Product. Multiple targets remain visible with the total count. Suggestions stay in their explicit review surface in the inspector and never become recorded graph edges before acceptance. Swift uses this same workspace directly on the global graph route and in a scoped full-screen presentation from record details.
- **Visualization presentation** uses `ui/visualizations/visualization.tsx`: explicit loading, empty, error and ready states. Initial errors show raw diagnostics and Retry. A ready state may carry an inline refresh error; the renderer stays mounted through failure and retry so camera, focus and selection survive. `visualizationState` reads only the current query's data/error; neither it nor the frame caches data. Query keys own entity/record/filter/date/order/page scope, and owners must not use previous-scope placeholder data. The component that owns the query (including expense analytics, entity timelines and location trees) supplies lifecycle state and Retry; a ready-only outer frame cannot substitute for query error handling. Hydration-gated owners keep loading visible until hydration completes. Optional portfolio Analytics retains its enabled query and lazy renderer gate.
- **Every chart** offers an accessible text alternative or summary, distinct loading, error, and empty states, and lazy-loads its renderer.
- **Hierarchy and network charts** use Nivo through the browser-only renderer boundary; application code does not import D3 directly. Network layout settles before rendering, with animation disabled. Trees use a scrollable viewport and linked labels. Expandable text lists expose ingredient pairs and their recipes, recipe row costs (with unpriced rows excluded from tile areas), and directed/self-referencing schema relationships. Unit graphs distinguish built-in conversion bridges with dashed links.

### Interaction and accessibility

- One leading action per region; secondary actions are nearby and destructive actions are unmistakable. Primary controls use the primary blue and white text. Status chips use text or icons as well as color.
- Search, filters, current row, batch selection, and inspector opening remain independent. Keep focus, hover, active, loading, empty, error, offline, and disabled states distinct.
- Keyboard and screen-reader users can reach the same navigation and actions. Focus is visible without layout shift. Phone targets are at least 44×44px. Text and panels reflow without horizontal page overflow.
- Form labels connect to their input controls; placeholders provide examples and never substitute for the field's accessible name. Adjacent Tags and Collections inputs retain distinct names.
- Validate the real desktop and phone flows after styling. Use synthetic records in tests, previews, screenshots, and engineering text.

## Do's and Don'ts

### Do:

- **Do** fold a section's unrecorded fields into one expandable line, and show a fact once: every singular fact reads in the record's Properties, never in a section.
- **Do** draw state with `StateBadge`, progress with `ProgressMeter` and kind with `KindTag`; no entity gets its own copy.
- **Do** preserve continuous section navigation, mounted drafts, and URL history.
- **Do** use shared page, heading, ledger, table, and control primitives.
- **Do** keep Edit and the main workflow visible and overflow actions keyboard accessible.

### Don't:

- **Don't** restore the global desktop header, rounded detail title card, or duplicate Overview gallery.
- **Don't** wrap resting sections in cards. A detail page has no tabs: its bands are always mounted and deep-linked.
- **Don't** make desktop table rows taller than 22px (54px in two-line mode) or put a second line in an RTable cell outside two-line mode.
- **Don't** use decorative cards, invented metrics, or unrelated placeholder illustrations to fill space.
- **Don't** trade readable text, visible focus, or phone touch targets for density.

### Decision steps

`DecisionSteps` is the interactive RecordList timeline, using RecordRow expanded detail and actions. Done uses a filled positive dot, blocked a faint point, not needed a hollow ring, and needs input a citron attention mark, never warning. Answered rows keep their summary inline and a quiet change disclosure: 28px on desktop, 44px phone targets. Only the open body is visible; hidden bodies stay mounted to preserve drafts and suggestion receipts. Opening a body moves focus into it. Optional 112px evidence media spans the rows on desktop and precedes them on phone. Callers supply steps and bodies; the component owns only disclosure.

### Photo inventory review

Photo review is an Operate workbench: a compact item list beside one selected
editor on desktop, stacked on narrow screens. Selection checkboxes belong to
batch approval; opening an item is independent. Arrow keys or J/K move between
item buttons, and visited editors remain mounted to preserve drafts.
The editor exposes Product details and the inventory decision directly, without
completed-step disclosures. Whole-item photos lead a compact gallery; label
photos stay adjacent and open the shared full-scene viewer. Raw label text,
descriptions and Claims live in the evidence disclosure beside those photos.
The run-wide Photos processing table is also disclosed, keeping repeated raw
analysis out of the review workspace.
Resolved brands use shared entity links in the item list, selected field and evidence;
new-brand proposals remain text until approval creates the record. Brand links in
the list sit outside the item-selection button. Brand evidence names the source-photo count, distinguishes existing-brand
selection from proposed brand creation, and records rejection in the proposal.
Evidence-matched bulk brand edits preview their exact new, unbranded Products;
member-reviewed groups, explicit choices and rejections remain untouched. Existing Product changes retain
Current/Proposed comparison and only selected fields apply.
Proposal saves never imply applied records. Individual and ready-item batch
approval show the Product and stock outcome; unresolved identity/grouping or
required destination decisions remain visible. Optional missing metadata carries
no false completion mark and does not block approval.
The review status line names the action that ran: a refused save keeps "Changes
were not saved", a refused approval or discard reads "Decision was not
applied", and pending approval counts the items actually approving.

### Derived values

`ui/derived` holds the entity-independent value marks and stacks;
`entity/fields/explanation` holds the Why this value popover, which reuses entity
links, evidence and existing mutation actions. Own values carry no mark.
Inherited values have a muted leading ↳ in a 12px slot. A value Cubby set
carries no mark. A value Cubby has not published reads Waiting for Cubby,
and a published value whose inputs changed adds out of date; otherwise the
field's normal dash. Marks preserve
the table row height.

Why this value is the field scope of the machinery panel in one
viewport-bounded popover: a vertical chain in precedence order (Set here, From
{source}, Worked out by Cubby, Waiting for {input} from {actor}), with a filled
deciding level, muted skipped levels and each row's status as a visible word.
The chain's rows are the same while the explanation loads, fails or is
loaded; the row's envelope fills the deciding level first. An own level says
"Set by {you / name}" or "Set to none by {actor}". The one reset action is Let
Cubby decide, with its exact preview; for an entity with machinery it records
a release, and "Wrong, clear it" records a veto. A
suggest field's choice level carries one 12px secondary-ink origin line: "Set
by Cubby · Nov 3 · 91% sure" with Keep and "Wrong, clear it"; "Set by Cubby ·
Nov 3 · kept by you Nov 5"; "Set by you", a member's name, an agent's name or
"an import", with Let Cubby decide when Cubby may decide the field; "Set here"
without an audit trail; and for an empty field "Not set. Cubby's guess is X,
62% sure. It saves on its own at 85%." After an action the result stays in a
status line rendered before it changes. Set,
Let Cubby decide, Accept and Reject belong to the affected level. Detail proposals
retain inline Accept. Pending suggestion evidence and review actions remain available
while the explanation query loads or fails; their enabled state follows the
current suggestion. Forms place inheritance and explicit None controls inside
Why this value. Structured resolution evidence renders the resolved rollup once,
using the same linked labels and inherited markers as ordinary field values;
contributor summaries retain their individual values. Wire reference keys stay
in technical details. Empty chains render their footer once,
and allocated results retain their Mixed or Allocated label. An allocated
result without a scalar value reads Allocated rather than Not set; its shares
remain the source of project amounts. Quality checks and their exception controls share this
explanation. Quality cards keep the explanation trigger available beside missing or failed results. Interpretations retain their readable result, caveats and next steps.
Unknown computation times and causes remain unknown. A queue position and
ETA appear only where the machinery read supplies them, in the stage line and
the panel, and only when the actor is a queue or time; with too little
history the panel says ETA unknown. No value shows a percentage or remaining
count.

Display image sources are read-only strips in precedence order, with a linked
source header and the chosen cover outlined. Header and table thumbnails open
the chain; the Images section also renders it. Both read the record-level
`fieldExplanation.imageChain` query and preserve its precedence order.

Progress is drawn by `ProgressMeter` from a `ProgressValue`; see Custom-built signature components. Run detail and Run Work cells show the current phase's known processed/total counts; unknown totals draw the dashed indeterminate track. Client synchronization remains separate from execution progress.

### Machinery panel

One way to see what is happening to any record: each level answers one
question, and a fact appears only at the highest level whose question it
answers. A list row says the stage, who acts next and the first gap in six
words or fewer. The detail header says why and what to do in three lines.
Pending work without a computed gap shows its stage and counts; the no-gap
completion sentence appears only when the stage is Done.
The panel (`MachineryPanel`, one disclosure away from the count line) holds
everything: every gap with its actions, queue position and ETA (or ETA
unknown), attempts and next try; then every input in the order the reconciler
used it, evidence linked by shortcode, answers with model, tier, cost, input
hash and raw error under a Raw disclosure with Copy, decisions with channel,
kind and what superseded them; then drift with its exact difference, ask
count, estimated cost, Approve and Approve every change like this. A capped
collection says "Showing 50 of 120". An unknown paid call says Cubby will not
send it again on its own and offers the gap's actions. Row status is a word
(Used, Skipped, Gap, Blocked, Failed) beside the SourceStack mark; the mark
never carries meaning alone. Empty, the panel says Cubby has recorded no work
on this yet; a failed read keeps the raw error and Retry.

### Machinery in lists and Runs

Every list reads its machinery summary in one scaffold batch, beside the page’s other bindings. The Stage column states the stage, next actor and at most six words of the first gap. Gap reveals the full label; Actor, Attempts, Cost and ETA are optional columns. Stage and Actor filter and sort through the declared kernel SQL projections. ETA is shown only for queued or timed work.

A Run’s diagnostics show the scopes, asks and passes carrying its runId, grouped by stage, with counts and total ask cost. Each row discloses its complete stored diagnostics, including attempts and raw errors. The workspace retains Sweep decisions and photo review. Passes also appear in the record machinery panel. Audit disclosures show the apply’s scope, reconciler version and inputs on Changes by Cubby and entity timelines.

### Activity and evaluation progress

Run Evaluation progress uses `ProgressMeter` for Records checked and
Evaluations settled. Paused and stopped Runs retain their counts
with a paused meter and suppress historical rates and remaining-time estimates.
Cancelled evaluations stay in the population denominator and appear in the
facts and record-kind table. Activity and Evaluation reads age on the shared
display clock independently of refetching: after three polling intervals,
cached observations show their measurement age and suppress live indicators,
pace and ETA. The minute display clock also refreshes on focus and wake.

Project attention uses one quiet shared completeness notice in its dashboard, Problems and Work surfaces, with singular-aware project counts and known-findings wording. Saved-view count pills contain numbers only; incomplete membership is explained in the tab title and the list footer.

### Work page

Work is a hub; its Overview tab is one flat screen with no stat tiles or intro;
its behavior is in [web UI contracts](docs/web-ui.md#work-page). The health line is one
sentence in secondary ink with the automatic-work control beside it. Needs you
comes first as ledger lines grouped by cause. Each line shows the reconciler, gap kind, hold kind, oldest date and record count.
Each line opens in place and pages through its own records. Stuck
work lines are flat with hairlines, one per kind; diagnostics sit in a muted
panel. Record machinery discloses attempts, next availability, duration, last reconciliation
and raw errors beside the affected evidence. Queue by kind counts due, running
and waiting work in a content-sized table with right-aligned tabular figures and
the oldest waiting date, with a magnitude bar under Waiting; per-item Retry lives under Stuck work. Queue reason lines draw their share of all matching work as a bar under the digest, and a reason's records hide columns that are empty or the same on every loaded row. Needs you's
group list and record reads has loading, raw error with Retry, and an inline `Nothing needs you.`
empty state. Citron is never a warning: the sidebar Work row and collapsed rail
use a static warning glyph or dot only for stuck or stale work, and healthy work
shows nothing.

Changes by Cubby reads audit provenance and offers entity-kind filtering alongside
record scoping. A current automatic field value offers Keep and Wrong, clear it;
these append independent Decisions and refuse a value changed since the displayed
audit entry. Worker diagnostics on Run, Image and Location disclose the existing
scope, Ask and Pass facts, with unknown durations stated explicitly.
