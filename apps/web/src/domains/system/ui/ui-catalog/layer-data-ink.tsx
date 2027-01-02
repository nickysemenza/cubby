import type { QuantityPresentation } from "@cubby/schemas/availability";
import type { NutritionEstimate } from "@cubby/schemas/nutrition";
import { TIER1_NUTRIENT_KEYS } from "@cubby/schemas/usda-food";
import type { EChartsCoreOption } from "echarts/core";
import { useContext, useEffect, useId, useMemo, useState } from "react";

import RTable from "~/entity/table/table";
import {
  orchardAxisStyle,
  orchardBaseOption,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatPlainDate } from "~/lib/date-format";
import { formatCompactCurrency, formatCurrency } from "~/lib/number-format";
import {
  buildWeightPresentation,
  computeDualCost,
  type UnitSystemPreference,
} from "~/lib/quantity-presentation";
import { toggleInSet } from "~/lib/toggle-in-set";
import { ActivityCalendarCard } from "~/ui/data-ink/activity-calendar-card";
import { AiCost } from "~/ui/data-ink/ai-cost";
import { AllocationBar } from "~/ui/data-ink/allocation-bar";
import { Calendar } from "~/ui/data-ink/calendar";
import {
  ChartCard,
  ChartInlineLegend,
  ChartRows,
  type ChartRowsDatum,
  ChartSwatch,
} from "~/ui/data-ink/chart-card";
import { ChartSkeleton } from "~/ui/data-ink/chart-skeleton";
import { CopyableShortcode } from "~/ui/data-ink/copyable-shortcode";
import {
  CurrencyTooltip,
  CurrencyValue,
  SourceMoneySubtext,
} from "~/ui/data-ink/currency-value";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import {
  DateRangeShortcuts,
  DateSpanInput,
} from "~/ui/data-ink/date-span-input";
import type {
  GraphData,
  GraphFilters,
} from "~/ui/data-ink/dependency-graph-model";
import { DependencyGraphViewer } from "~/ui/data-ink/dependency-graph-viewer";
import {
  DualCostCell,
  DualCostSummaryInline,
} from "~/ui/data-ink/dual-cost-display";
import { EChart } from "~/ui/data-ink/echarts";
import { InlineSparkCell } from "~/ui/data-ink/inline-spark-cell";
import { InspectableValue } from "~/ui/data-ink/inspectable-value";
import { RankedBarBreakdown, SpendTrend } from "~/ui/data-ink/kit";
import { LiveReadout } from "~/ui/data-ink/live-readout";
import { LivelineCard } from "~/ui/data-ink/liveline-chart";
import { HierarchicalSheet } from "~/ui/data-ink/matrix/hierarchical-sheet";
import { formatCompactMatrixCurrency } from "~/ui/data-ink/matrix/matrix-export";
import { MatrixSlicePanel } from "~/ui/data-ink/matrix/matrix-slice-panel";
import {
  flattenMatrixTree,
  type MatrixTreeNode,
} from "~/ui/data-ink/matrix/matrix-tree";
import {
  RelationalMatrix,
  type RelationalMatrixSelection,
} from "~/ui/data-ink/matrix/relational-matrix";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { MiddleTruncate } from "~/ui/data-ink/middle-truncate";
import { NetworkChart } from "~/ui/data-ink/network-chart";
import NutritionBars from "~/ui/data-ink/nutrition-bars";
import { PeriodChart } from "~/ui/data-ink/period-chart";
import {
  PackageBuyDisplay,
  QuantityDisplay,
  UnitSystemSwitch,
} from "~/ui/data-ink/quantity-display";
import {
  RangePillCell,
  RangePillScaleHeader,
} from "~/ui/data-ink/range-pill-cell";
import type { RollupNode } from "~/ui/data-ink/rollup-tree";
import { NumberValue, renderScalarValue } from "~/ui/data-ink/scalar-value";
import { useSeriesCursor } from "~/ui/data-ink/series-cursor";
import { SlopeChart } from "~/ui/data-ink/slope-chart";
import {
  EChartBulletBar,
  EChartRangePill,
  EChartSparkBars,
  EChartSparkLine,
  PeriodBars,
  SparkBars,
  SparkLine,
  SparkStrip,
} from "~/ui/data-ink/spark-echarts";
import { StackedValue } from "~/ui/data-ink/stacked-value";
import { SunburstChart } from "~/ui/data-ink/sunburst-chart";
import { BulkActionBar } from "~/ui/data-ink/table/bulk/bulk-action-bar";
import { CellEditTrigger } from "~/ui/data-ink/table/cell-edit-trigger";
import {
  CellEditorFailureContext,
  CellEditorOverlay,
} from "~/ui/data-ink/table/cell-editor-overlay";
import { CellFrame } from "~/ui/data-ink/table/cell-frame";
import { CellSaveConflict } from "~/ui/data-ink/table/cell-save-conflict";
import {
  ColumnEntityMark,
  ListFieldTypeMark,
} from "~/ui/data-ink/table/column-presentation";
import { DataTablePagination } from "~/ui/data-ink/table/data-table-pagination";
import { ColumnVisibilityList } from "~/ui/data-ink/table/data-table-view-options";
import { FilterBar } from "~/ui/data-ink/table/filter-bar";
import type {
  Filter,
  FilterBarField,
} from "~/ui/data-ink/table/filter-bar-core";
import {
  type IndexedSection,
  IndexedSections,
} from "~/ui/data-ink/table/indexed-sections";
import {
  SectionHeader,
  SectionPhaseMark,
} from "~/ui/data-ink/table/section-header";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { TableCellWorkbench } from "~/ui/data-ink/table/table-cell-workbench";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import {
  TreeExpandAllButton,
  TreeNodeCell,
} from "~/ui/data-ink/table/tree-node-cell";
import {
  type LocalGroupOption,
  useLocalGrouping,
} from "~/ui/data-ink/table/use-local-grouping";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import {
  CellBar,
  CellMagnitudeBar,
} from "~/ui/data-ink/table/visuals/cell-visual";
import { TreeOutline } from "~/ui/data-ink/tree-outline";
import { TreeStatusRow } from "~/ui/data-ink/tree-status-row";
import { Visualization } from "~/ui/data-ink/visualization";
import { WaffleChart } from "~/ui/data-ink/waffle-chart";
import { WaterfallChart } from "~/ui/data-ink/waterfall-chart";
import { registerAttributeIcons } from "~/ui/domain/attribute-icon";
import { EditIcon } from "~/ui/icons/edit.gen";
import { ItemIcon } from "~/ui/icons/item.gen";
import { ShelfIcon } from "~/ui/icons/shelf.gen";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";

import { type UiFixture, useFixture } from "./sandbox-context";
import { Demo, type SpecimenRenderers } from "./specimen-kit";

// Grouping glyphs outside the eager core and entity sets.
registerAttributeIcons({
  shelf: ShelfIcon,
});

type SampleRow = {
  id: string;
  name: string;
  shelf: string;
  qty: number;
  price: number;
  bought: string;
};

function sampleRows(f: UiFixture): SampleRow[] {
  return [
    {
      id: "r1",
      name: f.productName,
      shelf: f.locationPath,
      qty: f.count,
      price: f.amount,
      bought: "2026-11-02",
    },
    {
      id: "r2",
      name: "Oat milk",
      shelf: "Fridge door",
      qty: 2,
      price: 4.29,
      bought: "2026-11-18",
    },
    {
      id: "r3",
      name: "Basmati rice",
      shelf: "Pantry · Shelf B",
      qty: 1,
      price: 11.5,
      bought: "2026-10-04",
    },
    {
      id: "r4",
      name: "Dish soap refill",
      shelf: "Under sink",
      qty: 0,
      price: -3.2,
      bought: "2026-09-21",
    },
  ];
}

const helper = createCubbyColumnHelper<SampleRow>();

function useSampleTable() {
  const f = useFixture();
  const rows = useMemo(() => sampleRows(f), [f]);
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<SampleRow>((add) => {
        add(
          helper.accessor("name", {
            header: "Name",
            size: 240,
            meta: attachCubbyColumnMeta<SampleRow>({}),
            cell: ({ getValue }) => (
              <span className="block truncate">{getValue()}</span>
            ),
          }),
        );
        add(
          helper.accessor("shelf", {
            header: "Shelf",
            size: 200,
            meta: attachCubbyColumnMeta<SampleRow>({}),
            cell: ({ getValue }) => (
              <span className="block truncate">{getValue()}</span>
            ),
          }),
        );
        add(
          helper.accessor("qty", {
            header: "Qty",
            size: 90,
            meta: attachCubbyColumnMeta<SampleRow>({ numeric: true }),
            cell: ({ getValue }) => <NumberValue value={getValue()} />,
          }),
        );
        add(
          helper.accessor("price", {
            header: "Price",
            size: 120,
            meta: attachCubbyColumnMeta<SampleRow>({ numeric: true }),
            cell: ({ getValue }) => <CurrencyValue value={getValue()} />,
          }),
        );
        add(
          helper.accessor("bought", {
            header: "Bought",
            size: 140,
            meta: attachCubbyColumnMeta<SampleRow>({}),
            cell: ({ getValue }) => <DateDisplay start={getValue()} />,
          }),
        );
      }),
    [],
  );
  const table = useLocalTable({
    rows,
    columns,
    getRowId: (row) => row.id,
  });
  return { table, rows };
}

const GROUP_OPTIONS: readonly LocalGroupOption<SampleRow>[] = [
  {
    key: "stock",
    label: "Stock",
    icon: "inventory",
    value: (row) => (row.qty > 0 ? "In stock" : "Out of stock"),
  },
  {
    key: "shelf",
    label: "Shelf",
    icon: "shelf",
    value: (row) => row.shelf,
  },
];

function EntityTableSpecimen() {
  const { table } = useSampleTable();
  const grouping = useLocalGrouping({
    table,
    getRowId: (row) => row.id,
    options: GROUP_OPTIONS,
    defaultGroupBy: "none",
  });
  const f = useFixture();
  return (
    <div className="grid gap-4">
      <RTable
        table={table}
        embedded
        ariaLabel="Sample pantry rows"
        groupConfig={grouping.groupConfig}
        additionalToolbarContent={grouping.control}
        withoutImages="Synthetic catalog rows carry no photos."
      />
      <Demo label="CellFrame with a trailing rail">
        <div className="w-64 rounded-well border border-border">
          <CellFrame
            trailing={
              <Button size="icon-xs" variant="ghost" aria-label="Edit">
                <EditIcon />
              </Button>
            }
          >
            <span className="truncate px-2">{f.productName}</span>
          </CellFrame>
        </div>
      </Demo>
    </div>
  );
}

function DataTablePaginationSpecimen() {
  const { table } = useSampleTable();
  return (
    <div className="grid gap-3">
      <DataTablePagination table={table} />
      <DataTablePagination table={table} variant="embedded" />
    </div>
  );
}

function DataTableViewOptionsSpecimen() {
  const { table } = useSampleTable();
  return (
    <div className="w-64 rounded-well border border-border p-2">
      <ColumnVisibilityList table={table} />
    </div>
  );
}

function ColumnPresentationSpecimen() {
  const types = [
    "record",
    "text",
    "choice",
    "boolean",
    "date",
    "number",
    "money",
    "count",
    "structured",
    "images",
  ] as const;
  return (
    <div className="grid gap-3">
      <Demo label="Field type marks">
        {types.map((valueType) => (
          <span
            key={valueType}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground"
          >
            <ListFieldTypeMark valueType={valueType} />
            {valueType}
          </span>
        ))}
      </Demo>
      <Demo label="Entity marks">
        {(["product", "recipe", "vendor", "location"] as const).map(
          (entity) => (
            <span
              key={entity}
              className="inline-flex items-center gap-1 text-xs text-muted-foreground"
            >
              <ColumnEntityMark meta={{ headerEntity: entity }} />
              {entity}
            </span>
          ),
        )}
      </Demo>
    </div>
  );
}

function SectionHeaderSpecimen() {
  const f = useFixture();
  const [collapsed, setCollapsed] = useState(false);
  return (
    <div className="grid gap-2">
      <SectionHeader
        title={f.locationPath}
        count={f.count}
        collapsed={collapsed}
        onToggle={() => setCollapsed((value) => !value)}
      />
      <SectionHeader title="Fridge door" count={2} depth={1} />
      <Demo label="Phase marks">
        {(["needs", "active", "finished"] as const).map((phase) => (
          <span key={phase} className="inline-flex items-center gap-1 text-xs">
            <SectionPhaseMark phase={phase} /> {phase}
          </span>
        ))}
      </Demo>
    </div>
  );
}

const NO_ROWS: readonly SampleRow[] = [];

function StaticTableSpecimen() {
  const f = useFixture();
  const rows = sampleRows(f);
  return (
    <div className="grid gap-3">
      <StaticTable
        rows={rows}
        rowKey={(row) => row.id}
        columns={[
          {
            id: "name",
            header: "Name",
            cell: (row) => row.name,
            rowHeader: true,
          },
          {
            id: "qty",
            header: "Qty",
            cell: (row) => <NumberValue value={row.qty} />,
            cellClassName: "text-right",
            headClassName: "text-right",
          },
          {
            id: "price",
            header: "Price",
            cell: (row) => <CurrencyValue value={row.price} />,
            cellClassName: "text-right",
            headClassName: "text-right",
          },
        ]}
      />
      <StaticTable
        rows={NO_ROWS}
        rowKey={(row) => row.id}
        columns={[{ id: "name", header: "Name", cell: (row) => row.name }]}
        emptyMessage="Nothing recorded yet."
      />
    </div>
  );
}

function CellVisualSpecimen() {
  return (
    <div className="grid max-w-sm gap-2">
      <CellBar value={72} maximum={100} label="72% of budget">
        <span className="font-mono text-sm tabular-nums">72%</span>
      </CellBar>
      <CellBar value={null} maximum={100} label="No budget">
        <span className="text-sm text-muted-foreground">—</span>
      </CellBar>
      <CellMagnitudeBar value={-40} maximum={120}>
        <CurrencyValue value={-40} />
      </CellMagnitudeBar>
      <CellMagnitudeBar value={120} maximum={120}>
        <CurrencyValue value={120} />
      </CellMagnitudeBar>
    </div>
  );
}

function CellEditTriggerSpecimen() {
  const f = useFixture();
  const [edits, setEdits] = useState(0);
  return (
    <Demo label="Text and icon-only">
      <CellEditTrigger onStartEdit={() => setEdits((value) => value + 1)}>
        {f.productShort}
      </CellEditTrigger>
      <CellEditTrigger
        hidePencilIcon
        aria-label="Edit quantity"
        onStartEdit={() => setEdits((value) => value + 1)}
      >
        <EditIcon />
      </CellEditTrigger>
      <span className="text-xs text-muted-foreground">Opened {edits}×</span>
    </Demo>
  );
}

function CellEditorOverlaySpecimen() {
  const [value, setValue] = useState("Kitchen");
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <button
        type="button"
        ref={setAnchor}
        className="h-9 w-48 rounded-well border border-border bg-sheet px-2 text-left text-sm"
        aria-label={`Edit location: ${value}`}
        onClick={() => setOpen(true)}
      >
        {value}
      </button>
      {open ? (
        <CellEditorOverlay
          anchorEl={anchor}
          onRequestCancel={() => setOpen(false)}
        >
          <SampleCellEditor
            value={value}
            onSave={(next) => {
              setValue(next);
              setOpen(false);
            }}
          />
        </CellEditorOverlay>
      ) : null}
    </div>
  );
}

function SampleCellEditor({
  value,
  onSave,
}: {
  value: string;
  onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const reportFailure = useContext(CellEditorFailureContext);
  const simulateConflict = () =>
    reportFailure({
      conflict: new CellSaveConflict(null, "sample", async () => ({
        field: "location",
        current: draft === "Pantry" ? "Hall" : "Pantry",
        draft,
        save: async () => onSave(draft),
      })),
      submit: (save) => void save(),
    });
  return (
    <div className="grid gap-2 p-2">
      <Input
        aria-label="Cell value"
        onKeyDown={(event) => {
          // This example has its own actions and no adjacent table cell.
          if (event.key === "Tab") event.stopPropagation();
          if (event.key === "Enter") onSave(draft);
        }}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <Button size="sm" onClick={() => onSave(draft)}>
        Done
      </Button>
      <Button size="sm" variant="outline" onClick={simulateConflict}>
        Simulate conflict
      </Button>
    </div>
  );
}

function TableCellWorkbenchSpecimen() {
  const f = useFixture();
  return (
    <TableCellWorkbench
      title="Unit price"
      description="Where this price came from."
      summary={<CurrencyValue value={f.amount} interactive={false} />}
    >
      <p className="text-sm">Receipt from Corner Market, line 3.</p>
    </TableCellWorkbench>
  );
}

const done = async () => ({ success: true });

const BULK_ACTIONS = [
  { id: "move", label: "Move", onExecute: done },
  {
    id: "delete",
    label: "Delete",
    tone: "destructive" as const,
    onExecute: done,
  },
] as const;

function BulkActionBarSpecimen() {
  const { table } = useSampleTable();
  const rows = table.getRowModel().rows.slice(0, 2);
  const [selectedCount, setSelectedCount] = useState(rows.length);
  const [busy, setBusy] = useState<(typeof BULK_ACTIONS)[number] | null>(null);
  // An action runs for a moment, then settles, so its busy state is visible.
  useEffect(() => {
    if (!busy) return;
    const timer = window.setTimeout(() => setBusy(null), 1500);
    return () => window.clearTimeout(timer);
  }, [busy]);
  return (
    <div className="space-y-2">
      <Button
        size="xs"
        variant="outline"
        aria-pressed={busy !== null}
        onClick={() => setBusy((current) => (current ? null : BULK_ACTIONS[0]))}
      >
        {busy ? "Stop the busy state" : "Show the busy state"}
      </Button>
      <div className="relative flex min-h-24 [transform:translateZ(0)] items-center justify-center overflow-hidden rounded-well border border-border bg-well p-3 [--app-chrome-bottom:0px]">
        {selectedCount === 0 ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => setSelectedCount(rows.length)}
          >
            Restore {rows.length} selected rows
          </Button>
        ) : null}
        <BulkActionBar
          selectedCount={selectedCount}
          selectedRows={rows.slice(0, selectedCount)}
          isExecuting={busy !== null}
          currentAction={busy}
          onClearSelection={() => setSelectedCount(0)}
          onExecute={async (action) => {
            setBusy(BULK_ACTIONS.find((each) => each.id === action.id) ?? null);
          }}
          actions={[...BULK_ACTIONS]}
        />
      </div>
    </div>
  );
}

const FILTER_FIELDS: FilterBarField[] = [
  { key: "name", label: "Name", type: "text" },
  {
    key: "category",
    label: "Category",
    type: "select",
    shelf: "index",
    omnibarScopeLabel: "Category",
    shelfLabel: "Categories",
    allOption: { label: "All categories", count: "48" },
    options: [
      {
        value: "grains",
        label: "Grains & pasta",
        hint: "14",
        group: { id: "dry", label: "Dry goods", order: 1 },
      },
      {
        value: "spices",
        label: "Spices",
        hint: "19",
        group: { id: "dry", label: "Dry goods", order: 1 },
      },
      {
        value: "dairy",
        label: "Dairy & eggs",
        hint: "8",
        group: { id: "cold", label: "Chilled", order: 2 },
      },
      {
        value: "produce",
        label: "Produce",
        hint: "7",
        group: { id: "cold", label: "Chilled", order: 2 },
      },
    ],
  },
  {
    key: "color",
    label: "Color",
    type: "select",
    shelf: "swatches",
    shelfLabel: "Label colors",
    allOption: { label: "All colors", count: "48" },
    options: [
      {
        value: "terracotta",
        label: "Terracotta",
        color: "#c25d3a",
        hint: "16",
      },
      { value: "sage", label: "Sage", color: "#5e7d5f", hint: "18" },
      { value: "indigo", label: "Indigo", color: "#3d5285", hint: "10" },
      { value: "none", label: "Unlabeled", swatch: "none", hint: "4" },
    ],
  },
  {
    key: "storage",
    label: "Storage",
    type: "multiselect",
    shelf: "toggles",
    shelfLabel: "Storage zones shown",
    solo: { enabled: true },
    options: [
      { value: "pantry", label: "Pantry", hint: "26" },
      { value: "fridge", label: "Fridge", hint: "14" },
      { value: "freezer", label: "Freezer", hint: "8" },
    ],
  },
  {
    key: "shelf",
    label: "Shelf",
    type: "select",
    options: [
      { value: "a", label: "Shelf A" },
      { value: "b", label: "Shelf B" },
    ],
  },
  {
    key: "tags",
    label: "Tags",
    type: "multiselect",
    options: [
      { value: "bulk", label: "Bulk" },
      { value: "organic", label: "Organic" },
    ],
  },
];

function FilterBarSpecimen() {
  const [filters, setFilters] = useState<Filter[]>([
    { id: "f1", field: "shelf", operator: "is", values: ["b"] },
  ]);
  return (
    <FilterBar
      filters={filters}
      fields={FILTER_FIELDS}
      onChange={setFilters}
      searchKey="name"
      searchPlaceholder="Search pantry"
      defaultShelfOpen
      hotkeys={false}
      resultCount={{ matching: 12, total: 48, noun: "products" }}
    />
  );
}

function sampleSections(f: UiFixture, prefix: string): IndexedSection[] {
  return [
    {
      id: `${prefix}-stock`,
      title: "Stock",
      content: (
        <p className="text-sm">
          {f.count} on hand in {f.locationPath}.
        </p>
      ),
    },
    {
      id: `${prefix}-notes`,
      title: "Notes",
      content: <p className="text-sm">{f.sentence}</p>,
    },
    {
      id: `${prefix}-empty`,
      title: "Recipes",
      content: null,
      empty: true,
    },
  ];
}

function IndexedSectionsSpecimen() {
  const f = useFixture();
  const id = useId();
  return (
    <IndexedSections
      groups={[
        {
          id: `${id}-group`,
          title: "Details",
          sections: sampleSections(f, id),
        },
      ]}
    />
  );
}

function chartRows(f: UiFixture): ChartRowsDatum[] {
  return [
    {
      key: "groceries",
      label: "Groceries",
      value: 412.3,
      color: "var(--chart-1)",
    },
    {
      key: "household",
      label: "Household",
      value: 128.75,
      color: "var(--chart-2)",
    },
    {
      key: "garden",
      label: f.vendorName,
      value: f.amount,
      color: "var(--chart-3)",
      detail: "6 purchases",
    },
  ];
}

const CHART_MONTHS = ["Sep", "Oct", "Nov"] as const;

/** Spend by category per month, with a refund that pulls one month below zero. */
const sunburstNode = (
  name: string,
  own: number,
  children?: RollupNode[],
): RollupNode => ({
  id: name,
  name,
  linked: false,
  own,
  total: own + (children ?? []).reduce((sum, { total }) => sum + total, 0),
  children,
});

const SUNBURST_TREE = sunburstNode("All categories", 0, [
  sunburstNode("Kitchen", 6, [
    sunburstNode("Cookware", 4, [
      sunburstNode("Stock pots", 9),
      sunburstNode("Bakeware", 7),
    ]),
    sunburstNode("Utensils", 12),
  ]),
  sunburstNode("Workshop", 0, [
    sunburstNode("Hand tools", 11),
    sunburstNode("Abrasives", 5),
  ]),
  sunburstNode("Garden", 9),
]);

function SunburstChartSpecimen() {
  const [focusId, setFocusId] = useState<string>();
  return (
    <SunburstChart
      root={SUNBURST_TREE}
      focusId={focusId}
      onFocus={setFocusId}
      onOpen={() => undefined}
      formatValue={(value) => `${value} products`}
      compact
    />
  );
}

function ChartCardSpecimen() {
  const f = useFixture();
  const tokens = useChartTokens();
  const series = [
    { key: "groceries", label: "Groceries", color: "var(--chart-1)" },
    { key: "household", label: "Household", color: "var(--chart-2)" },
    { key: "garden", label: "Garden", color: "var(--chart-3)" },
    { key: "refunds", label: "Refunds", color: "var(--chart-4)" },
  ] as const;
  const months: Record<string, number | string>[] = [
    { month: "Sep", groceries: 386.1, household: 92.4, garden: 41, refunds: 0 },
    {
      month: "Oct",
      groceries: 351.8,
      household: 140.2,
      garden: 18.5,
      refunds: 0,
    },
    {
      month: "Nov",
      groceries: 412.3,
      household: 128.75,
      garden: f.amount,
      refunds: f.negativeAmount,
    },
  ];
  const sum = (key: (typeof series)[number]["key"]) =>
    months.reduce((total, month) => total + Number(month[key] ?? 0), 0);
  const rows: ChartRowsDatum[] = series.map((each) => ({
    key: each.key,
    label: each.label,
    value: sum(each.key),
    color: each.color,
    ...(each.key === "refunds" ? { detail: "1 return" } : {}),
  }));
  const axis = orchardAxisStyle(tokens);
  const option: EChartsCoreOption = {
    ...orchardBaseOption(tokens),
    grid: { top: 8, right: 8, bottom: 28, left: 56 },
    xAxis: {
      type: "category",
      data: months.map((m) => String(m.month)),
      ...axis,
      splitLine: { show: false },
    },
    yAxis: {
      type: "value",
      ...axis,
      axisLabel: {
        ...axis.axisLabel,
        formatter: (v: number) => formatCompactCurrency(v),
      },
    },
    series: series.map((each) => ({
      name: each.label,
      type: "bar",
      stack: "spend",
      stackStrategy: "samesign",
      barMaxWidth: 26,
      itemStyle: {
        color: tokens.resolveColor(each.color),
        borderColor: tokens.card,
        borderWidth: 1.5,
        borderRadius: 4,
      },
      data: months.map((m) => Number(m[each.key] ?? 0)),
    })),
  };
  const totalSpend = rows.reduce((acc, row) => acc + (row.value ?? 0), 0);
  return (
    <div className="grid min-w-0 gap-4">
      <ChartCard
        eyebrow={`${CHART_MONTHS[0]} to ${CHART_MONTHS[2]}`}
        hero={formatCurrency(totalSpend)}
        rows={rows}
        rowsLabel="Spend by category"
        legend={
          <ChartInlineLegend
            items={series.map((each) => ({
              key: each.key,
              label: each.label,
              value: formatCurrency(sum(each.key)),
              color: each.color,
            }))}
          />
        }
      >
        <div className="h-52">
          <EChart option={option} ariaLabel="Spend by category" />
        </div>
      </ChartCard>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Demo label="ChartRows (signed breakdown with total)" stack>
          <div className="rounded-sheet border border-border p-2">
            <ChartRows
              rows={rows}
              label="Category spend breakdown"
              total={totalSpend}
            />
          </div>
        </Demo>
        <Demo label="ChartSwatch marks and empty ChartRows" stack>
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch color="var(--chart-1)" mark="line" /> Actual
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch color="var(--chart-2)" mark="dashed-line" />{" "}
              Projected
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch color="var(--chart-3)" pattern="hatch" /> Hatched
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch color="var(--chart-4)" pattern="dots" /> Dotted
            </span>
          </div>
          <ChartInlineLegend
            items={[
              {
                key: "actual",
                label: "Rolling avg",
                value: formatCurrency(482),
                color: "var(--chart-1)",
                mark: "line",
              },
              {
                key: "budget",
                label: "Target",
                value: formatCurrency(500),
                color: "var(--chart-5)",
                mark: "dashed-line",
              },
            ]}
          />
          <div className="rounded-sheet border border-border p-2">
            <ChartRows rows={[]} label="Empty breakdown" />
          </div>
        </Demo>
      </div>
    </div>
  );
}

function WaffleChartSpecimen() {
  return (
    <WaffleChart
      title="Pantry"
      subtitle="22 staples low"
      summary="76 / 100"
      total={100}
      segments={[
        {
          key: "expiring",
          label: "Expiring soon",
          value: 4,
          color: "var(--chart-3)",
        },
        {
          key: "low",
          label: "Running low",
          value: 14,
          color: "var(--chart-2)",
        },
        {
          key: "cart",
          label: "In cart",
          value: 16,
          color: "var(--chart-6)",
        },
        {
          key: "stocked",
          label: "Stocked",
          value: 42,
          color: "var(--chart-1)",
        },
      ]}
    />
  );
}

function ChartKitSpecimen() {
  const f = useFixture();
  const rows = chartRows(f);
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <RankedBarBreakdown
        title="Ranked bars"
        data={rows.map((row) => ({
          name: String(row.label),
          total: row.value,
        }))}
        valueKey="total"
        labelKey="name"
        emptyIcon={ItemIcon}
        emptyTitle="No spend"
      />
      <SpendTrend
        title="Spend trend"
        rows={rows}
        rowsLabel="Spend by month"
        data={[
          {
            id: "spend",
            data: [
              { x: "Aug", y: 380 },
              { x: "Sep", y: 512 },
              { x: "Oct", y: 441 },
              { x: "Nov", y: 598 },
            ],
          },
        ]}
      />
    </div>
  );
}

function EChartSpecimen() {
  const periods = ["Sep", "Oct", "Nov"];
  const spend = [512, 441, 598];
  const tokens = useChartTokens();
  const axis = orchardAxisStyle(tokens);
  const option: EChartsCoreOption = {
    ...orchardBaseOption(tokens),
    grid: { top: 8, right: 8, bottom: 24, left: 44 },
    xAxis: {
      type: "category",
      data: periods,
      ...axis,
      splitLine: { show: false },
    },
    yAxis: {
      type: "value",
      ...axis,
      axisLabel: {
        ...axis.axisLabel,
        formatter: (v: number) => formatCompactCurrency(v),
      },
    },
    series: [
      {
        name: "Spend",
        type: "bar",
        itemStyle: {
          color: tokens.resolveColor("var(--chart-1)"),
          borderRadius: [2, 2, 0, 0],
        },
        data: spend,
      },
    ],
  };
  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-2">
      <Demo label="PeriodChart (ECharts canvas)" stack>
        <div className="h-48">
          <PeriodChart
            option={option}
            ariaLabel="Monthly spend sample"
            periods={periods}
            describe={(i) => formatCompactCurrency(spend[i]!)}
          />
        </div>
      </Demo>
      <Demo label="ChartSkeleton (loading frame)" stack>
        <div className="rounded-sheet border border-border p-3">
          <ChartSkeleton height={168} />
        </div>
      </Demo>
    </div>
  );
}

function VisualizationSpecimen() {
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <Visualization
        state={{ status: "loading" }}
        title="Loading"
        height={120}
      />
      <Visualization
        state={{ status: "empty" }}
        title="Empty"
        message="No spend this month"
        height={120}
        icon={ItemIcon}
      />
      <Visualization
        state={{
          status: "error",
          error: new Error("The chart request timed out"),
          onRetry: () => {},
        }}
        title="monthly spend"
        height={120}
      />
      <Visualization state={{ status: "ready" }} title="Ready" height={120}>
        <SparkBars values={[3, 5, 2, 8, 6, 9, 4]} />
      </Visualization>
    </div>
  );
}

function SparkBarsSpecimen() {
  const samples = [
    { date: "Mon", x: 0, count: 2 },
    { date: "Tue", x: 25, count: 6 },
    { date: "Fri", x: 100, count: 4 },
  ];
  const periods = samples.map((sample) => sample.date);
  const positions = new Map(samples.map(({ date, x }) => [date, x]));
  const selection = useSeriesCursor((day) => positions.has(day));
  const date = selection.cursor?.period ?? "Fri";
  const describe = (i: number) =>
    periods[i] + " · " + samples[i]?.count + " orders";
  return (
    <Demo label="Weekly, signed, flat and empty">
      <SparkLine
        label="Orders"
        periods={periods}
        positions={positions}
        date={date}
        describe={describe}
        selection={selection}
        points={samples.map(({ date, x, count }) => ({
          date,
          x,
          value: count,
        }))}
      />
      <span className="tabular-nums">{describe(periods.indexOf(date))}</span>
      <PeriodBars
        label="Net by week"
        points={[3, 0, -2, 8, 6, 9, 4].map((value, index) => ({
          period: String(index + 1),
          value,
          description: "Week " + (index + 1) + " · " + value,
        }))}
      />
      <SparkBars values={[3, 5, 2, 8, 6, 9, 4]} />
      <SparkBars values={[2, 2, 2, 2]} />
      <SparkBars values={[]} />
      <EChartSparkLine
        label="Six months of orders"
        values={[2, 5, 3, 6, 4, 8]}
        partialLast
      />
      <EChartSparkBars
        label="Weekly orders"
        values={[2, 5, 3, 6, 4, 8]}
        partialLast
        p50={4.5}
      />
      <div className="w-full max-w-md">
        <SparkStrip
          caption="Syncs a day"
          values={[3, 7, 1, 10, 7, 8, 3, 1, 9, 2]}
          periods={[
            "Dec 21",
            "Dec 22",
            "Dec 23",
            "Dec 24",
            "Dec 25",
            "Dec 26",
            "Dec 27",
            "Dec 28",
            "Dec 29",
            "Dec 30",
          ]}
          label="Syncs a day, last 10 days"
          summary="51 syncs in 10d"
          averageSuffix="/d"
          partialLast
          partialEndLabel="Today"
          color="var(--brand-work-running)"
        />
      </div>
      <EChartBulletBar
        actual={56}
        committed={12}
        target={85}
        max={100}
        label="56 settled, 12 committed, target 85"
      />
      <EChartRangePill
        min={0}
        max={90}
        low={24}
        high={60}
        p50={40}
        value={52}
        label="52, usual range 24 to 60"
      />
      <div className="w-40">
        <InlineSparkCell
          value="98.4%"
          label="7-day completion"
          values={[92, 95, 96, 94, 97, 98, 98.4]}
        />
      </div>
      <div className="flex flex-col items-end gap-1">
        <RangePillScaleHeader title="Transit" minLabel="0d" maxLabel="14d" />
        <RangePillCell
          label="4.5d · p90 11d"
          pill={
            <EChartRangePill
              min={0}
              max={14}
              low={2}
              high={11}
              p50={4.5}
              value={4.5}
              label="Median 4.5 days, p90 11 days"
            />
          }
        />
      </div>
    </Demo>
  );
}

function ComparisonSpecimen() {
  const f = useFixture();
  const [locked, setLocked] = useState(true);
  return (
    <div className="grid gap-4">
      <Demo label="LiveReadout (idle, scrub, locked and compact)" stack>
        <div className="grid gap-3 md:grid-cols-2">
          <div className="rounded-sheet border border-border p-3">
            <LiveReadout
              title="Monthly spend · 12 months"
              state="idle"
              status="Window total"
              value={formatCurrency(f.amount * 18)}
              delta="+6.4% vs prior"
              deltaTone="positive"
              context="Dec partial"
            />
          </div>
          <div className="rounded-sheet border border-border p-3">
            <LiveReadout
              title="Monthly spend"
              state={locked ? "locked" : "scrub"}
              status={locked ? "Locked · Nov 2026" : "Scrub · Nov 2026"}
              value={formatCurrency(f.amount * 3)}
              delta="-$42.10 vs Oct"
              deltaTone="destructive"
              onUnlock={() => setLocked(false)}
              action={
                !locked ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => setLocked(true)}
                  >
                    Lock
                  </Button>
                ) : undefined
              }
            />
          </div>
        </div>
        <div className="rounded-sheet border border-border p-3">
          <LiveReadout
            size="compact"
            title="Groceries"
            state="scrub"
            status="Scrub · Week 48"
            value={formatCurrency(128.4)}
            delta="steady"
            deltaTone="muted"
          />
        </div>
      </Demo>
      <WaterfallChart
        ariaLabel="Monthly cash flow"
        steps={[
          { key: "income", label: "Income", value: 4600 },
          { key: "housing", label: "Housing", value: -1900 },
          { key: "food", label: "Food", value: -560 },
          { key: "net", label: "Net", value: 0, total: true },
        ]}
      />
      <SlopeChart
        ariaLabel="Category changes"
        priorLabel="Prior"
        currentLabel="Current"
        items={[
          { key: "food", label: "Food", prior: 460, current: 560 },
          { key: "travel", label: "Travel", prior: 780, current: 310 },
          { key: "garden", label: "Garden", prior: 120, current: 230 },
        ]}
      />
    </div>
  );
}

function ActivityCalendarSpecimen() {
  return (
    <ActivityCalendarCard
      title="Meals logged"
      rowsLabel="Daily meals"
      days={Array.from({ length: 84 }, (_, i) => ({
        date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
        count: (i * 7 + (i % 3)) % 5,
      }))}
    />
  );
}

function sampleLatency(time: number) {
  return {
    time,
    value: 140 + Math.round(30 * Math.sin(time / 3) + 15 * Math.cos(time)),
  };
}

function LivelineSpecimen() {
  const [data, setData] = useState(() => {
    const now = Math.floor(Date.now() / 1000);
    return Array.from({ length: 60 }, (_, i) => sampleLatency(now - 59 + i));
  });
  useEffect(() => {
    const timer = window.setInterval(() => {
      const point = sampleLatency(Math.floor(Date.now() / 1000));
      setData((history) => [...history.slice(-59), point]);
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <LivelineCard
      title="Tool latency"
      allowPauseToggle
      ariaLabel="Tool latency in milliseconds, simulated stream"
      formatValue={(value) => Math.round(value) + " ms"}
      data={data}
      value={data.at(-1)?.value ?? 0}
    />
  );
}

function AllocationBarSpecimen() {
  const parts = [
    { id: "labor", value: 40, color: "var(--chart-1)" },
    { id: "labor", value: 12, color: "var(--chart-1)", faded: true },
    { id: "materials", value: 24, color: "var(--chart-2)" },
    { id: "fees", value: 1, color: "var(--chart-3)" },
  ];
  return (
    <div className="grid max-w-md gap-4">
      <AllocationBar segments={parts} scale={100} marker={84} />
      <AllocationBar segments={parts} scale={100} activeId="labor" />
      <AllocationBar
        track={false}
        className="h-5"
        scale={100}
        segments={[
          { id: "paid", value: 45, color: "var(--chart-1)" },
          {
            id: "extra",
            value: 20,
            color: "var(--chart-4)",
            pattern: "dots",
          },
          {
            id: "markup",
            value: 10,
            color: "var(--chart-4)",
            pattern: "hatch",
          },
        ]}
      />
      <AllocationBar segments={[]} scale={0} />
    </div>
  );
}

function MeterBarSpecimen() {
  return (
    <div className="grid max-w-xs gap-3">
      <MeterBar value={3} max={10} />
      <MeterBar value={7} max={10} size="xs" />
      <MeterBar value={10} max={10} color="var(--chart-3)" />
      <MeterBar value={0} max={0} />
    </div>
  );
}

function nutrition(kcal: number): NutritionEstimate {
  const unavailable = { status: "unavailable", reason: "no_data" } as const;
  const known = (value: number) =>
    ({
      status: "complete",
      lower: value,
      upper: value,
      coverage: { covered: 3, total: 3 },
    }) as const;
  // SAFETY: TIER1_NUTRIENT_KEYS enumerates every NutritionEstimate key; fromEntries widens to string keys.
  return {
    ...Object.fromEntries(TIER1_NUTRIENT_KEYS.map((key) => [key, unavailable])),
    kcal: known(kcal),
    fat: known(18),
    carbs: known(64),
    protein: known(22),
  } as NutritionEstimate;
}

function NutritionBarsSpecimen() {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <NutritionBars
        ingredients={[]}
        nutrition={nutrition(520)}
        basisLabel="per serving"
      />
      <NutritionBars
        ingredients={[]}
        nutrition={null}
        basisLabel="per serving"
      />
    </div>
  );
}

const GRAPH: GraphData = {
  nodes: [
    { id: "PRJ-2K8D", name: "Spring garden", kind: "project" },
    { id: "TSK-4M7Q", name: "Order seeds", kind: "task" },
    { id: "TSK-9H3W", name: "Prep raised bed", kind: "task" },
    { id: "TSK-6R2B", name: "Plant tomatoes", kind: "task" },
  ],
  edges: [
    { source: "PRJ-2K8D", target: "TSK-4M7Q", kind: "hierarchy" },
    { source: "PRJ-2K8D", target: "TSK-9H3W", kind: "hierarchy" },
    { source: "TSK-4M7Q", target: "TSK-6R2B", kind: "dependency" },
    { source: "TSK-9H3W", target: "TSK-6R2B", kind: "dependency" },
  ],
};

const GRAPH_FILTERS: GraphFilters = {
  direction: "all",
  hideCompleted: false,
  hideUnconnected: false,
  reduceEdges: false,
  grouped: false,
};

function DependencyGraphSpecimen() {
  return (
    <div className="h-112 overflow-hidden rounded-well border border-border">
      <DependencyGraphViewer data={GRAPH} filters={GRAPH_FILTERS} />
    </div>
  );
}

function NetworkChartSpecimen() {
  return (
    <NetworkChart
      height={260}
      summary="Three vendors linked by shared products."
      data={{
        nodes: [
          {
            id: "a",
            label: "Corner Market",
            color: "var(--chart-1)",
            size: 24,
          },
          {
            id: "b",
            label: "Hill Hardware",
            color: "var(--chart-2)",
            size: 16,
          },
          { id: "c", label: "Seed Co-op", color: "var(--chart-3)", size: 12 },
        ],
        links: [
          { source: "a", target: "b", weight: 2 },
          { source: "a", target: "c", weight: 1 },
        ],
      }}
    />
  );
}

type Place = { kind: "room" | "shelf" };

function TreeOutlineSpecimen() {
  const f = useFixture();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(["kitchen"]),
  );
  const [selected, setSelected] = useState<string | undefined>("shelf-b");
  return (
    <TreeOutline<Place>
      label="Locations"
      nodes={[
        {
          id: "kitchen",
          name: "Kitchen",
          data: { kind: "room" },
          children: [
            { id: "shelf-a", name: "Shelf A", data: { kind: "shelf" } },
            { id: "shelf-b", name: f.locationPath, data: { kind: "shelf" } },
          ],
        },
        {
          id: "garage",
          name: "Garage",
          data: { kind: "room" },
          children: [
            { id: "freezer", name: "Freezer drawer", data: { kind: "shelf" } },
          ],
        },
      ]}
      expandedIds={expanded}
      onToggle={(id) => setExpanded((current) => toggleInSet(current, id))}
      selectedId={selected}
      onSelect={setSelected}
    />
  );
}

function TreeStatusRowSpecimen() {
  return (
    <div className="grid max-w-sm gap-1" role="tree" aria-label="Status rows">
      <TreeStatusRow status={{ kind: "loading" }} />
      <TreeStatusRow
        status={{
          kind: "more",
          remaining: 14,
          loading: false,
          loadMore: () => {},
        }}
      />
      <TreeStatusRow
        status={{
          kind: "error",
          error: new Error("Children failed to load"),
          retry: () => {},
        }}
      />
    </div>
  );
}

function TreeNodeCellSpecimen() {
  const f = useFixture();
  const [expanded, setExpanded] = useState(true);
  const toggle = () => setExpanded((current) => !current);

  return (
    <Demo
      label="Expandable branch and nested leaves"
      stack
      className="max-w-sm"
    >
      <TreeExpandAllButton
        allExpanded={expanded}
        hasExpandable
        onToggleAll={toggle}
      />
      <div className="divide-y divide-border rounded-well border border-border">
        <TreeNodeCell
          depth={0}
          canExpand
          isExpanded={expanded}
          onToggle={toggle}
          childCount={2}
        >
          {f.locationPath}
        </TreeNodeCell>
        {expanded ? (
          <>
            <TreeNodeCell
              depth={1}
              canExpand={false}
              isExpanded={false}
              onToggle={toggle}
            >
              {f.productName}
            </TreeNodeCell>
            <TreeNodeCell
              depth={1}
              canExpand={false}
              isExpanded={false}
              onToggle={toggle}
              dimmed
            >
              Basmati rice
            </TreeNodeCell>
          </>
        ) : null}
      </div>
    </Demo>
  );
}

const WEIGHT_GRAMS = 650;
const WEIGHT_PRESENTATION: QuantityPresentation = {
  ...buildWeightPresentation(WEIGHT_GRAMS),
  package: {
    size: { value: 500, unit: "g" },
    basisPerPackage: 500,
    noun: "bag",
    productId: null,
    packagePrice: 3.5,
    otherSizes: [{ value: 1000, unit: "g" }],
  },
};

function QuantityDisplaySpecimen() {
  const [preference, setPreference] = useState<UnitSystemPreference>("auto");

  return (
    <Demo label="Recipe quantity and whole packages" stack>
      <UnitSystemSwitch value={preference} onValueChange={setPreference} />
      <div className="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1 text-sm">
        <span className="text-muted-foreground">Needed</span>
        <QuantityDisplay
          value={WEIGHT_GRAMS}
          basisUnit="g"
          presentation={WEIGHT_PRESENTATION}
          preference={preference}
        />
        <span className="text-muted-foreground">To buy</span>
        <PackageBuyDisplay
          shortfall={WEIGHT_GRAMS}
          basisUnit="g"
          presentation={WEIGHT_PRESENTATION}
          preference={preference}
        />
      </div>
    </Demo>
  );
}

function DualCostDisplaySpecimen() {
  const summary = computeDualCost([
    { estimatedCost: 4.55, checkoutCost: 7 },
    { estimatedCost: 2.75, checkoutCost: 2.75 },
    { estimatedCost: null },
  ]);

  return (
    <>
      <Demo label="Whole-package checkout and price coverage">
        <DualCostSummaryInline summary={summary} />
      </Demo>
      <Demo label="Per-item estimate, with and without leftovers">
        <DualCostCell usedCost={4.55} checkoutCost={7} />
        <DualCostCell usedCost={2.75} checkoutCost={2.75} />
      </Demo>
    </>
  );
}

function CurrencyValueSpecimen() {
  const f = useFixture();
  return (
    <div className="grid gap-3">
      <Demo label="Credit, debit, zero, untoned">
        <CurrencyValue value={f.amount} />
        <CurrencyValue value={-42.5} />
        <CurrencyValue value={0} />
        <CurrencyValue value={f.amount} tone={false} />
        <CurrencyValue value={0.0042} decimals={4} />
      </Demo>
      <Demo label="CurrencyTooltip">
        <CurrencyTooltip
          label="Net spend"
          details="$18.49 before a $2.00 refund"
        >
          <span className="font-mono tabular-nums underline decoration-dotted">
            $16.49
          </span>
        </CurrencyTooltip>
      </Demo>
    </div>
  );
}

function SourceMoneySubtextSpecimen() {
  return (
    <Demo label="Estimated, settled and inline" stack>
      <SourceMoneySubtext
        sourceCurrency="JPY"
        sourceMinor={129_900}
        fxStatus="estimated"
        fxRate={0.0067}
        showRate
      />
      <SourceMoneySubtext
        sourceCurrency="EUR"
        sourceMinor={1849}
        fxStatus="settled"
        fxRate={1.08}
      />
      <SourceMoneySubtext
        sourceCurrency="GBP"
        sourceMinor={2500}
        fxStatus="manual"
        fxRate={1.27}
        inline
      />
    </Demo>
  );
}

function AiCostSpecimen() {
  return (
    <Demo label="Charged below standard, unpriced">
      <AiCost cost={{ standardCost: 0.0184, chargedCost: 0.0092 }} />
      <AiCost
        cost={{ standardCost: null, chargedCost: null }}
        note="Model not priced"
      />
    </Demo>
  );
}

function ScalarValueSpecimen() {
  return (
    <Demo label="Number and rendered scalars">
      <NumberValue value={1_280} />
      <NumberValue value={-4.2} />
      <span>{renderScalarValue({ kind: "boolean", raw: true })}</span>
      <span>
        {renderScalarValue({ kind: "date", raw: "2026-11-30", due: true })}
      </span>
      <span>{renderScalarValue({ kind: "empty", raw: null }, "detail")}</span>
    </Demo>
  );
}

function StackedValueSpecimen() {
  const f = useFixture();
  return (
    <div className="w-56">
      <StackedValue primary={f.productName} secondary={f.locationPath} />
    </div>
  );
}

function InspectableValueSpecimen() {
  return (
    <InspectableValue value="0.3333333333">
      <span className="font-mono tabular-nums">0.33</span>
    </InspectableValue>
  );
}

function CopyableShortcodeSpecimen() {
  const f = useFixture();
  return (
    <Demo label="Product and recipe codes">
      <CopyableShortcode code={f.productCode} />
      <CopyableShortcode code={f.recipeCode} />
    </Demo>
  );
}

function MiddleTruncateSpecimen() {
  const f = useFixture();
  return (
    <div className="grid w-56 gap-2">
      <MiddleTruncate text={f.productName} />
      <MiddleTruncate text="0 12345 67890 5" code />
      <MiddleTruncate text="ORDER-112-4839201-7730041" code />
    </div>
  );
}

function DateDisplaySpecimen() {
  return (
    <Demo label="Timestamp, span, due, stacked" stack>
      <DateDisplay timestamp="2026-11-02T15:04:00Z" />
      <DateDisplay start="2026-12-01" end="2026-12-14" />
      <DateDisplay start="2026-10-01" due />
      <DateDisplay timestamp="2026-11-02T15:04:00Z" stacked clock="day" />
    </Demo>
  );
}

function CalendarSpecimen() {
  const [selected, setSelected] = useState<Date | undefined>(
    () => new Date(2026, 11, 8),
  );
  return (
    <Calendar
      mode="single"
      selected={selected}
      onSelect={setSelected}
      defaultMonth={new Date(2026, 11, 1)}
      className="w-fit rounded-sheet border border-border"
    />
  );
}

function DatePickerInputSpecimen() {
  const [value, setValue] = useState<string | null>("2026-12-08");
  return (
    <div className="grid max-w-xs gap-2">
      <DatePickerInput
        aria-label="Bought on"
        value={value}
        onChange={setValue}
        clearable
      />
      <DatePickerInput
        aria-label="Disabled date"
        value={null}
        onChange={() => {}}
        disabled
      />
    </div>
  );
}

function DateSpanInputSpecimen() {
  const id = useId();
  const [span, setSpan] = useState<{
    start: string | null;
    end: string | null;
  }>({
    start: "2026-12-01",
    end: "2026-12-14",
  });
  return (
    <div className="max-w-xs">
      <DateSpanInput
        id={id}
        label="Due"
        start={span.start}
        end={span.end}
        onChange={setSpan}
      />
    </div>
  );
}

function DateRangeShortcutsSpecimen() {
  const [picked, setPicked] = useState<{
    dateFrom?: string;
    dateTo?: string;
  } | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <DateRangeShortcuts onSelect={setPicked} />
      <p className="text-sm text-muted-foreground" aria-live="polite">
        {picked === null
          ? "Pick a range."
          : picked.dateFrom && picked.dateTo
            ? `${formatPlainDate(picked.dateFrom)} to ${formatPlainDate(picked.dateTo)}`
            : "All time"}
      </p>
    </div>
  );
}

const MATRIX_SAMPLE_NODES: MatrixTreeNode<{
  name: string;
  count: number;
  net: number;
  mappedCol: string;
  splits: Record<string, number>;
}>[] = [
  {
    id: "food",
    parentId: null,
    data: {
      name: "Food",
      count: 142,
      net: 2420,
      mappedCol: "groceries",
      splits: { groceries: 2180, coffee: 240 },
    },
  },
  {
    id: "produce",
    parentId: "food",
    data: {
      name: "Produce",
      count: 68,
      net: 1140,
      mappedCol: "groceries",
      splits: { groceries: 1140 },
    },
  },
  {
    id: "beans",
    parentId: "food",
    data: {
      name: "Coffee beans",
      count: 14,
      net: 240,
      mappedCol: "coffee",
      splits: { coffee: 210, groceries: 30 },
    },
  },
  {
    id: "household",
    parentId: null,
    data: {
      name: "Household",
      count: 46,
      net: 680,
      mappedCol: "supplies",
      splits: { supplies: 560, groceries: 120 },
    },
  },
];

function HierarchicalSheetSpecimen() {
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(["food"]),
  );
  const [detailRowId, setDetailRowId] = useState<string | null>("beans");
  const rows = useMemo(
    () => flattenMatrixTree(MATRIX_SAMPLE_NODES, { expandedIds: expanded }),
    [expanded],
  );
  return (
    <HierarchicalSheet
      ariaLabel="Sample category sheet"
      rows={rows}
      treeColumnHeader="Hierarchy"
      renderTreeCell={(row) => row.data.name}
      onToggleExpand={(id) =>
        setExpanded((current) => toggleInSet(current, id))
      }
      selectedRowId={detailRowId}
      expandedDetailRowId={detailRowId}
      onRowClick={(row) =>
        setDetailRowId((current) => (current === row.id ? null : row.id))
      }
      columns={[
        {
          id: "count",
          header: "Items",
          align: "right",
          cell: (row) => row.data.count,
        },
        {
          id: "net",
          header: "Net",
          align: "right",
          cell: (row) => formatCurrency(row.data.net, 2, { fixedCents: true }),
        },
      ]}
      renderRowDetail={(row) => (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span>
            Inline detail drawer for <strong>{row.data.name}</strong>
          </span>
          <span className="font-mono text-muted-foreground tabular-nums">
            {formatCurrency(row.data.net, 2, { fixedCents: true })}
          </span>
        </div>
      )}
      footer={
        <>
          <span>Total: {formatCurrency(3100, 2, { fixedCents: true })}</span>
          <span>Click any row to toggle its inline drawer</span>
        </>
      }
    />
  );
}

function RelationalMatrixSpecimen() {
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(["food"]),
  );
  const [selection, setSelection] = useState<RelationalMatrixSelection>({
    rowId: "household",
    columnKey: "groceries",
  });
  const rows = useMemo(
    () => flattenMatrixTree(MATRIX_SAMPLE_NODES, { expandedIds: expanded }),
    [expanded],
  );
  const columns = [
    {
      key: "groceries",
      groupKey: "food-group",
      title: "Groceries",
      exportLabel: "Groceries",
      data: { label: "Groceries", emoji: "🥬" },
    },
    {
      key: "coffee",
      groupKey: "food-group",
      title: "Coffee & Tea",
      exportLabel: "Coffee & Tea",
      data: { label: "Coffee & Tea", emoji: "☕" },
    },
    {
      key: "dining",
      groupKey: "food-group",
      title: "Dining Out",
      exportLabel: "Dining Out",
      data: { label: "Dining Out", emoji: "🍽️" },
    },
    {
      key: "supplies",
      groupKey: "home-group",
      title: "Cleaning & Supplies",
      exportLabel: "Cleaning & Supplies",
      data: { label: "Cleaning & Supplies", emoji: "🧽" },
    },
    {
      key: "hardware",
      groupKey: "home-group",
      title: "Tools & Hardware",
      exportLabel: "Tools & Hardware",
      data: { label: "Tools & Hardware", emoji: "🛠️" },
    },
    {
      key: "furniture",
      groupKey: "home-group",
      title: "Furniture & Decor",
      exportLabel: "Furniture & Decor",
      data: { label: "Furniture & Decor", emoji: "🪑" },
    },
    {
      key: "software",
      groupKey: "digital-group",
      title: "Software & Cloud",
      exportLabel: "Software & Cloud",
      data: { label: "Software & Cloud", emoji: "💾" },
    },
  ];

  const groupNames: Record<string, string> = {
    "food-group": "Food & Drink",
    "home-group": "Home",
    "digital-group": "Digital",
  };

  return (
    <div className="space-y-3">
      <RelationalMatrix
        cornerLabel="Item category"
        rows={rows}
        columns={columns}
        valueModeLabel="$"
        getRowExportLabel={(row) => row.data.name}
        leadingColumns={[
          {
            key: "items",
            header: "Items",
            align: "right",
            cell: (row) => row.data.count,
          },
        ]}
        renderRowHeader={(row) => row.data.name}
        onToggleRowExpand={(id) =>
          setExpanded((current) => toggleInSet(current, id))
        }
        renderGroupHeader={(groupKey) => groupNames[groupKey] ?? groupKey}
        renderColumnHeader={(col) => (
          <span className="inline-flex min-w-0 items-center gap-1">
            <span aria-hidden="true">{col.data.emoji}</span>
            <span className="truncate">{col.data.label}</span>
          </span>
        )}
        getCell={(row, col) => {
          const amount = row.data.splits[col.key];
          if (!amount) return null;
          return {
            content: formatCompactMatrixCurrency(amount),
            exportText: formatCurrency(amount, 0),
            numericValue: amount,
            tone: row.data.mappedCol === col.key ? "positive" : "warning",
          };
        }}
        selection={selection}
        onClearSelection={() => setSelection({ rowId: null, columnKey: null })}
        onSelect={setSelection}
      />
      <MatrixSlicePanel
        title={`Slice: ${selection.rowId ?? "All rows"} × ${selection.columnKey ?? "All columns"}`}
        onClose={() => setSelection({ rowId: null, columnKey: null })}
      >
        <p className="text-xs text-muted-foreground">
          Green cells match the configured mapping; amber cells highlight actual
          spend landing in another bucket. Try 45°/Flat headers, % Row / % Col,
          Shift+click column sort, arrow keys, and Copy TSV.
        </p>
      </MatrixSlicePanel>
    </div>
  );
}

export const dataInkSpecimens: SpecimenRenderers<"data-ink"> = {
  "entity-table": EntityTableSpecimen,
  "data-table-pagination": DataTablePaginationSpecimen,
  "data-table-view-options": DataTableViewOptionsSpecimen,
  "column-presentation": ColumnPresentationSpecimen,
  "section-header": SectionHeaderSpecimen,
  "static-table": StaticTableSpecimen,
  "cell-visual": CellVisualSpecimen,
  "cell-edit-trigger": CellEditTriggerSpecimen,
  "cell-editor-overlay": CellEditorOverlaySpecimen,
  "table-cell-workbench": TableCellWorkbenchSpecimen,
  "bulk-action-bar": BulkActionBarSpecimen,
  "filter-bar": FilterBarSpecimen,
  "indexed-sections": IndexedSectionsSpecimen,
  "chart-card": ChartCardSpecimen,
  "sunburst-chart": SunburstChartSpecimen,
  "chart-kit": ChartKitSpecimen,
  "waffle-chart": WaffleChartSpecimen,
  echarts: EChartSpecimen,
  "chart-comparisons": ComparisonSpecimen,
  "activity-calendar-card": ActivityCalendarSpecimen,
  "liveline-chart": LivelineSpecimen,
  visualization: VisualizationSpecimen,
  "spark-bars": SparkBarsSpecimen,
  "meter-bar": MeterBarSpecimen,
  "allocation-bar": AllocationBarSpecimen,
  "nutrition-bars": NutritionBarsSpecimen,
  "hierarchical-sheet": HierarchicalSheetSpecimen,
  "relational-matrix": RelationalMatrixSpecimen,
  "dependency-graph": DependencyGraphSpecimen,
  "network-chart": NetworkChartSpecimen,
  "tree-outline": TreeOutlineSpecimen,
  "tree-node-cell": TreeNodeCellSpecimen,
  "tree-status-row": TreeStatusRowSpecimen,
  "currency-value": () => (
    <div className="space-y-3">
      <CurrencyValueSpecimen />
      <SourceMoneySubtextSpecimen />
    </div>
  ),
  "dual-cost-display": DualCostDisplaySpecimen,
  "quantity-display": QuantityDisplaySpecimen,
  "ai-cost": AiCostSpecimen,
  "scalar-value": ScalarValueSpecimen,
  "stacked-value": StackedValueSpecimen,
  "inspectable-value": InspectableValueSpecimen,
  "copyable-shortcode": CopyableShortcodeSpecimen,
  "middle-truncate": MiddleTruncateSpecimen,
  "date-display": DateDisplaySpecimen,
  calendar: CalendarSpecimen,
  "date-picker-input": DatePickerInputSpecimen,
  "date-span-input": () => (
    <div className="space-y-3">
      <DateSpanInputSpecimen />
      <DateRangeShortcutsSpecimen />
    </div>
  ),
};
