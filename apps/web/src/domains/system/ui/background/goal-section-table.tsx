import type {
  BackgroundGoalAccount,
  BackgroundGoalEntry,
  BackgroundGoalSource,
} from "@cubby/schemas/background-overview";
import type { EntityRef } from "@cubby/schemas/entity";
import type { VendorAccountShortcode } from "@cubby/schemas/identifiers";
import { Link, useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { type ComponentProps, type MouseEvent, useMemo, useRef } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { formatInstant } from "~/lib/date-format";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { formatCount, formatPercent } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { sortableColumn, type SortState } from "~/ui/primitives/sortable-head";

import { GoalProgressCell, GoalStateBadge } from "./goal-progress";
import { chargesSearch, GoalRowMenu } from "./goal-row-menu";
import {
  accountRows,
  buildTableFootnote,
  DEFAULT_VISIBLE_TABLE_ROWS,
  GOAL_TABLES,
  type GoalTableColumn,
  type GoalTableKind,
  type GoalTableRow,
  memberRows,
  nextGoalTableSort,
  rowNoun,
  sortGoalTableRows,
  splitSourceLabel,
} from "./goal-table-model";

const COMPACT_HEAD_CLASS =
  "h-6 py-0 text-2xs font-medium text-muted-foreground";
const COMPACT_CELL_CLASS = "h-7 py-0 text-xs max-md:h-11 pointer-coarse:h-11";
const STICKY_NAME_HEAD_CLASS =
  "h-6 py-0 text-2xs font-medium text-muted-foreground bg-sheet border-r border-border";
const MENU_HEAD_CLASS = "h-6 w-7 p-0 max-md:w-11 pointer-coarse:w-11";
const MENU_CELL_CLASS =
  "size-7 p-0 text-right max-md:size-11 pointer-coarse:size-11";
/** The name's share of a wide table; the rest is split evenly so numbers stay near their row. */
const NAME_WIDTH_PERCENT = 36;
const OTHER_WIDTH_PERCENT = 60;

function isNestedInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('a, button, [role="menuitem"], [data-row-interactive]') !==
      null
  );
}

/** The record a row names: its account, else its store, else its member. */
function rowRecord({ source, account }: GoalTableRow) {
  if (!account)
    return source.memberShortcode
      ? { entity: "ledgerParty" as const, id: source.memberShortcode }
      : null;
  if (account.vendorAccountId)
    return { entity: "vendorAccount" as const, id: account.vendorAccountId };
  return account.vendorId
    ? { entity: "vendor" as const, id: account.vendorId }
    : null;
}

function NameCell({ row }: { row: GoalTableRow }) {
  const record = rowRecord(row);
  return record ? (
    <div className="flex max-w-full min-w-0 items-center">
      <EntityRefLink {...record} name={row.label} />
    </div>
  ) : (
    <span className="block truncate text-xs text-foreground" title={row.label}>
      {row.label}
    </span>
  );
}

const Missing = ({ title }: { title?: string }) => (
  <span className="text-xs text-muted-foreground" title={title}>
    —
  </span>
);

const STATUS_TONE: Partial<
  Record<
    BackgroundGoalAccount["state"],
    { text: string; mark: string; label: string }
  >
> = {
  running: { text: "text-running", mark: "bg-running", label: "Running" },
  failed: {
    text: "text-destructive",
    mark: "bg-destructive",
    label: "Failed",
  },
  paused: {
    text: "text-warning-ink",
    mark: "bg-stalled-mark",
    label: "Paused",
  },
};

function RowStatus({
  account,
  label,
}: {
  account: BackgroundGoalAccount;
  label?: string;
}) {
  const tone = STATUS_TONE[account.state];
  return tone ? (
    <span
      className={cn(
        "inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap",
        tone.text,
      )}
    >
      <span
        aria-hidden
        className={cn("size-1.5 shrink-0 rounded-full", tone.mark)}
      />
      {label ?? (account.stateLabel || tone.label)}
    </span>
  ) : null;
}

function LastImport({ row }: { row: GoalTableRow }) {
  const at =
    row.measures?.kind === "import_mail" ? row.measures.lastImportAt : null;
  const title = at
    ? `Last import ${formatInstant(at, "timestampExact")}`
    : undefined;
  if (row.account && STATUS_TONE[row.account.state])
    return (
      <span title={title}>
        <RowStatus
          account={row.account}
          label={row.account.state === "running" ? "Now" : undefined}
        />
      </span>
    );
  return at ? (
    <span
      title={title}
      className="font-mono text-xs text-muted-foreground tabular-nums"
    >
      {formatInstant(at, "monthDay")}
    </span>
  ) : (
    <Missing />
  );
}

function ValueCell({
  column,
  row,
}: {
  column: GoalTableColumn;
  row: GoalTableRow;
}) {
  if (column.format === "name") return <NameCell row={row} />;
  if (column.format === "lastImport") return <LastImport row={row} />;
  if (column.format === "status")
    return row.account ? <RowStatus account={row.account} /> : null;

  const value = column.value(row);
  if (typeof value !== "number")
    return (
      <Missing
        title={
          column.format === "failures" ? "Not recorded per account" : undefined
        }
      />
    );
  if (column.format === "money")
    return (
      <CurrencyValue value={value / 100} tone={false} interactive={false} />
    );
  const text =
    column.format === "percent"
      ? formatPercent(value, { maximumFractionDigits: 0 })
      : formatCount(value);
  const search = row.account ? chargesSearch(row.account) : null;
  if (column.format === "charges" && search)
    return (
      <Link
        to="/financial-transactions"
        search={search}
        aria-label={`View ${text} charges from ${row.label}`}
        className="rounded-chip font-mono text-xs text-link tabular-nums hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {text}
      </Link>
    );
  return (
    <span
      className={cn(
        "font-mono text-xs tabular-nums",
        value === 0
          ? "text-muted-foreground"
          : column.format === "failures"
            ? "text-destructive"
            : "text-foreground",
      )}
    >
      {text}
    </span>
  );
}

function ShowAllFooter({
  shownCount,
  totalLoaded,
  totalServer,
  serverTruncated,
  expanded,
  noun,
  onToggle,
}: {
  shownCount: number;
  totalLoaded: number;
  totalServer: number;
  serverTruncated: boolean;
  expanded: boolean;
  noun: string;
  onToggle: () => void;
}) {
  const canExpand = totalLoaded > DEFAULT_VISIBLE_TABLE_ROWS;
  const truncatedNote =
    serverTruncated && totalServer > totalLoaded
      ? `Showing first ${formatCount(totalLoaded)} of ${formatCount(totalServer)} ${noun} (server limit reached).`
      : null;

  if (!canExpand && !truncatedNote) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-1.5 text-xs">
      {canExpand ? (
        <button
          type="button"
          onClick={onToggle}
          className="rounded-chip font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:inline-flex max-md:min-h-11 max-md:items-center pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
        >
          {expanded
            ? "Show fewer"
            : `Show all ${formatCount(totalLoaded)} ${noun}`}
        </button>
      ) : (
        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
          {formatCount(shownCount)} {noun}
        </span>
      )}
      {truncatedNote ? (
        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
          {truncatedNote}
        </span>
      ) : null}
    </div>
  );
}

type TableControls = {
  sort: SortState<string>;
  onSort: (next: SortState<string>) => void;
  showAll: boolean;
  onToggleShowAll: () => void;
  selectedAccountId: VendorAccountShortcode | null;
  onSelectAccount: (accountId: VendorAccountShortcode) => void;
};

/** The sorted rows of one goal section, with its Show all control. */
function GoalRowsTable({
  goal,
  kind,
  rows,
  label,
  total,
  sort,
  onSort,
  showAll,
  onToggleShowAll,
  selectedAccountId,
  onSelectAccount,
}: TableControls & {
  goal: BackgroundGoalEntry;
  kind: GoalTableKind;
  rows: readonly GoalTableRow[];
  label: string;
  /** Rows that exist, which can exceed the ones the server sent. */
  total: number;
}) {
  const isPhone = useIsMobile();
  const navigate = useNavigate();
  const boxRef = useRef<HTMLDivElement>(null);
  const sorted = useMemo(
    () => sortGoalTableRows(rows, kind, sort),
    [rows, kind, sort],
  );
  const visible = useMemo(
    () => (showAll ? sorted : sorted.slice(0, DEFAULT_VISIBLE_TABLE_ROWS)),
    [showAll, sorted],
  );
  const imageRefs = useMemo<EntityRef[]>(
    () =>
      visible.flatMap((row) => {
        const record = rowRecord(row);
        return record
          ? [{ entityKind: record.entity, entityId: record.id }]
          : [];
      }),
    [visible],
  );

  /** An account opens its side panel, a merchant its charges. */
  const openRow = ({ account }: GoalTableRow) => {
    if (!account) return undefined;
    const { vendorAccountId } = account;
    if (vendorAccountId) return () => onSelectAccount(vendorAccountId);
    const search = chargesSearch(account);
    return search
      ? () => void navigate({ to: "/financial-transactions", search })
      : undefined;
  };
  const isSelected = ({ account }: GoalTableRow) =>
    account?.vendorAccountId != null &&
    account.vendorAccountId === selectedAccountId;

  const cellProps =
    (isName: boolean) =>
    (row: GoalTableRow): ComponentProps<"td"> => {
      const open = openRow(row);
      const accountName =
        isName && row.account?.vendorAccountId ? row.label : null;
      return {
        onClick: open
          ? (event: MouseEvent<HTMLTableCellElement>) => {
              if (!isNestedInteractiveTarget(event.target)) open();
            }
          : undefined,
        className: cn(
          COMPACT_CELL_CLASS,
          isName && "border-r border-border bg-sheet",
          open && "cursor-pointer",
          accountName !== null &&
            "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          isName &&
            isSelected(row) &&
            "bg-selection-surface group-hover/row:bg-selection-surface",
        ),
        ...(accountName !== null
          ? {
              tabIndex: 0,
              "aria-label": `Inspect ${accountName}`,
              "aria-selected": isSelected(row),
              onKeyDown: (event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  open?.();
                }
              },
            }
          : {}),
      };
    };

  const specs = GOAL_TABLES[kind].columns;
  const columns: StaticTableColumn<GoalTableRow>[] = specs.map((column) => {
    const isName = column.format === "name";
    const isText =
      isName || column.format === "lastImport" || column.format === "status";
    return {
      id: column.id,
      ...sortableColumn({
        column: column.id,
        label: column.label,
        align: isText ? "start" : "end",
        sort,
        onSort: (id) => onSort(nextGoalTableSort(sort, id)),
      }),
      numeric: !isText,
      headClassName: isName ? STICKY_NAME_HEAD_CLASS : undefined,
      width: isName
        ? isPhone
          ? "152px"
          : `${NAME_WIDTH_PERCENT}%`
        : `${OTHER_WIDTH_PERCENT / (specs.length - 1)}%`,
      cellProps: cellProps(isName),
      cell: (row) => <ValueCell column={column} row={row} />,
    };
  });
  columns.push({
    id: "menu",
    header: <span className="sr-only">Actions</span>,
    headClassName: MENU_HEAD_CLASS,
    cellClassName: MENU_CELL_CLASS,
    width: isPhone ? "44px" : "28px",
    cell: ({ source, account }) => (
      <div data-row-interactive="" className="flex items-center justify-end">
        <GoalRowMenu goal={goal} source={source} account={account} />
      </div>
    ),
  });

  return (
    <div ref={boxRef}>
      <EntityDisplayImagesProvider refs={imageRefs}>
        <RecordPillHost host="columns">
          <StaticTable
            aria-label={label}
            rows={visible}
            columns={columns}
            rowKey={(row) => row.key}
            stickyFirstColumn
            layout="fixed"
            className={specs.length > 4 ? "min-w-xl" : "min-w-lg"}
            headClassName={COMPACT_HEAD_CLASS}
            cellClassName={COMPACT_CELL_CLASS}
            rowClassName={(row) =>
              isSelected(row)
                ? "bg-selection-surface hover:bg-selection-surface"
                : undefined
            }
          />
        </RecordPillHost>
      </EntityDisplayImagesProvider>
      <ShowAllFooter
        shownCount={visible.length}
        totalLoaded={sorted.length}
        totalServer={total}
        serverTruncated={total > rows.length}
        expanded={showAll}
        noun={rowNoun(kind, sorted.length)}
        onToggle={() => {
          onToggleShowAll();
          if (showAll)
            requestAnimationFrame(() => {
              boxRef.current?.scrollIntoView?.({ block: "nearest" });
            });
        }}
      />
    </div>
  );
}

/** A goal whose rows are its members, so it needs no inner section. */
export function MemberSourcesTable({
  goal,
  sources,
  ...controls
}: TableControls & {
  goal: BackgroundGoalEntry;
  sources: readonly BackgroundGoalSource[];
}) {
  const rows = useMemo(() => memberRows(sources), [sources]);
  return (
    <div
      data-goal-table-kind="sort_mail"
      className="overflow-hidden rounded-well border border-border bg-sheet"
    >
      <GoalRowsTable
        {...controls}
        goal={goal}
        kind="sort_mail"
        rows={rows}
        label={`${goal.label} by member`}
        total={rows.length}
      />
    </div>
  );
}

/** One collapsible section and the table of accounts or merchants in it. */
export function MeasuredSourceSection({
  goal,
  source,
  kind: resolvedKind,
  accounts,
  isOpen,
  onToggleOpen,
  ...controls
}: TableControls & {
  goal: BackgroundGoalEntry;
  source: BackgroundGoalSource;
  kind: GoalTableKind;
  /** The accounts matching the page's search. */
  accounts: readonly BackgroundGoalAccount[];
  isOpen: boolean;
  onToggleOpen: () => void;
}) {
  const rows = useMemo(() => accountRows(source, accounts), [source, accounts]);
  const footnote = buildTableFootnote(source);
  const imageRefs = useMemo<EntityRef[]>(
    () =>
      source.memberShortcode
        ? [{ entityKind: "ledgerParty", entityId: source.memberShortcode }]
        : [],
    [source.memberShortcode],
  );
  const { lead, rest } = splitSourceLabel(source.label);
  const totalCountLabel =
    source.accountsTotal > 0
      ? `${formatCount(source.accountsTotal)} ${rowNoun(resolvedKind, source.accountsTotal)}`
      : null;
  const progressSummary =
    source.progress.kind === "fraction" && source.progress.percent !== null
      ? `${source.progress.percent}% ${source.progress.unit}`
      : source.progress.label;

  return (
    <div data-source-id={source.id} className="space-y-1">
      <div
        data-goal-table-kind={resolvedKind}
        className="overflow-hidden rounded-well border border-border bg-sheet"
      >
        <EntityDisplayImagesProvider refs={imageRefs}>
          <RecordPillHost host="columns">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 bg-well/60 px-3 py-1.5 text-xs">
              <div className="flex min-w-0 items-center gap-1.5">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  aria-label={`${isOpen ? "Collapse" : "Expand"} ${source.label}`}
                  onClick={onToggleOpen}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-chip text-muted-foreground hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:relative max-md:after:absolute max-md:after:-inset-2.5"
                >
                  {isOpen ? (
                    <ChevronDownIcon aria-hidden className="size-3.5" />
                  ) : (
                    <ChevronRightIcon aria-hidden className="size-3.5" />
                  )}
                </button>
                {source.memberShortcode ? (
                  <div className="flex max-w-full min-w-0 items-center gap-1.5">
                    <EntityRefLink
                      entity="ledgerParty"
                      id={source.memberShortcode}
                      name={lead}
                    />
                    {rest ? (
                      <button
                        type="button"
                        onClick={onToggleOpen}
                        className="truncate font-medium text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        {rest}
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={onToggleOpen}
                    className="truncate font-medium text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {source.label}
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-2xs text-muted-foreground">
                {totalCountLabel ? (
                  <span className="font-mono tabular-nums">
                    {totalCountLabel}
                  </span>
                ) : null}
                <span className="font-mono tabular-nums">
                  {progressSummary}
                </span>
                {source.state === "running" ||
                source.state === "failed" ||
                source.state === "paused" ? (
                  <GoalStateBadge
                    state={source.state}
                    label={source.stateLabel}
                  />
                ) : null}
                {source.nextAt ? (
                  <span
                    className="font-mono tabular-nums"
                    title={formatInstant(source.nextAt, "timestampExact")}
                  >
                    Next {formatInstant(source.nextAt, "monthDayTime")}
                  </span>
                ) : null}
                {source.blocker ? (
                  <span className="font-medium text-warning-ink">
                    {source.blocker}
                  </span>
                ) : null}
              </div>
            </div>
          </RecordPillHost>
        </EntityDisplayImagesProvider>
        {isOpen ? (
          <GoalRowsTable
            {...controls}
            goal={goal}
            kind={resolvedKind}
            rows={rows}
            label={source.label}
            total={
              accounts.length === source.accounts.length
                ? source.accountsTotal
                : accounts.length
            }
          />
        ) : null}
      </div>

      {isOpen && footnote ? (
        <p className="px-1 font-mono text-2xs text-muted-foreground tabular-nums">
          {footnote}
        </p>
      ) : null}
    </div>
  );
}

/** Source rows for goals without per-row `measures`, with pills where a record is known. */
export function FallbackSourcesTable({
  goal,
  sources,
}: {
  goal: BackgroundGoalEntry;
  sources: readonly BackgroundGoalSource[];
}) {
  const imageRefs = useMemo<EntityRef[]>(
    () =>
      sources
        .filter((s) => s.memberShortcode !== null)
        .map((s) => ({
          entityKind: "ledgerParty" as const,
          entityId: s.memberShortcode!,
        })),
    [sources],
  );

  const columns: readonly StaticTableColumn<BackgroundGoalSource>[] = [
    {
      id: "source",
      header: "Source",
      width: "220px",
      headClassName: STICKY_NAME_HEAD_CLASS,
      cellClassName:
        "h-auto border-r border-border bg-sheet py-1.5 whitespace-normal",
      cell: (source) => {
        const { lead, rest } = splitSourceLabel(source.label);
        if (source.memberShortcode) {
          return (
            <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
              <div className="flex max-w-full min-w-0 items-center">
                <EntityRefLink
                  entity="ledgerParty"
                  id={source.memberShortcode}
                  name={lead}
                />
              </div>
              {rest ? (
                <span className="text-xs font-medium text-foreground">
                  {rest}
                </span>
              ) : null}
            </div>
          );
        }
        return (
          <span className="text-xs font-medium text-foreground">
            {source.label}
          </span>
        );
      },
    },
    {
      id: "progress",
      header: "Progress",
      width: "180px",
      cellClassName: "h-auto py-1.5 align-top whitespace-normal",
      cell: (source) => (
        <GoalProgressCell
          progress={source.progress}
          state={source.state}
          compact
        />
      ),
    },
    {
      id: "status",
      header: "Status",
      width: "220px",
      cellClassName: "h-auto py-1.5 align-top whitespace-normal",
      cell: (source) => {
        const footnote = buildTableFootnote(source);
        return (
          <div className="flex flex-col gap-0.5">
            <div>
              <GoalStateBadge state={source.state} label={source.stateLabel} />
            </div>
            <p className="text-2xs leading-4 text-foreground-secondary">
              {source.reason}
            </p>
            {footnote ? (
              <p className="font-mono text-2xs leading-4 text-muted-foreground tabular-nums">
                {footnote}
              </p>
            ) : null}
          </div>
        );
      },
    },
    {
      id: "next",
      header: "Next",
      width: "120px",
      cellClassName: "h-auto py-1.5 align-top whitespace-normal",
      cell: (source) =>
        source.nextAt ? (
          <span
            className="font-mono text-2xs text-foreground tabular-nums"
            title={formatInstant(source.nextAt, "timestampExact")}
          >
            Next {formatInstant(source.nextAt, "monthDayTime")}
          </span>
        ) : (
          <span className="text-2xs text-muted-foreground">—</span>
        ),
    },
    {
      id: "blocker",
      header: "Blocker",
      width: "160px",
      cellClassName: "h-auto py-1.5 align-top whitespace-normal",
      cell: (source) =>
        source.blocker ? (
          <span className="text-2xs leading-4 text-foreground-secondary">
            {source.blocker}
          </span>
        ) : (
          <span className="text-2xs text-muted-foreground">—</span>
        ),
    },
  ];

  return (
    <div
      data-goal-table-kind="fallback"
      className="overflow-hidden rounded-well border border-border bg-sheet"
    >
      <EntityDisplayImagesProvider refs={imageRefs}>
        <RecordPillHost host="columns">
          <StaticTable
            aria-label={`${goal.label} sources`}
            rows={sources}
            columns={columns}
            rowKey={(source) => source.id}
            stickyFirstColumn
            layout="fixed"
            className="min-w-3xl"
            headClassName={COMPACT_HEAD_CLASS}
          />
        </RecordPillHost>
      </EntityDisplayImagesProvider>
    </div>
  );
}
