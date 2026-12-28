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

export const UI_CATALOG_LAYERS = [
  {
    id: "examples",
    label: "Examples",
    blurb: "Edit a task or inspect a receipt import using sample data.",
  },
  {
    id: "tokens",
    label: "Tokens & type",
    blurb:
      "Surfaces, colour roles, radii, spacing, type and motion from tokens.json.",
  },
  {
    id: "primitives",
    label: "Primitives",
    blurb: "Base UI behaviour with Cubby's own skins, from ui/primitives.",
  },
  {
    id: "surfaces",
    label: "Surfaces",
    blurb: "Sheets, overlays, page chrome and layout, from ui/surfaces.",
  },
  {
    id: "data-ink",
    label: "Data ink",
    blurb:
      "The entity table, charts, money, dates and trees, from ui/data-ink.",
  },
  {
    id: "machinery",
    label: "Machinery",
    blurb: "Proposals, provenance, lifecycle and scoring, from ui/machinery.",
  },
  {
    id: "domain",
    label: "Domain",
    blurb:
      "Record pills, state badges, lists, facts and media, from ui/domain.",
  },
  {
    id: "forms",
    label: "Forms",
    blurb:
      "Fields, pickers, number and date inputs and file drop, from ui/forms.",
  },
  {
    id: "entity-chrome",
    label: "Entity chrome",
    blurb:
      "Record links, covers, navigation, totals, proposals and Needs You from ~/entity.",
  },
  {
    id: "domain-widgets",
    label: "Domain widgets",
    blurb:
      "Today, Calendar, Money, Meals, Recipes and Garden surfaces from domains/*/ui.",
  },
] as const;

export type UiCatalogLayer = (typeof UI_CATALOG_LAYERS)[number]["id"];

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
    ["error-display", "ErrorDisplay and failure notices"],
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
      { files: ["ui/data-ink/table/cell-editor-overlay.tsx"] },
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
    [
      "record-workspace",
      undefined,
      {
        files: [
          "ui/data-ink/table/record-workspace.tsx",
          "ui/data-ink/table/record-chrome.tsx",
        ],
      },
    ],
    ["chart-card", "ChartCard, ChartSwatch and ChartInlineLegend"],
    ["chart-kit", "Chart kit", { files: ["ui/data-ink/kit.tsx"] }],
    ["waffle-chart", "WaffleChart (10×10 unit grid)", { compact: true }],
    [
      "echarts",
      "Apache ECharts canvas renderer",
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
      "Waterfall and slope charts",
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
    "summary-blocks",
    ["chip-cluster", "ChipCluster and FilterChipGroup", { compact: true }],
    ["option-glyph", "OptionGlyph and KindTag", { compact: true }],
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
    ["search-field", undefined, { compact: true }],
    "picker",
    ["picker-visual", undefined, { compact: true }],
    ["number-input", undefined, { compact: true }],
    ["quantity-input", undefined, { compact: true }],
    ["foreign-amount-field", "ForeignAmountInput", { compact: true }],
    ["chips-input", "ChipsInput and AliasesField"],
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
      "EntityRefLink",
      { sourceFiles: ["entity/components/entity-ref-link.tsx"] },
    ],
    [
      "entity-cover",
      "EntityCover",
      { sourceFiles: ["entity/components/entity-cover.tsx"] },
    ],
    [
      "page-header-chrome",
      "Page header chrome",
      { sourceFiles: ["entity/page/entity-page-header.tsx"] },
    ],
    [
      "entity-identity-marks",
      "Identity marks (RecordMark, EntityPill, VendorMark, MemberAvatar)",
      {
        sourceFiles: [
          "entity/components/record-mark.tsx",
          "entity/components/entity-pill.tsx",
          "entity/components/vendor-cell.tsx",
          "entity/components/member-avatar.tsx",
        ],
      },
    ],
    [
      "sidebar-nav",
      "Sidebar sections",
      { sourceFiles: ["entity/navigation/sidebar-nav.tsx"] },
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
      "CheckOutcome",
      { sourceFiles: ["entity/display/check-outcome.tsx"] },
    ],
    [
      "ai-proposal-card",
      "AiProposalCard, AiProvenance and AiTextDiff",
      { sourceFiles: ["entity/suggestions/ai-proposal-card.tsx"] },
    ],
    [
      "needs-you-chrome",
      "Needs you triage chrome",
      { sourceFiles: ["entity/machinery/needs-you-parts.tsx"] },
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
    file: "ui/data-ink/table/detail-section-state.tsx",
    reason:
      "React contexts for section counts, totals and band state; no markup.",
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
