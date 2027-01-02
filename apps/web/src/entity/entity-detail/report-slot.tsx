import { slotActionsOf } from "@cubby/schemas/entity-report";
import type {
  EntityReportInput,
  ReportBlock,
  ReportRowState,
} from "@cubby/schemas/entity-report";
import { fillCopy, SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import {
  type QueryClient,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { cn } from "cn";
import {
  Fragment,
  type MouseEvent,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { toast } from "sonner";

import { VerbMenuItem } from "~/entity/actions/action-verb-ui";
import { useDeleteEntityAction } from "~/entity/actions/delete-entity-action";
import { EntityActionClipboardContext } from "~/entity/actions/entity-action-runtime";
import { ReportRefLink } from "~/entity/components/report-ref-link";
import { detailEditRequest } from "~/entity/editing/editor-requests";
import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import { useEntityActionCommands } from "~/entity/editing/use-entity-commands";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { reportFigureIcon } from "~/entity/report-figure-icon";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { relativeDay } from "~/lib/date-span";
import { savedSentryEventId, sentryEventUrl } from "~/lib/error-diagnostics";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { householdLocalDate } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { AllocationBar } from "~/ui/data-ink/allocation-bar";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { SparkStrip } from "~/ui/data-ink/spark-echarts";
import { useCoarsePointer } from "~/ui/data-ink/table/row-activity";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { type PhoneRow, PhoneRows } from "~/ui/domain/phone-rows";
import { RecordDetail } from "~/ui/domain/record-list";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Alert, AlertDescription } from "~/ui/primitives/alert";
import { buttonVariants } from "~/ui/primitives/button";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "~/ui/primitives/dropdown-menu";
import { EmptyState } from "~/ui/primitives/empty-state";
import { EnumPill } from "~/ui/primitives/enum-pill";
import { showErrorToast } from "~/ui/primitives/error-details";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { LazyMoreMenu } from "~/ui/surfaces/more-menu-trigger";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { DetailAction, reportDetailActionsFor } from "./detail-action-bar";
import { useReportSectionLoad } from "./detail-slots";
import { HeldRows } from "./page/held-rows";
import {
  PageLoadsProvider,
  type SharedReportEntry,
  usePageReport,
  usePageSectionReporter,
  usePublishedPageLoads,
} from "./page/page-loads-context";
import { PageNotice } from "./page/page-notice";
import { RecordsBlockView, RecordsDetailActions } from "./records-block";
import { TONE_TEXT } from "./records-ledger";
import { reportIsEmpty } from "./report-empty";
import { reportFailureOf } from "./report-failure";
import { isCutTo } from "./report-limit";
import { ReportVerb } from "./report-verb";

type RecordReportInput = Omit<EntityReportInput, "scope"> & { id: string };

/** A report on its way: one quiet line in its section, never a grey box. */
function ReportPending() {
  return <LoadingLine className="h-(--table-row-height)" />;
}

const TONE_COLOR = {
  positive: "var(--positive)",
  warning: "var(--warning)",
  destructive: "var(--destructive)",
  muted: "var(--muted-foreground)",
} as const;

const formatValue = (value: number, format: "money" | "count" | "text") =>
  format === "money" ? formatCurrency(value) : String(value);

function Stats({
  block,
  scope,
}: {
  block: Extract<ReportBlock, { kind: "stats" }>;
  scope?: string;
}) {
  return (
    <KeyNumbers
      layout="inline"
      label={block.title ?? "Figures"}
      items={block.figures.map((figure) => ({
        label: figure.label,
        icon: reportFigureIcon(figure),
        change:
          scope === undefined
            ? undefined
            : {
                identity: `${scope}:${figure.label}`,
                value: figure.format === "text" ? figure.text : figure.value,
              },
        tone: figure.tone,
        money: figure.format === "money",
        value:
          figure.format === "text" ? (
            (figure.text ?? "—")
          ) : figure.value == null ? (
            "—"
          ) : figure.format === "money" ? (
            <CurrencyValue value={figure.value} />
          ) : (
            formatValue(figure.value, figure.format)
          ),
      }))}
    />
  );
}

type ChartBlock = Extract<ReportBlock, { kind: "chart" }>;
type ChartEntry = ChartBlock["series"][number];

/** Labels can repeat, so a part's place in the server's order completes its key. */
const keyedSeries = (block: ChartBlock) =>
  block.series.map((entry, index) => ({
    entry,
    id: `${index}:${entry.label}`,
  }));

/** Each part's own hue, as Apple's category ramp, unless the server gave it a tone. */
const partColor = (entry: ChartEntry, index: number) =>
  entry.tone ? TONE_COLOR[entry.tone] : `var(--chart-${(index % 8) + 1})`;

function ChartEntryLabel({ entry }: { entry: ChartEntry }) {
  return entry.ref ? (
    <ReportRefLink reference={entry.ref} text={entry.label} />
  ) : (
    entry.label
  );
}

/** One segmented bar against the estimate, then each part in words. */
function StackChart({ block }: { block: ChartBlock }) {
  const [active, setActive] = useState<string | null>(null);
  const parts = keyedSeries(block).map(({ entry, id }, index) => ({
    entry,
    id,
    color: partColor(entry, index),
  }));
  const total = parts.reduce(
    (sum, { entry }) => sum + Math.max(0, entry.value),
    0,
  );
  return (
    <>
      <AllocationBar
        // The larger of the two, so the marker stays on the bar once spend overruns it.
        scale={Math.max(block.marker ?? 0, total)}
        marker={block.marker}
        activeId={active}
        onActivate={setActive}
        segments={parts.map(({ entry, id, color }) => ({
          id,
          value: entry.value,
          color,
        }))}
      />
      {block.marker != null && (
        <Description size="xs">
          {SHARED_COPY.reportChart.markerNote}
        </Description>
      )}
      <ul className="text-xs">
        {parts.map(({ entry, id, color }) => (
          <li
            key={id}
            tabIndex={entry.ref ? undefined : 0}
            className={cn(
              "flex min-h-7 items-center gap-2 rounded-chip outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active === id && "bg-well",
            )}
            onPointerEnter={() => setActive(id)}
            onPointerLeave={() => setActive(null)}
            onFocusCapture={() => setActive(id)}
            onBlurCapture={() => setActive(null)}
          >
            <ChartSwatch color={color} />
            <span className="min-w-0 flex-1 truncate">
              <ChartEntryLabel entry={entry} />
            </span>
            <span className="font-mono tabular-nums">
              {formatValue(entry.value, block.format)}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

/** The server's order along the axis, its extremes in words, and every point on request. */
function LineChart({ block }: { block: ChartBlock }) {
  const { series, format } = block;
  const labels = series.map(({ label }) => label);
  const values = series.map(({ value }) => value);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const text = (index: number) => formatValue(values[index] ?? 0, format);
  return (
    <>
      <SparkStrip
        kind="line"
        caption={block.title ?? "Trend"}
        label={block.title ?? "Trend"}
        values={values}
        // The cursor finds a point by its key, so a repeated label takes its place too.
        periods={
          new Set(labels).size === labels.length
            ? labels
            : labels.map((label, index) => `${index}:${label}`)
        }
        describe={(index) => `${labels[index] ?? ""}, ${text(index)}`}
        formatAxisLabel={(_, index) => labels[index] ?? ""}
        summary={
          low < high
            ? fillCopy(SHARED_COPY.reportChart.extent, {
                low: formatValue(low, format),
                high: formatValue(high, format),
              })
            : text(values.length - 1)
        }
        meta={false}
        height={120}
      />
      <RecordDetail summary={SHARED_COPY.reportChart.values} keepFolded>
        <ul className="text-xs">
          {keyedSeries(block).map(({ entry, id }) => (
            <li key={id} className="flex justify-between gap-2 py-0.5">
              <ChartEntryLabel entry={entry} />
              <span className="font-mono tabular-nums">
                {formatValue(entry.value, format)}
              </span>
            </li>
          ))}
        </ul>
      </RecordDetail>
    </>
  );
}

/** Ranked amounts, each with its own bar. */
function BarChart({ block }: { block: ChartBlock }) {
  const max = Math.max(...block.series.map(({ value }) => Math.abs(value)), 1);
  return (
    <Stack as="ul" gap="xs">
      {keyedSeries(block).map(({ entry, id }) => (
        <li key={id} className="text-xs">
          <Row align="center" justify="between">
            <span className="truncate pr-2">
              <ChartEntryLabel entry={entry} />
            </span>
            <span className="font-mono tabular-nums">
              {formatValue(entry.value, block.format)}
            </span>
          </Row>
          <MeterBar
            value={Math.abs(entry.value)}
            max={max}
            size="xs"
            color={entry.tone && TONE_COLOR[entry.tone]}
          />
        </li>
      ))}
    </Stack>
  );
}

/** The mark the server names: parts of a whole, points along an axis, or ranked bars. */
function Chart({ block }: { block: ChartBlock }) {
  const empty = block.series.length === 0;
  return (
    <figure
      className="flex min-w-0 flex-col gap-1.5"
      aria-label={block.title ?? block.caption}
    >
      {/* A line's own header carries its title beside the reading. */}
      {block.title && (empty || block.mark !== "line") ? (
        <Eyebrow>{block.title}</Eyebrow>
      ) : null}
      {empty ? (
        <EmptyState size="inline">{SHARED_COPY.reportChart.noData}</EmptyState>
      ) : block.mark === "stack" ? (
        <StackChart block={block} />
      ) : block.mark === "line" ? (
        <LineChart block={block} />
      ) : (
        <BarChart block={block} />
      )}
      {block.caption ? (
        <figcaption className="text-xs text-muted-foreground">
          {block.caption}
        </figcaption>
      ) : null}
    </figure>
  );
}

const TABLE_STATUS_STAGE = {
  done: "done",
  running: "working",
  warning: "needs_you",
  failed: "stuck",
  skipped: "ended",
  not_reached: "waiting",
} as const satisfies Record<
  ReportRowState,
  import("@cubby/schemas/field-provenance").RecordStage
>;

type TableBlock = Extract<ReportBlock, { kind: "table" }>;
type TableRowItem = TableBlock["rows"][number];
type SavedPriceTarget = NonNullable<TableRowItem["savedPrices"]>[number];

const NOT_AVERAGED_SUFFIX = " · not averaged";

function keepsNativeContextMenu(event: MouseEvent<HTMLElement>) {
  if (event.shiftKey) return true;
  if (
    event.target instanceof Element &&
    event.target.closest("input, textarea, [contenteditable=true]")
  )
    return true;
  return window.getSelection()?.isCollapsed === false;
}

function TableCellValue({
  row,
  index,
  today,
}: {
  row: TableRowItem;
  index: number;
  today: string;
}) {
  const text = row.cells[index] ?? "";
  const presentation = row.presentation?.[String(index)];
  if (row.date?.column === index && text && text !== "—")
    return (
      <span className="block">
        <span className="block whitespace-nowrap">{text}</span>
        <span
          className="block text-2xs leading-tight whitespace-nowrap text-muted-foreground"
          suppressHydrationWarning
        >
          {relativeDay(row.date.day, today, "compact")}
        </span>
      </span>
    );
  if (presentation?.kind === "status")
    return (
      <EnumPill
        optionRole="status"
        stage={TABLE_STATUS_STAGE[presentation.state]}
      >
        {text}
      </EnumPill>
    );
  if (presentation?.kind === "links")
    return (
      <Stack gap="xs">
        <ShortcodeProse>{text}</ShortcodeProse>
        <Row wrap gap="sm">
          {presentation.links.map((link) => (
            <a
              key={link.href}
              href={link.href}
              className="text-link underline-offset-2 hover:underline"
            >
              {link.label}
            </a>
          ))}
        </Row>
        {presentation.note ? (
          <p className="max-w-prose text-xs text-muted-foreground">
            Selection criteria: {presentation.note}
          </p>
        ) : null}
      </Stack>
    );
  if (presentation?.kind === "figure") {
    if (text.endsWith(NOT_AVERAGED_SUFFIX)) {
      return (
        <span className="block">
          <span className="block font-mono tabular-nums">
            {text.slice(0, -NOT_AVERAGED_SUFFIX.length)}
          </span>
          <span className="block font-sans text-2xs leading-tight font-normal text-muted-foreground">
            not averaged
          </span>
        </span>
      );
    }
    return <span className="font-mono tabular-nums">{text}</span>;
  }
  if (presentation?.kind === "records")
    return presentation.records.length === 0 ? (
      <span className="text-muted-foreground">{text}</span>
    ) : (
      // A pill's own baseline is its mark's. The empty text gives the cell the
      // baseline its neighbours' words sit on.
      <Row
        as="span"
        align="center"
        wrap
        gap="xs"
        className="before:-me-1 before:content-['\200b']"
      >
        {presentation.records.map(({ label, ref }) => (
          <ReportRefLink key={ref.id} reference={ref} text={label} />
        ))}
      </Row>
    );
  return <ShortcodeProse>{text}</ShortcodeProse>;
}

/** Shared row-menu actions, edit dialog, and delete confirmation for saved Prices in report tables. */
function useReportTableSavedPriceActions() {
  const queryClient = useQueryClient();
  const clipboard = useContext(EntityActionClipboardContext);
  const priceActions = useEntityActionCommands("price");
  const [editTargetId, setEditTargetId] = useState<string | null>(null);
  const deletePrice = useDeleteEntityAction("price", undefined, {
    navigateOnSuccess: false,
  });
  const [toggling, setToggling] = useState(false);

  const editRequest = useMemo(
    () =>
      editTargetId
        ? detailEditRequest(queryClient, "price", { id: editTargetId })
        : null,
    [editTargetId, queryClient],
  );

  const handleToggleEstimated = async (target: SavedPriceTarget) => {
    const nextEstimated = !target.estimated;
    setToggling(true);
    try {
      await priceActions.updateAction(
        { id: target.id, data: { estimated: nextEstimated } },
        "full",
      );
      toast.success(
        nextEstimated ? "Marked as estimate" : "Marked as a real price",
      );
    } catch (error) {
      showErrorToast(error, "Failed to update price");
    } finally {
      setToggling(false);
    }
  };

  const renderTargetItems = (
    target: SavedPriceTarget,
    separateDelete: boolean,
  ) => (
    <>
      <VerbMenuItem
        verb="edit"
        onSelect={(event) => {
          event.stopPropagation();
          setEditTargetId(target.id);
        }}
      />
      <VerbMenuItem
        verb={target.estimated ? "markAsRealPrice" : "markAsEstimate"}
        disabled={toggling}
        onSelect={(event) => {
          event.stopPropagation();
          void handleToggleEstimated(target);
        }}
      />
      <VerbMenuItem
        verb="copyCode"
        onSelect={(event) => {
          event.stopPropagation();
          void clipboard.copyShortcodes([target.id]);
        }}
      />
      {separateDelete ? <DropdownMenuSeparator /> : null}
      <VerbMenuItem
        verb="delete"
        onSelect={(event) => {
          event.stopPropagation();
          void deletePrice.run?.([{ id: target.id, name: target.label }]);
        }}
      />
    </>
  );

  const menuItems = (targets: readonly SavedPriceTarget[]) => {
    if (targets.length === 1) {
      return renderTargetItems(targets[0]!, true);
    }
    return targets.map((target, index) => (
      <Fragment key={target.id}>
        {index > 0 ? <DropdownMenuSeparator /> : null}
        <DropdownMenuGroup>
          <DropdownMenuLabel>{target.label}</DropdownMenuLabel>
          {renderTargetItems(target, false)}
        </DropdownMenuGroup>
      </Fragment>
    ));
  };

  const dialogs = (
    <>
      {editRequest ? (
        <EntityEditDialog<"price">
          open
          onOpenChange={(open) => {
            if (!open) setEditTargetId(null);
          }}
          request={editRequest}
        />
      ) : null}
      {deletePrice.dialog}
    </>
  );

  return { menuItems, dialogs };
}

/** A column whose every filled cell is a figure (money, a count, a dash) aligns right. */
const FIGURE = /^(?:[-−+]?[$€£]?[\d.,]+%?|—)$/;
const figureColumns = (block: TableBlock) =>
  block.columns.map(
    (_, index) =>
      block.rows.some((row) => row.cells[index]) &&
      block.rows.every(
        (row) =>
          !row.cells[index] ||
          FIGURE.test(row.cells[index]) ||
          // A list's own figures ("$2/oz") line up on the server's word.
          (block.holdsRows &&
            row.presentation?.[String(index)]?.kind === "figure"),
      ),
  );

/** A list table's row at phone width: its title opens the row's main record. */
function tablePhoneRow(
  row: TableRowItem,
  today: string,
  menuItems: (targets: readonly SavedPriceTarget[]) => ReactNode,
): PhoneRow {
  const text = row.cells[0] ?? "";
  const lead = row.presentation?.["0"];
  const muted =
    (row.muted === true ||
      (lead?.kind === "records" && lead.records.length === 0)) &&
    "text-muted-foreground";
  const others = Object.entries(row.presentation ?? {}).flatMap(
    ([index, cell]) =>
      index !== "0" && cell.kind === "records"
        ? cell.records.filter(({ ref }) => ref.id !== row.ref?.id)
        : [],
  );
  const dateText =
    row.date !== undefined ? row.cells[row.date.column] : undefined;
  const relativeDate =
    row.date !== undefined ? relativeDay(row.date.day, today, "compact") : null;
  const savedPrices = row.savedPrices;
  return {
    kind: "row",
    id: row.id,
    title: row.ref ? (
      <ReportRefLink
        reference={row.ref}
        text={text}
        bare
        className={cn(
          "*:break-words *:whitespace-normal after:absolute after:inset-0",
          muted,
        )}
      />
    ) : (
      <span className={cn(muted)}>{text}</span>
    ),
    detail: (row.compact?.detail ?? row.cells.slice(1, -1)).map(
      (entry, index) => ({
        id: `${index}`,
        node:
          relativeDate !== null && dateText && entry === dateText ? (
            <span suppressHydrationWarning>{relativeDate}</span>
          ) : (
            entry
          ),
      }),
    ),
    trailing: (
      <span
        className={cn(
          "font-mono text-sm",
          row.muted ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {row.compact?.value ?? row.cells.at(-1)}
      </span>
    ),
    actions:
      savedPrices && savedPrices.length > 0 ? (
        <LazyMoreMenu
          aria-label="Price actions"
          stopPropagation
          className="-me-2 size-11 shrink-0 text-foreground-secondary"
          items={() => menuItems(savedPrices)}
        />
      ) : undefined,
    // Above the title's stretched link.
    below: others.length > 0 && (
      <Row as="span" wrap gap="xs" className="relative z-10 w-fit pb-1">
        {others.map(({ label, ref }) => (
          <ReportRefLink key={ref.id} reference={ref} text={label} />
        ))}
      </Row>
    ),
  };
}

/**
 * The server's cells under its column headings; a row with a `ref` opens that
 * record. `limit` holds back later rows; the footer speaks for all of them. A
 * table that is its section's list becomes two-line rows on a phone.
 */
function Table({
  block,
  limit = null,
}: {
  block: TableBlock;
  limit?: number | null;
}) {
  const mobile = useIsMobile();
  const coarse = useCoarsePointer();
  // oxlint-disable-next-line react/purity -- server and pre-subscription fallback until the shared display clock ticks
  const now = useDisplayNow() ?? Date.now();
  const today = householdLocalDate(new Date(now));
  const savedPriceActions = useReportTableSavedPriceActions();
  const [contextMenu, setContextMenu] = useState<{
    targets: readonly SavedPriceTarget[];
    x: number;
    y: number;
  } | null>(null);
  const contextAnchor = useMemo(
    () =>
      contextMenu && {
        getBoundingClientRect: () =>
          DOMRect.fromRect({
            x: contextMenu.x,
            y: contextMenu.y,
            width: 0,
            height: 0,
          }),
      },
    [contextMenu],
  );
  if (block.rows.length === 0)
    return block.empty ? (
      <Description size="xs">{block.empty}</Description>
    ) : null;
  const rows = block.rows.slice(0, limit ?? undefined);
  const { footer } = block;
  const held =
    limit === null ? null : (
      <HeldRows drawn={rows.length} total={block.rows.length} />
    );
  const truncated = block.truncated ? (
    <Description size="xs">Showing the first rows only.</Description>
  ) : null;
  const hasSavedPrices = rows.some((row) => (row.savedPrices?.length ?? 0) > 0);
  if (mobile && block.holdsRows)
    return (
      <Stack gap="xs">
        <PhoneRows
          label={block.title ?? block.columns[0] ?? "Rows"}
          rows={rows.map((row) =>
            tablePhoneRow(row, today, savedPriceActions.menuItems),
          )}
          held={held}
        />
        {footer ? (
          <Row
            justify="between"
            className={cn(
              "border-t border-border pt-2 text-sm font-medium",
              // Reserve the row-menu column width (size-11 minus -me-2 = 2.25rem) plus the ledger column gap.
              hasSavedPrices && "pe-[calc(2.25rem+var(--brand-space-4))]",
            )}
          >
            <span>{footer.label}</span>
            <span className="font-mono whitespace-nowrap tabular-nums">
              {footer.value}
            </span>
          </Row>
        ) : null}
        {truncated}
        {savedPriceActions.dialogs}
      </Stack>
    );
  const figures = figureColumns(block);
  const last = block.columns.length - 1;
  const hasStackedCells = block.rows.some(
    (row) => row.date !== undefined || row.muted === true,
  );
  const handleRowContextMenu = (
    row: TableRowItem,
    event: MouseEvent<HTMLTableRowElement>,
  ) => {
    if (
      event.defaultPrevented ||
      coarse ||
      keepsNativeContextMenu(event) ||
      !row.savedPrices?.length
    )
      return;
    event.preventDefault();
    setContextMenu({
      targets: row.savedPrices,
      x: event.clientX,
      y: event.clientY,
    });
  };
  const columns: StaticTableColumn<TableRowItem>[] = block.columns.map<
    StaticTableColumn<TableRowItem>
  >((column, index) => ({
    id: column,
    header: column,
    headClassName: cn(
      "h-8 whitespace-normal",
      figures[index] && "w-24 text-right",
    ),
    cellClassName: cn(
      "break-words whitespace-normal",
      hasStackedCells
        ? "py-1.5 align-top"
        : block.holdsRows
          ? "align-baseline"
          : "align-top",
      figures[index] && "text-right font-mono tabular-nums",
      figures[index] && block.holdsRows && "whitespace-nowrap",
    ),
    cell: (row) =>
      index === 0 && row.ref && row.presentation?.["0"]?.kind !== "records" ? (
        <ReportRefLink reference={row.ref} text={row.cells[index] ?? ""} />
      ) : (
        <TableCellValue row={row} index={index} today={today} />
      ),
    ...(footer && {
      footer: index === 0 ? footer.label : index === last ? footer.value : null,
      footerClassName: cn(
        "whitespace-nowrap",
        figures[index] && "text-right font-mono tabular-nums",
      ),
    }),
  }));
  if (hasSavedPrices) {
    columns.push({
      id: "__actions",
      header: "",
      headClassName: "h-8 w-9",
      cellClassName: cn(
        "w-9 text-right",
        hasStackedCells ? "py-1 align-top" : "align-middle",
      ),
      cell: (row) =>
        row.savedPrices && row.savedPrices.length > 0 ? (
          <LazyMoreMenu
            aria-label="Price actions"
            stopPropagation
            className="text-foreground-secondary"
            items={() => savedPriceActions.menuItems(row.savedPrices!)}
          />
        ) : null,
      ...(footer && { footer: null }),
    });
  }
  return (
    <Stack gap="xs">
      <StaticTable<TableRowItem>
        rows={rows}
        rowKey={(row) => row.id}
        rowClassName={(row) =>
          row.muted ? "text-muted-foreground" : undefined
        }
        rowProps={
          hasSavedPrices
            ? (row) =>
                row.savedPrices?.length
                  ? {
                      onContextMenu: (event) =>
                        handleRowContextMenu(row, event),
                    }
                  : undefined
            : undefined
        }
        className={cn(
          block.columns.length >= 8
            ? "min-w-6xl"
            : block.columns.length > 4 && "min-w-3xl",
        )}
        columns={columns}
      />
      {contextMenu && contextAnchor ? (
        <DropdownMenu
          open
          onOpenChange={(open) => {
            if (!open) setContextMenu(null);
          }}
        >
          <DropdownMenuContent
            anchor={contextAnchor}
            align="start"
            sideOffset={0}
            className="w-auto min-w-44"
            aria-label="Price actions"
            onClick={(event) => event.stopPropagation()}
          >
            {savedPriceActions.menuItems(contextMenu.targets)}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {held}
      {truncated}
      {savedPriceActions.dialogs}
    </Stack>
  );
}

const CHECKLIST_STATE_TONE = {
  pass: "positive",
  fail: "destructive",
  warning: "warning",
  pending: "muted",
  exempt: "muted",
} as const;

const CHECKLIST_STATE_LABEL = {
  pass: "Passed",
  fail: "Failed",
  warning: "Warning",
  pending: "Pending",
  exempt: "Exempt",
} as const;

function ChecklistBlock({
  block,
}: {
  block: Extract<ReportBlock, { kind: "checklist" }>;
}) {
  const section = (
    <section
      aria-label={block.title ?? "Checklist"}
      className={cn(
        !block.disclosureLabel &&
          block.title &&
          "mt-2 border-t border-border pt-2",
      )}
    >
      {!block.disclosureLabel && block.title && (
        <Eyebrow className="mb-1">{block.title}</Eyebrow>
      )}
      {block.summary && (
        <Description size="xs" className="mb-1.5">
          <ShortcodeProse>{block.summary}</ShortcodeProse>
        </Description>
      )}
      {block.items.length === 0 ? (
        block.empty ? (
          <Description size="xs">{block.empty}</Description>
        ) : null
      ) : (
        <ul className="divide-y divide-border/60">
          {block.items.map((item) => {
            const tone = item.tone ?? CHECKLIST_STATE_TONE[item.state];
            return (
              <li key={item.id} className="py-1.5 text-sm">
                <Row
                  align="center"
                  justify="between"
                  gap="sm"
                  className="flex-wrap"
                >
                  <Row align="center" gap="xs" className="min-w-0">
                    <span className="font-medium text-foreground">
                      {item.ref ? (
                        <ReportRefLink reference={item.ref} text={item.label} />
                      ) : (
                        item.label
                      )}
                    </span>
                    {item.badge && (
                      <EnumPill
                        color={
                          item.badge.tone
                            ? TONE_COLOR[item.badge.tone]
                            : undefined
                        }
                      >
                        {item.badge.label}
                      </EnumPill>
                    )}
                  </Row>
                  <Row align="center" gap="xs" className="shrink-0">
                    {item.value && (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {item.value}
                      </span>
                    )}
                    <span
                      className={cn("text-xs font-medium", TONE_TEXT[tone])}
                    >
                      {item.stateLabel ?? CHECKLIST_STATE_LABEL[item.state]}
                    </span>
                  </Row>
                </Row>
                {item.detail && (
                  <Description size="xs" className="mt-0.5">
                    <ShortcodeProse>{item.detail}</ShortcodeProse>
                  </Description>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
  return block.disclosureLabel ? (
    <RecordDetail summary={block.disclosureLabel} keepFolded>
      {section}
    </RecordDetail>
  ) : (
    section
  );
}

/** Blocks have no id; a kind plus its title or text names each one within a report. */
const reportBlockKey = (block: ReportBlock, index: number) =>
  block.kind === "records" && block.form
    ? // A form keeps its answers while other batches appear or the block's title changes.
      `form:${block.form.command.id}`
    : `${index}:${block.kind}:${block.kind === "note" ? block.text : block.kind === "progress" ? block.label : block.kind === "schedule" ? "" : (block.title ?? "")}`;

/**
 * Draws the generic report blocks a detail slot's server read returns. A slot
 * with a richer web-only surface (the schedule grid) reads the same blocks
 * itself instead; a report read outside a detail slot (a list view) has no
 * `slot` and so no detail-bar placement.
 */
export function ReportBlocks({
  slot,
  blocks,
  record,
  entity,
  recordsList,
  scope,
  raiseWarnings = false,
  limit = null,
}: {
  scope?: string;
  /** Rows each list shows before the section's View all. */
  limit?: number | null;
  /** Show a strong warning note with the page's notices instead of inside the section. */
  raiseWarnings?: boolean;
  slot?: EntityReportInput["slot"];
  blocks: readonly ReportBlock[];
  record?: object;
  /** The record's entity, for the finance verbs a `records` block offers. */
  entity?: string;
  /** A richer web list for a `records` block (an editable table); the verbs stay generic. */
  recordsList?: (block: Extract<ReportBlock, { kind: "records" }>) => ReactNode;
}) {
  return (
    <Stack gap="xs" className="min-w-0">
      {blocks.map((block, index) => {
        const key = reportBlockKey(block, index);
        switch (block.kind) {
          case "progress":
            return (
              <section
                key={key}
                aria-label={block.label}
                className="space-y-2 py-1"
              >
                <ProgressMeter
                  value={countedProgress({
                    done: block.processed,
                    total: block.total,
                    unit: block.label.toLocaleLowerCase(),
                  })}
                  label={
                    <>
                      <span className="font-medium text-foreground">
                        {block.label}
                      </span>{" "}
                      · {block.summary}
                    </>
                  }
                />
                <Description size="xs">{block.detail}</Description>
              </section>
            );
          case "stats":
            return (
              <Stats
                key={key}
                block={block}
                scope={scope === undefined ? undefined : `${scope}:${key}`}
              />
            );
          case "chart":
            return <Chart key={key} block={block} />;
          case "table": {
            const tableSection = (
              <section
                aria-label={block.title}
                className={cn(
                  !block.disclosureLabel &&
                    block.title &&
                    "mt-2 border-t border-border pt-2",
                )}
              >
                {!block.disclosureLabel && block.title && (
                  <Eyebrow className="mb-1">{block.title}</Eyebrow>
                )}
                <Table
                  block={block}
                  limit={isCutTo(block, limit) ? limit : null}
                />
              </section>
            );
            return block.disclosureLabel ? (
              <RecordDetail
                key={key}
                summary={block.disclosureLabel}
                keepFolded
              >
                {tableSection}
              </RecordDetail>
            ) : (
              <div key={key}>{tableSection}</div>
            );
          }
          case "note": {
            if (raiseWarnings && block.strong && block.tone === "warning")
              return (
                <PageNotice key={key}>
                  <Alert variant="warning">
                    <AlertDescription>
                      <ShortcodeProse>{block.text}</ShortcodeProse>
                    </AlertDescription>
                  </Alert>
                </PageNotice>
              );
            return (
              <Description
                key={key}
                size={block.strong ? "sm" : "xs"}
                className={cn(
                  block.strong && "font-medium text-foreground",
                  block.tone && TONE_TEXT[block.tone],
                )}
              >
                <ShortcodeProse>{block.text}</ShortcodeProse>
              </Description>
            );
          }
          case "records":
            return (
              <RecordsBlockView
                key={key}
                block={block}
                detailActions={slot && reportDetailActionsFor(slot)}
                record={record}
                entity={entity}
                list={recordsList?.(block)}
                limit={isCutTo(block, limit) ? limit : null}
              />
            );
          case "checklist":
            return <ChecklistBlock key={key} block={block} />;
          case "schedule":
            return null;
          default: {
            const unreachable: never = block;
            return unreachable;
          }
        }
      })}
    </Stack>
  );
}

/** A record being worked refreshes its reports this often while the server says it is live. */
const LIVE_REPORT_POLL_MS = 3_000;

/**
 * The Run slots one page polls together: a single `getMany` read loads the run once for all of
 * them. The paged and large ones (usage, log) read on their own and do not poll.
 */
const RUN_BATCH_SLOTS = [
  "run.results",
  "run.live-progress",
  "run.import-stats",
  "run.import-progress-live",
  "run.import-progress-stopped",
  "run.import-purchases",
  "run.open-work",
  "run.import-targets",
  "run.import-prepared-orders",
  "run.import-timeline",
] as const satisfies readonly EntityReportInput["slot"][];

/**
 * The Purchase finance slots the header actions and the page's sections share
 * through `purchaseFinance`: one `getMany` read resolves the purchase once for
 * both, with no live polling or Run status-sync invalidation.
 * `purchase.project-allocation` stays standalone, so the header never computes
 * what only its own section shows.
 */
const PURCHASE_BATCH_SLOTS = [
  "purchase.financial-settlement",
  "purchase.reconciliation",
] as const satisfies readonly EntityReportInput["slot"][];

const batchGroupOf = (slot: EntityReportInput["slot"]) => {
  if (RUN_BATCH_SLOTS.some((candidate) => candidate === slot))
    return {
      slots: RUN_BATCH_SLOTS,
      poll: true,
      syncRunStatus: true,
    } as const;
  if (PURCHASE_BATCH_SLOTS.some((candidate) => candidate === slot))
    return {
      slots: PURCHASE_BATCH_SLOTS,
      poll: false,
      syncRunStatus: false,
    } as const;
  return null;
};

type Records = Extract<ReportBlock, { kind: "records" }>;

/**
 * Pages after the first stack their rows under the first page's same-titled `records` block;
 * every other block comes from the first page alone.
 */
function mergePages(
  pages: ReadonlyArray<{ blocks: readonly ReportBlock[] }>,
): ReportBlock[] {
  const merged: ReportBlock[] = (pages[0]?.blocks ?? []).map((block) =>
    block.kind === "records" ? { ...block } : block,
  );
  for (const page of pages.slice(1)) {
    for (const block of page.blocks) {
      if (block.kind !== "records") continue;
      const earlier = merged.find(
        (candidate): candidate is Records =>
          candidate.kind === "records" && candidate.title === block.title,
      );
      if (earlier) earlier.rows = [...earlier.rows, ...block.rows];
      else merged.push({ ...block });
    }
  }
  return merged;
}

/** The status each polled run last made the page refresh its record for. */
const syncedStatus = new WeakMap<object, Map<string, string>>();

/**
 * The one place a report compares the server's status with the record's: the polled batch
 * reports a status the record does not show, and the record is refreshed once per new status
 * however many slots read the batch.
 */
export function syncRecordStatus(
  client: QueryClient,
  id: string,
  serverStatus: string | undefined,
  shownStatus: string | undefined,
) {
  if (!serverStatus || !shownStatus) return;
  if (serverStatus === shownStatus) {
    syncedStatus.get(client)?.delete(id);
    return;
  }
  const seen = syncedStatus.get(client) ?? new Map<string, string>();
  syncedStatus.set(client, seen);
  if (seen.get(id) === serverStatus) return;
  seen.set(id, serverStatus);
  void invalidateOperationTags(client, ripple.runOnly);
}

/** Poll interval for a batched report query while any included report is live. */
export function batchReportRefetchInterval(state: {
  state: {
    data?: { reports: readonly { report: { live?: boolean } }[] };
  };
}): number | false {
  return state.state.data?.reports.some((entry) => entry.report.live)
    ? LIVE_REPORT_POLL_MS
    : false;
}

/** Projects a single slot's `SharedReportEntry` from a batched `entityReport.getMany` query. */
export function sharedReportEntryFromBatch<
  TReport extends NonNullable<SharedReportEntry["report"]>,
>(
  query: {
    isPending: boolean;
    isError: boolean;
    isSuccess: boolean;
    error: Error | null;
    data?: {
      reports: readonly { slot: string; report: TReport }[];
      failures?: readonly { slot: string; message?: string; error?: unknown }[];
    };
    refetch: () => unknown;
  },
  slot: Parameters<typeof reportFailureOf>[1],
): SharedReportEntry {
  const failure = reportFailureOf(
    query.data as Parameters<typeof reportFailureOf>[0],
    slot,
  );
  return {
    isPending: query.isPending,
    isError: query.isError || failure !== null,
    isSuccess: query.isSuccess && failure === null,
    error: query.error ?? failure,
    report: query.data?.reports.find((entry) => entry.slot === slot)?.report,
    refetch: () => void query.refetch(),
  };
}

/**
 * The blocks of one slot. Run and Purchase finance slots share their own
 * dedicated `getMany` batches; every other slot reads on its own and pages
 * with the server's `nextCursor`.
 */
function useReportBlocks(
  input: RecordReportInput,
  status: string | undefined,
  nested: boolean,
  limit: number | null,
) {
  const client = useQueryClient();
  const shared = usePageReport(input.slot);
  const useShared = input.cursor === undefined && shared !== undefined;
  const batchGroup =
    !useShared && input.cursor === undefined ? batchGroupOf(input.slot) : null;
  const batched = batchGroup !== null;
  const batch = useQuery({
    ...entityReport.getMany.queryOptions({
      slots: [...(batchGroup?.slots ?? RUN_BATCH_SLOTS)],
      id: input.id,
    }),
    enabled: batched,
    refetchInterval: (state) =>
      batchGroup?.poll ? batchReportRefetchInterval(state) : false,
  });
  const paged = useInfiniteQuery({
    ...cursorQueryOptions(entityReport.get, {
      slot: input.slot,
      scope: { kind: "record", id: input.id },
      cursor: input.cursor,
    }),
    enabled: !useShared && !batched,
  });
  const read: SharedReportEntry = useShared
    ? shared
    : batched
      ? sharedReportEntryFromBatch(batch, input.slot)
      : {
          isPending: paged.isPending,
          isError: paged.isError,
          isSuccess: paged.isSuccess,
          error: paged.error,
          report: undefined,
          refetch: () => void paged.refetch(),
        };
  const { isPending, isError, error, refetch, report } = read;
  const serverStatus = report?.status;
  const syncRunStatus = batchGroup?.syncRunStatus ?? false;
  useEffect(() => {
    if (syncRunStatus) syncRecordStatus(client, input.id, serverStatus, status);
  }, [syncRunStatus, client, input.id, serverStatus, status]);
  const blocks =
    useShared || batched
      ? (report?.blocks ?? [])
      : mergePages(paged.data?.pages ?? []);
  const isCut = blocks.some((block) => isCutTo(block, limit));
  const isEmpty = read.isSuccess && !isError && reportIsEmpty(blocks);

  // Self-report paged reports to the enclosing PageSection so planning stays accurate.
  const sectionReporter = usePageSectionReporter();
  const reportToPage =
    !nested && !useShared && !batched ? sectionReporter?.reportLoad : undefined;
  useReportSectionLoad(
    reportToPage ? { reportLoad: reportToPage } : undefined,
    !reportToPage
      ? null
      : isPending && blocks.length === 0
        ? { state: "pending" }
        : isError && reportIsEmpty(blocks)
          ? { state: "error", error, retry: refetch }
          : isEmpty
            ? { state: "empty" }
            : {
                state: "ready",
                hasMore: paged.hasNextPage || isCut,
                error: isError ? error : undefined,
                retry: isError ? refetch : undefined,
              },
  );

  return {
    isPending,
    isError,
    error,
    refetch,
    blocks,
    handledFailure: !nested && sectionReporter?.handledFailure === true,
    more:
      !useShared && !batched && paged.hasNextPage && !isCut
        ? {
            pending: paged.isFetchingNextPage,
            load: () => void paged.fetchNextPage(),
          }
        : undefined,
  };
}

/**
 * A detail slot that is nothing but the server's report blocks. A `records` block's verbs act on
 * `record` (the loaded detail record). The Run slots a page shows share one polled batch;
 * `status` is the record's own status as the page shows it, and the record refreshes once when
 * the batch read another.
 */
export function EntityReportSlot({
  record,
  entity,
  recordsList,
  status,
  nested = false,
  raiseWarnings,
  limit = null,
  ...input
}: RecordReportInput & {
  /** Rows each list shows before the section's View all; null shows every row. */
  limit?: number | null;
  /** Show a strong warning note with the page's notices instead of inside the section. */
  raiseWarnings?: boolean;
  record?: object;
  entity?: string;
  recordsList?: (block: Extract<ReportBlock, { kind: "records" }>) => ReactNode;
  status?: string | undefined;
  /** Drawn inside another section: an empty report must not hide that section. */
  nested?: boolean;
}) {
  const query = useReportBlocks(input, status, nested, limit);
  // The slot's own verbs (attach, analyze, validate) stay available while the rows load or fail.
  const verbs = record === undefined ? [] : slotActionsOf(input.slot);
  return (
    // Blocks stretch: a start-aligned stack shrinks every ledger to its widest sibling.
    <Stack gap="sm">
      {record !== undefined
        ? verbs.map((action) => (
            <DetailAction key={action}>
              <div className="self-start">
                <ReportVerb action={action} record={record} />
              </div>
            </DetailAction>
          ))
        : null}
      {query.isPending && query.blocks.length === 0 ? (
        <ReportPending />
      ) : (
        <>
          {query.isError && !query.handledFailure ? (
            <InlineLoadFailure
              error={query.error}
              title="this section"
              onRetry={query.refetch}
            />
          ) : null}
          {!query.isError && query.blocks.length === 0 ? (
            <EmptyState size="inline">
              Nothing recorded for this section yet.
            </EmptyState>
          ) : null}
          {query.blocks.length > 0 ? (
            <ReportBlocks
              slot={input.slot}
              scope={JSON.stringify(input)}
              blocks={query.blocks}
              record={record}
              entity={entity}
              recordsList={recordsList}
              raiseWarnings={raiseWarnings}
              limit={limit}
            />
          ) : null}
          {query.more ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="self-start"
              disabled={query.more.pending}
              onClick={query.more.load}
            >
              {query.more.pending ? "Loading…" : "Load more"}
            </Button>
          ) : null}
        </>
      )}
    </Stack>
  );
}

/** The header's commands come from the report the page below it has read. */
export function ReportDetailActions(
  props: RecordReportInput & { status?: string; record?: object },
) {
  const loads = usePublishedPageLoads();
  if (loads === undefined) return <ReportCommands {...props} />;
  return loads === null ? null : (
    <PageLoadsProvider value={loads}>
      <ReportCommands {...props} />
    </PageLoadsProvider>
  );
}

function ReportCommands({
  slot,
  id,
  status,
  record,
}: RecordReportInput & { status?: string; record?: object }) {
  const query = useReportBlocks({ slot, id }, status, true, null);
  const placement = reportDetailActionsFor(slot);
  return (
    <>
      {query.blocks.map((block, index) =>
        block.kind === "records" ? (
          <RecordsDetailActions
            key={reportBlockKey(block, index)}
            block={block}
            detailActions={placement}
            entity={slot.split(".")[0]}
            record={record}
          />
        ) : null,
      )}
    </>
  );
}

export function RunSentryAction({
  error,
}: {
  error: string | null | undefined;
}) {
  const event = error ? savedSentryEventId(error) : null;
  return event ? (
    <a
      href={sentryEventUrl(event)}
      target="_blank"
      rel="noreferrer"
      className={buttonVariants({ variant: "outline" })}
    >
      <ExternalLinkIcon />
      View in Sentry
    </a>
  ) : null;
}

export const PurchaseDetailActions: import("./detail-slots").DetailHeaderAction<
  "purchase"
> = ({ record }) => (
  <>
    <ReportDetailActions
      slot="purchase.financial-settlement"
      id={record.id}
      record={record}
    />
    <ReportDetailActions
      slot="purchase.reconciliation"
      id={record.id}
      record={record}
    />
  </>
);
export const ExpenseDetailActions: import("./detail-slots").DetailHeaderAction<
  "expense"
> = ({ record }) => (
  <ReportDetailActions
    slot="expense.settlement"
    id={record.id}
    record={record}
  />
);
