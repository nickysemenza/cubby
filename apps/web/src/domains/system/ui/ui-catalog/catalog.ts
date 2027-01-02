/**
 * The `/system/ui` registry: every non-test `apps/web/src/ui/**\/*.tsx` file is
 * either drawn by a specimen (`files`) or named in `NON_VISUAL_UI_FILES` with
 * the reason it has nothing to draw. `catalog-completeness.unit.test.ts`
 * holds the registry to the folder, so a new `ui/` file fails CI until it is
 * catalogued. Paths are relative to `apps/web/src`.
 *
 * This module stays data-only: the completeness test and the route's search
 * schema read it without loading any component.
 */

import { UI_CATALOG_LAYER_IDS, type UiCatalogLayer } from "./layers";

export type { UiCatalogLayer };

interface UiCatalogLayerMeta {
  readonly label: string;
  readonly blurb: string;
}

const UI_CATALOG_LAYER_META = {
  examples: {
    label: "Examples",
    blurb: "Edit a task or inspect a receipt import using sample data.",
  },
  tokens: {
    label: "Tokens & type",
    blurb:
      "Surfaces, colour roles, radii, spacing, type and motion from tokens.json.",
  },
  primitives: {
    label: "Primitives",
    blurb: "Base UI behaviour with Cubby's own skins, from ui/primitives.",
  },
  surfaces: {
    label: "Surfaces",
    blurb: "Sheets, overlays, page chrome and layout, from ui/surfaces.",
  },
  "data-ink": {
    label: "Data ink",
    blurb:
      "The entity table, charts, money, dates and trees, from ui/data-ink.",
  },
  machinery: {
    label: "Machinery",
    blurb: "Proposals, provenance, lifecycle and scoring, from ui/machinery.",
  },
  domain: {
    label: "Domain",
    blurb:
      "Record pills, state badges, lists, facts and media, from ui/domain.",
  },
  forms: {
    label: "Forms",
    blurb:
      "Fields, pickers, number and date inputs and file drop, from ui/forms.",
  },
  "entity-chrome": {
    label: "Entity chrome",
    blurb:
      "Record links, covers, navigation, totals, proposals and Needs You from ~/entity.",
  },
  "domain-widgets": {
    label: "Domain widgets",
    blurb:
      "Today, Calendar, Money, Meals, Recipes, Garden, analytics, Runs, Search and Sources surfaces from domains/*/ui.",
  },
} as const satisfies Record<UiCatalogLayer, UiCatalogLayerMeta>;

export const UI_CATALOG_LAYERS: readonly {
  readonly id: UiCatalogLayer;
  readonly label: string;
  readonly blurb: string;
}[] = UI_CATALOG_LAYER_IDS.map((id) => ({
  id,
  ...UI_CATALOG_LAYER_META[id],
}));

export interface UiSpecimenMeta {
  readonly id: UiSpecimenId;
  readonly layer: UiCatalogLayer;
  readonly title: string;
  /** Every `ui/` file this specimen draws; empty for tokens, entity chrome and domain widgets. */
  readonly files: readonly string[];
  /** Non-`ui/` source files drawn by entity chrome and domain widget specimens. */
  readonly sourceFiles?: readonly string[];
  /** An overlay: the card shows a static chrome preview and a live trigger. */
  readonly overlay?: boolean;
  /** Small specimen that packs cleanly into the two-column catalog grid. */
  readonly compact?: boolean;
  /** One line on how to read the specimen, or a caveat. */
  readonly note?: string;
}

type SpecimenExtras = {
  readonly files?: readonly string[];
  readonly sourceFiles?: readonly string[];
  readonly overlay?: true;
  readonly compact?: true;
  readonly note?: string;
};

/**
 * Compact specimen spec: a bare `id` derives PascalCase title and `ui/<layer>/<id>.tsx`;
 * tuples override title and/or `{ files, overlay, note }`.
 */
type SpecimenSpec =
  | string
  | readonly [id: string, title: string | undefined, extra?: SpecimenExtras];

const SPECIMEN_SPECS = {
  examples: [
    [
      "workflows",
      "Tasks, receipt import, agent trace, feedback and activity",
      { files: [] },
    ],
  ],
  tokens: [
    ["workbench-preview", "Full-screen composition preview"],
    ["surface-ladder", "Surface ladder"],
    ["contrast", "Contrast matrix"],
    ["color-roles", "Colour roles"],
    ["radii", "Radii and concentric nesting", { compact: true }],
    ["spacing", "Spacing scale", { compact: true }],
    ["typography", "Type scale", { compact: true }],
    ["motion", "Motion tokens", { compact: true }],
  ],
  primitives: [
    "button",
    ["badge", "Badge, ActionChip and ActionGlyph"],
    ["pill", undefined, { compact: true }],
    ["enum-pill", "EnumPill and BooleanValue"],
    "alert",
    ["avatar", undefined, { compact: true }],
    ["breadcrumb", undefined, { compact: true }],
    ["tabs", "Tabs (counted)", { compact: true }],
    ["toggle-group", "Toggle and ToggleGroup", { compact: true }],
    ["switch", undefined, { compact: true }],
    ["checkbox", undefined, { compact: true }],
    ["label", undefined, { compact: true }],
    ["input", undefined, { compact: true }],
    ["textarea", undefined, { compact: true }],
    "field",
    ["kbd", "Kbd and KeyHint", { compact: true }],
    ["eyebrow", undefined, { compact: true }],
    ["description", undefined, { compact: true }],
    ["status-text", undefined, { compact: true }],
    ["none-value", undefined, { compact: true }],
    ["highlight-match", undefined, { compact: true }],
    ["inline-text-diff", undefined, { compact: true }],
    ["external-link", "External links", { compact: true }],
    ["separator", undefined, { compact: true }],
    [
      "table",
      "Table and SortableHead",
      {
        files: ["ui/primitives/table.tsx", "ui/primitives/sortable-head.tsx"],
      },
    ],
    ["code-block", "CodeBlock and PayloadBlock"],
    "json-renderer",
    "trace",
    ["format-amount", "Measure unit icons", { compact: true }],
    ["spinner", undefined, { compact: true }],
    ["skeleton", undefined, { compact: true }],
    ["loading-line", undefined, { compact: true }],
    ["loading-skeletons", "Loading skeletons"],
    ["progress-meter", undefined, { compact: true }],
    "empty-state",
    [
      "error-display",
      "InlineLoadFailure, LoadFailureView and ActionFailureNotice",
    ],
    [
      "error-details",
      undefined,
      {
        files: [
          "ui/primitives/error-details.tsx",
          "ui/primitives/error-toast.tsx",
        ],
      },
    ],
    ["route-error", "RouteErrorComponent"],
    ["route-not-found", undefined, { compact: true }],
    [
      "background-refresh-status",
      "BackgroundRefreshStatus and QueryRefreshStatus",
      {
        compact: true,
        note: "Refresh starts a synthetic sidebar query.",
      },
    ],
    [
      "query-section",
      undefined,
      {
        compact: true,
        note: "A child that never resolves, so the section holds its fallback.",
      },
    ],
    [
      "toaster",
      "Toaster (Sonner)",
      {
        files: ["ui/primitives/sonner.tsx"],
        compact: true,
        note: "A catalog-scoped Toaster; the buttons raise toasts into it.",
      },
    ],
    ["tooltip", "Tooltip and LazyTooltip", { overlay: true }],
    ["popover", "Popover, LazyPopover and HoverCard", { overlay: true }],
    ["dropdown-menu", undefined, { overlay: true }],
    ["dialog", undefined, { overlay: true }],
    ["sheet", undefined, { overlay: true }],
    ["command", "CommandDialog", { overlay: true }],
    [
      "error-details-dialog",
      "ErrorDetailsDialogHost",
      {
        overlay: true,
        note: "The trigger opens the host mounted once at the app root.",
      },
    ],
  ],
  surfaces: [
    "panel",
    "section",
    "section-frame",
    ["disclosure", undefined, { compact: true }],
    ["stack", undefined, { compact: true }],
    ["row", undefined, { compact: true }],
    ["grid", undefined, { compact: true }],
    "toolbar",
    ["page-header", "PageHeader and PageWrapper"],
    ["prev-next-buttons", undefined, { compact: true }],
    [
      "more-menu-trigger",
      "MoreMenuTrigger and LazyMoreMenu",
      { compact: true },
    ],
    [
      "user-avatar-dropdown",
      undefined,
      {
        compact: true,
        note: "The account menu uses sample data and shows the selected action here.",
      },
    ],
    ["overlay", "Overlay and NestedSheet", { overlay: true }],
    ["confirm-dialog", undefined, { overlay: true }],
    ["bulk-action-dialog", undefined, { overlay: true }],
    ["peek-popover", undefined, { overlay: true }],
    "filter-sidebar",
    "side-panel",
    ["floating-inspector", undefined, { overlay: true }],
    "panel-drill",
  ],
  "data-ink": [
    [
      "entity-table",
      "Entity table engine (RTable)",
      {
        files: [
          "ui/data-ink/table/virtual-body.tsx",
          "ui/data-ink/table/use-local-grouping.tsx",
          "ui/data-ink/table/cell-frame.tsx",
        ],
        note: "A local table through the real list engine. Switch density in the sandbox bar.",
      },
    ],
    [
      "data-table-pagination",
      undefined,
      { files: ["ui/data-ink/table/data-table-pagination.tsx"] },
    ],
    [
      "data-table-view-options",
      "ColumnVisibilityList",
      { files: ["ui/data-ink/table/data-table-view-options.tsx"] },
    ],
    [
      "column-presentation",
      "Column type marks",
      { files: ["ui/data-ink/table/column-presentation.tsx"] },
    ],
    [
      "section-header",
      undefined,
      { files: ["ui/data-ink/table/section-header.tsx"] },
    ],
    [
      "static-table",
      undefined,
      {
        files: [
          "ui/data-ink/table/static-table.tsx",
          "ui/data-ink/table/columns.tsx",
        ],
      },
    ],
    [
      "cell-visual",
      "CellBar and CellMagnitudeBar",
      { files: ["ui/data-ink/table/visuals/cell-visual.tsx"] },
    ],
    [
      "cell-edit-trigger",
      undefined,
      { files: ["ui/data-ink/table/cell-edit-trigger.tsx"] },
    ],
    [
      "cell-editor-overlay",
      undefined,
      {
        files: [
          "ui/data-ink/table/cell-editor-overlay.tsx",
          "ui/data-ink/table/cell-conflict-review.tsx",
        ],
      },
    ],
    [
      "table-cell-workbench",
      undefined,
      { files: ["ui/data-ink/table/table-cell-workbench.tsx"] },
    ],
    [
      "bulk-action-bar",
      undefined,
      { files: ["ui/data-ink/table/bulk/bulk-action-bar.tsx"] },
    ],
    ["filter-bar", undefined, { files: ["ui/data-ink/table/filter-bar.tsx"] }],
    [
      "indexed-sections",
      undefined,
      { files: ["ui/data-ink/table/indexed-sections.tsx"] },
    ],
    ["chart-card", "ChartCard, ChartRows and ChartSwatch"],
    ["chart-kit", "Chart kit", { files: ["ui/data-ink/kit.tsx"] }],
    ["waffle-chart", "WaffleChart (10×10 unit grid)", { compact: true }],
    ["sunburst-chart", "SunburstChart (a tree that zooms)"],
    [
      "echarts",
      "Apache ECharts and ChartSkeleton",
      {
        files: [
          "ui/data-ink/echarts.tsx",
          "ui/data-ink/echarts-client.tsx",
          "ui/data-ink/period-chart.tsx",
          "ui/data-ink/chart-range.tsx",
          "ui/data-ink/chart-skeleton.tsx",
        ],
      },
    ],
    [
      "chart-comparisons",
      "Waterfall, slope charts and LiveReadout",
      {
        files: [
          "ui/data-ink/waterfall-chart.tsx",
          "ui/data-ink/slope-chart.tsx",
          "ui/data-ink/scrub-range.tsx",
          "ui/data-ink/live-readout.tsx",
        ],
      },
    ],
    "activity-calendar-card",
    ["liveline-chart", "Live telemetry"],
    ["visualization", "Visualization states"],
    [
      "spark-bars",
      "Period bars, sparklines, inline spark & range-pill cells",
      {
        files: [
          "ui/data-ink/spark-echarts.tsx",
          "ui/data-ink/inline-spark-cell.tsx",
          "ui/data-ink/range-pill-cell.tsx",
        ],
      },
    ],
    "meter-bar",
    "allocation-bar",
    "nutrition-bars",
    [
      "hierarchical-sheet",
      "Hierarchical sheet",
      {
        files: ["ui/data-ink/matrix/hierarchical-sheet.tsx"],
        note: "Expandable tree-spreadsheet with inline detail drawers.",
      },
    ],
    [
      "relational-matrix",
      "Relational matrix & slice panel",
      {
        files: [
          "ui/data-ink/matrix/relational-matrix.tsx",
          "ui/data-ink/matrix/matrix-slice-panel.tsx",
        ],
        note: "Collapsible tree rows against grouped or flat columns with semantic cell tones and docked slice inspection.",
      },
    ],
    [
      "dependency-graph",
      "Dependency graph",
      {
        files: [
          "ui/data-ink/dependency-graph-viewer.tsx",
          "ui/data-ink/dependency-graph-canvas.tsx",
          "ui/data-ink/graph-flow-primitives.tsx",
        ],
      },
    ],
    [
      "network-chart",
      "Network chart",
      {
        files: [
          "ui/data-ink/network-chart.tsx",
          "ui/data-ink/network-flow-canvas.tsx",
        ],
      },
    ],
    "tree-outline",
    [
      "tree-node-cell",
      undefined,
      { files: ["ui/data-ink/table/tree-node-cell.tsx"] },
    ],
    "tree-status-row",
    [
      "currency-value",
      "CurrencyValue, CurrencyTooltip and SourceMoneySubtext",
      { compact: true },
    ],
    ["ai-cost", undefined, { compact: true }],
    ["dual-cost-display", undefined, { compact: true }],
    ["quantity-display", undefined, { compact: true }],
    ["scalar-value", "Scalar values", { compact: true }],
    ["stacked-value", undefined, { compact: true }],
    ["inspectable-value", undefined, { compact: true }],
    ["copyable-shortcode", undefined, { compact: true }],
    ["middle-truncate", undefined, { compact: true }],
    ["date-display", undefined, { compact: true }],
    "calendar",
    ["date-picker-input", undefined, { compact: true }],
    [
      "date-span-input",
      "DateSpanInput and DateRangeShortcuts",
      { compact: true },
    ],
  ],
  machinery: [
    [
      "iridescent-proposal-frame",
      undefined,
      {
        note: "Reserved for unconfirmed proposals.",
      },
    ],
    ["score-contribution", undefined, { compact: true }],
    "decision-levels",
    ["source-stack", undefined, { compact: true }],
    ["value-change", "ChangedValue and TrackedValue", { compact: true }],
    ["value-mark", "FieldValueMark and ProvenanceGlyph", { compact: true }],
    ["record-value", "FieldRecordValue", { compact: true }],
  ],
  domain: [
    "record-pill",
    ["state-badge", "StateBadge, StageGlyph and StateMark"],
    "phone-rows",
    "record-list",
    "ledger",
    "facts",
    "key-numbers",
    ["chip-cluster", "ChipCluster and FilterChipGroup", { compact: true }],
    [
      "option-glyph",
      "OptionGlyph, KindTag and KindExplanation",
      { compact: true },
    ],
    ["attribute-icon", undefined, { compact: true }],
    ["icon-tile", "IconTile, DomainDot and MonogramTile", { compact: true }],
    ["person-avatar", undefined, { compact: true }],
    ["image", "Image and ImagePreviewCard"],
    ["media-cover", undefined, { compact: true }],
    ["tile-overlay", undefined, { compact: true }],
    "decision-steps",
    ["track-timeline", "TrackTimeline", { compact: true }],
    "document-viewer-list",
  ],
  forms: [
    ["search-field", "SearchField and CountedSearch", { compact: true }],
    "picker",
    ["picker-visual", undefined, { compact: true }],
    ["number-input", undefined, { compact: true }],
    ["quantity-input", undefined, { compact: true }],
    ["foreign-amount-field", "ForeignAmountInput", { compact: true }],
    ["chips-input", "ChipsInput and ChipsField"],
    "form-field-group",
    ["form-utils", "FormWrapper and form fields"],
    ["date-span-field", "DateRangeField", { compact: true }],
    "array-field-manager",
    "file-drop-field",
    ["inline-edit-actions", undefined, { compact: true }],
    ["remove-button", undefined, { compact: true }],
    ["drag-preview-frame", undefined, { compact: true }],
  ],
  "entity-chrome": [
    [
      "entity-ref-link",
      "Record links (EntityRefLink, SelectableEntityChip, ReportRefLink, GraphRecordLink)",
      {
        sourceFiles: [
          "entity/components/entity-ref-link.tsx",
          "entity/components/ref-link/leaf.tsx",
          "entity/components/report-ref-link.tsx",
          "entity/relationships/graph-record-content.tsx",
        ],
      },
    ],
    [
      "entity-cover",
      "EntityCover",
      { sourceFiles: ["entity/components/entity-cover.tsx"] },
    ],
    [
      "page-header-chrome",
      "Page header chrome and RecordTitle",
      {
        sourceFiles: [
          "entity/page/entity-page-header.tsx",
          "entity/page/record-title.tsx",
        ],
      },
    ],
    [
      "entity-identity-marks",
      "Identity marks (EntityIdentityMark, RecordEmoji, EntityIcon, LocationIcon, …)",
      {
        sourceFiles: [
          "entity/components/record-labels.tsx",
          "entity/components/entity-pill.tsx",
          "entity/components/vendor-cell.tsx",
          "entity/components/member-avatar.tsx",
          "entity/components/entity-identity-mark.tsx",
          "entity/components/record-emoji.tsx",
          "entity/entity-identity.tsx",
          "entity/presentation/location-icons.tsx",
        ],
      },
    ],
    [
      "sidebar-nav",
      "Sidebar sections, BadgeLink, BadgeCount and QuickActionsMenu",
      {
        sourceFiles: [
          "entity/navigation/sidebar-nav.tsx",
          "entity/navigation/badge-link.tsx",
          "entity/navigation/quick-actions-menu.tsx",
        ],
      },
    ],
    [
      "list-totals-evidence",
      "List totals and evidence summary",
      {
        sourceFiles: [
          "entity/entity-list/list-total-summary.tsx",
          "entity/entity-list/list-evidence-summary.tsx",
        ],
      },
    ],
    [
      "table-footer-bar",
      "TableFooterBar",
      { sourceFiles: ["entity/table/table-footer-bar.tsx"] },
    ],
    [
      "entity-empty-states",
      "TableEmptyState",
      { sourceFiles: ["entity/table/entity-empty-states.tsx"] },
    ],
    [
      "related-record-row",
      "RelatedRecordRow",
      { sourceFiles: ["entity/relatedness/related-record-row.tsx"] },
    ],
    [
      "check-outcome",
      "Data quality (DataQualityValue, QualityResult and CheckOutcome)",
      {
        sourceFiles: [
          "entity/display/check-outcome.tsx",
          "entity/display/data-quality-value.tsx",
          "entity/entity-detail/record-quality.tsx",
        ],
      },
    ],
    [
      "ai-proposal-card",
      "AI proposals (AiProposalCard, FieldSuggestionHint, AiProvenance)",
      {
        sourceFiles: [
          "entity/suggestions/ai-proposal-card.tsx",
          "entity/suggestions/field-suggestion-hint.tsx",
        ],
      },
    ],
    [
      "needs-you-chrome",
      "Needs you (NeedsYouCard, DuplicateCompareTable and triage chrome)",
      {
        sourceFiles: [
          "entity/machinery/needs-you-parts.tsx",
          "entity/machinery/needs-you-card.tsx",
          "entity/machinery/duplicate-compare-table.tsx",
        ],
      },
    ],
    [
      "likely-duplicates-list",
      "Likely duplicates list",
      {
        sourceFiles: ["entity/machinery/likely-duplicates-list.tsx"],
        note: "Store pair with nested purchases, multi-donor purchase group, AI note, skipped row, folded Possible section, plus empty, loading and error states.",
      },
    ],
    [
      "entity-action-verbs",
      "Action verbs, bulk bar and work actions",
      {
        sourceFiles: [
          "entity/actions/action-verb-ui.tsx",
          "entity/hooks/use-list-bulk-actions.tsx",
          "entity/work-queue/work-actions.tsx",
        ],
      },
    ],
    [
      "product-facts-nutrition",
      "Product cost, identifiers, nutrition and USDA marks",
      {
        sourceFiles: [
          "entity/display/product-cost-value.tsx",
          "entity/components/product-gtin.tsx",
          "entity/components/product-external-ids.tsx",
          "entity/presentation/nutrients-summary.tsx",
          "lib/usda-data-type.tsx",
        ],
      },
    ],
    [
      "record-metadata-pills",
      "Tags, project sites, recipe sources and order scope",
      {
        sourceFiles: [
          "entity/components/tag-pills.tsx",
          "entity/components/project-sites.tsx",
          "entity/presentation/recipe-source.tsx",
          "entity/components/order-scope-picker.tsx",
        ],
      },
    ],
    [
      "entity-prose-search",
      "Markdown, shortcode prose and search snippets",
      {
        sourceFiles: [
          "entity/prose/markdown.tsx",
          "entity/prose/shortcode-prose.tsx",
          "entity/presentation/search-utils.tsx",
          "entity/presentation/search-facts.tsx",
        ],
      },
    ],
    [
      "entity-field-provenance",
      "Field provenance, value source, inheritance and applicability",
      {
        sourceFiles: [
          "entity/fields/field-provenance.tsx",
          "entity/fields/explanation/value-source.tsx",
          "entity/fields/field-resolution.tsx",
          "entity/fields/field-applicability.tsx",
          "entity/display/resolved-list-value.tsx",
        ],
      },
    ],
    [
      "field-explanation-evidence",
      "Field explanations and resolution evidence",
      {
        sourceFiles: [
          "entity/fields/explanation/explanation-primitives.tsx",
          "entity/fields/explanation/decision-chain.tsx",
          "entity/fields/explanation/resolution-evidence.tsx",
        ],
      },
    ],
    [
      "entity-reports-events",
      "Report blocks, report times and event sources",
      {
        sourceFiles: [
          "entity/entity-detail/report-slot.tsx",
          "entity/entity-detail/records-ledger.tsx",
          "entity/components/event-sources.tsx",
        ],
      },
    ],
    [
      "entity-editing-controls",
      "Entity editing controls (OptionSelectField and StructuredValueFieldCore)",
      {
        sourceFiles: [
          "entity/editing/option-select-field.tsx",
          "entity/editing/structured-value-field-core.tsx",
        ],
      },
    ],
    [
      "entity-media-previews-pending",
      "Photo grid, record previews and route pending states",
      {
        sourceFiles: [
          "entity/entity-media/photo-grid.tsx",
          "entity/preview/linked-record-context.tsx",
          "entity/preview/preview-query.tsx",
          "entity/navigation/route-pending.tsx",
        ],
        note: "DetailPagePending renders its generic specification plate here; its record-identity header activates during a live detail route transition.",
      },
    ],
  ],
  "domain-widgets": [
    [
      "today-home-cards",
      "Today sections and Home cards",
      { sourceFiles: ["domains/home/ui/home-list.tsx"] },
    ],
    [
      "calendar-agenda",
      "CalendarAgenda",
      { sourceFiles: ["domains/calendar/ui/calendar-agenda.tsx"] },
    ],
    [
      "expense-summary-strip",
      "ExpenseSummaryStrip",
      { sourceFiles: ["domains/expense/ui/expense-summary-strip.tsx"] },
    ],
    [
      "spend-charts",
      "MonthlySpend",
      {
        sourceFiles: ["domains/expense/ui/charts/monthly-spend.tsx"],
      },
    ],
    [
      "purchase-reconciliation",
      "ReconciliationStatus",
      { sourceFiles: ["domains/purchase/ui/purchase-reconciliation.tsx"] },
    ],
    [
      "diary-week-strip",
      "DiaryWeekStrip",
      { sourceFiles: ["domains/meal/ui/diary-week-strip.tsx"] },
    ],
    [
      "shopping-card",
      "ShoppingCard",
      { sourceFiles: ["domains/meal/ui/shopping-card.tsx"] },
    ],
    [
      "recipe-tags-scale",
      "RecipeTagList and RecipeScaleControl",
      {
        sourceFiles: [
          "domains/recipe/ui/recipe-tag.tsx",
          "domains/recipe/ui/recipe-scale-control.tsx",
        ],
      },
    ],
    [
      "garden-workbench",
      "GardenWorkbench (Timing and Practice)",
      { sourceFiles: ["domains/garden/ui/garden-workbench.tsx"] },
    ],
    [
      "product-color",
      "ColorSwatch and ColorLabel",
      {
        sourceFiles: ["domains/color/ui/color-swatch.tsx"],
        note: "The server resolves every shade; these only draw it. The name always sits beside the swatch.",
      },
    ],
    [
      "background-sync",
      "SourceSyncCard and SyncDayStrip",
      {
        sourceFiles: ["domains/account/ui/source-sync-card.tsx"],
      },
    ],
    [
      "public-pages",
      "Sign-in, legal and docs frames",
      {
        sourceFiles: [
          "domains/auth/ui/auth-entry-frame.tsx",
          "domains/legal/ui/legal-page.tsx",
          "domains/docs/ui/components/prose.tsx",
          "domains/shell/ui/brand-link.tsx",
        ],
      },
    ],
    [
      "member-scope",
      "Member toggle, cell and Household tag",
      {
        sourceFiles: ["domains/ledger-party/ui/member-scope.tsx"],
      },
    ],
    [
      "work-marks",
      "Small work and status marks",
      {
        sourceFiles: [
          "domains/task/ui/subtask-progress.tsx",
          "domains/schedule/ui/schedule-counts.tsx",
          "domains/project/ui/report/report-parts.tsx",
          "domains/maintenance/ui/pending-button.tsx",
        ],
      },
    ],
    [
      "analytics-chrome",
      "Analytics toolbar, range and calculation",
      {
        sourceFiles: [
          "domains/plot/ui/analytics-chrome.tsx",
          "domains/plot/ui/calculation-disclosure.tsx",
        ],
      },
    ],
    [
      "suggested-spend",
      "Suggested-spend notes and series roles",
      {
        sourceFiles: [
          "domains/expense/ui/suggested-spend.tsx",
          "domains/plot/ui/plot-legend.tsx",
        ],
      },
    ],
    [
      "spend-sparks",
      "Trend sparks and month cohorts",
      {
        sourceFiles: [
          "domains/finance/ui/spending-sparks.tsx",
          "domains/plot/ui/month-cohorts.tsx",
        ],
      },
    ],
    [
      "report-kit",
      "ReportChart and ReportList",
      {
        sourceFiles: ["domains/plot/ui/outings/report-kit.tsx"],
      },
    ],
    [
      "nutrient-week",
      "Daily nutrient evidence",
      {
        sourceFiles: ["domains/meal/ui/diary-nutrient-week.tsx"],
      },
    ],
    [
      "plot-canvas",
      "PlotCanvas",
      {
        sourceFiles: ["domains/plot/ui/plot-canvas.tsx"],
      },
    ],
    [
      "calendar-range-bar",
      "CalendarRangeBar",
      {
        sourceFiles: ["domains/calendar/ui/calendar-range-bar.tsx"],
      },
    ],
    [
      "schedule-grid",
      "ScheduleGrid",
      {
        sourceFiles: ["domains/schedule/ui/schedule-grid.tsx"],
      },
    ],
    [
      "experience-photo",
      "Experience photo layout and field",
      {
        sourceFiles: ["domains/ranking/ui/products/experience-photo.tsx"],
      },
    ],
    [
      "rating-pieces",
      "Rating candidates, targets and movement",
      {
        sourceFiles: [
          "domains/ranking/ui/products/product-target.tsx",
          "domains/ranking/ui/products/ratings-link.tsx",
          "domains/ranking/ui/ranking-table-parts.tsx",
        ],
      },
    ],
    [
      "run-detail",
      "Run photos, steps and traces",
      {
        sourceFiles: [
          "domains/run/ui/photo-run-photos.tsx",
          "domains/run/ui/run-step-timeline.tsx",
          "domains/run/ui/run-tracing.tsx",
        ],
      },
    ],
    [
      "search-chrome",
      "Search scopes and inspector",
      {
        sourceFiles: [
          "domains/search/ui/search-scope-strip.tsx",
          "domains/search/ui/search-inspector-pane.tsx",
        ],
      },
    ],
    [
      "quality-values",
      "Quality counts, percentages and codes",
      {
        sourceFiles: ["domains/system/ui/quality/shared.tsx"],
      },
    ],
    [
      "freshness-recovery",
      "Snapshot freshness and goal progress",
      {
        sourceFiles: [
          "domains/system/ui/freshness-strip.tsx",
          "domains/system/ui/background/goal-progress.tsx",
        ],
      },
    ],
    [
      "source-tables",
      "Source tables and household values",
      {
        sourceFiles: ["domains/system/ui/sources/paged-table.tsx"],
      },
    ],
    [
      "source-syncs",
      "Shop, Parcel and Calendar syncs",
      {
        sourceFiles: [
          "domains/system/ui/sources/shop-sync.tsx",
          "domains/system/ui/sources/parcel-sync.tsx",
          "domains/system/ui/sources/google-calendar-sync.tsx",
          "domains/system/ui/sources/source-days-chart.tsx",
        ],
      },
    ],
    [
      "intake-ledgers",
      "Bank imports and attachment search",
      {
        sourceFiles: ["domains/system/ui/sources/intake-ledgers.tsx"],
      },
    ],
  ],
} as const satisfies Record<UiCatalogLayer, readonly SpecimenSpec[]>;

type EntryId<T> = T extends string
  ? T
  : T extends readonly [infer Id extends string, ...unknown[]]
    ? Id
    : never;

export type UiSpecimenId<Layer extends UiCatalogLayer = UiCatalogLayer> =
  EntryId<(typeof SPECIMEN_SPECS)[Layer][number]>;

function titleFromId(id: string) {
  return id
    .split("-")
    .map((part) => (part[0]?.toUpperCase() ?? "") + part.slice(1))
    .join("");
}

function expandSpec(
  layer: UiCatalogLayer,
  spec: (typeof SPECIMEN_SPECS)[UiCatalogLayer][number],
): UiSpecimenMeta {
  const id: UiSpecimenId = typeof spec === "string" ? spec : spec[0];
  const title = typeof spec === "string" ? undefined : spec[1];
  const extra: SpecimenExtras | undefined =
    typeof spec === "string" ? undefined : spec[2];
  const defaultFiles =
    layer === "tokens" ||
    layer === "entity-chrome" ||
    layer === "domain-widgets"
      ? []
      : [`ui/${layer}/${id}.tsx`];
  return {
    id,
    layer,
    title: title ?? titleFromId(id),
    files: extra?.files ?? defaultFiles,
    ...(extra?.sourceFiles ? { sourceFiles: extra.sourceFiles } : {}),
    ...(extra?.overlay ? { overlay: true } : {}),
    ...(extra?.compact ? { compact: true } : {}),
    ...(extra?.note ? { note: extra.note } : {}),
  };
}

export const UI_SPECIMENS: readonly UiSpecimenMeta[] =
  UI_CATALOG_LAYERS.flatMap(({ id: layer }) =>
    SPECIMEN_SPECS[layer].map((spec) => expandSpec(layer, spec)),
  );

/** Files with nothing of their own to draw. Each reason says why. */
export const NON_VISUAL_UI_FILES = [
  {
    file: "ui/primitives/browser-only-lazy.tsx",
    reason:
      "Lazy-loader factory; it draws whatever component it wraps (the dependency graph uses it).",
  },
  {
    file: "ui/data-ink/table/row-activity.tsx",
    reason:
      "Row activity store, providers and hooks the table engine reads; no markup.",
  },
  {
    file: "ui/data-ink/table/row-selection.tsx",
    reason:
      "Selection reconciler and select-column factory; the table engine draws the checkboxes.",
  },
] as const satisfies readonly { file: string; reason: string }[];

export function specimenAnchor(id: string) {
  return `ui-specimen-${id}`;
}

export function layerAnchor(layer: UiCatalogLayer) {
  return `ui-layer-${layer}`;
}
