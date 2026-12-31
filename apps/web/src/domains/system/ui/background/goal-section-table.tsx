import type {
  BackgroundGoalAccount,
  BackgroundGoalEntry,
  BackgroundGoalSource,
} from "@cubby/schemas/background-overview";
import type { EntityRef } from "@cubby/schemas/entity";
import type { VendorAccountShortcode } from "@cubby/schemas/identifiers";
import { cn } from "cn";
import {
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
  useMemo,
  useRef,
} from "react";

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
import { GoalRowMenu } from "./goal-row-menu";
import {
  buildTableFootnote,
  DEFAULT_SORT_BY_KIND,
  DEFAULT_VISIBLE_TABLE_ROWS,
  type GoalTableKind,
  type GoalTableSortColumn,
  hasActionableRowStatus,
  nextSortState,
  rowNoun,
  sortChargesRows,
  sortImportMailRows,
  sortItemizeRows,
  sortResearchRows,
  sortSortMailRows,
  sourceAccountsTableKind,
  splitSourceLabel,
  type ChargesColumn,
  type ImportMailColumn,
  type ItemizeColumn,
  type ResearchColumn,
  type SortMailColumn,
} from "./goal-table-model";

const COMPACT_HEAD_CLASS =
  "h-6 py-0 text-2xs font-medium text-muted-foreground";
const COMPACT_CELL_CLASS = "h-7 py-0 text-xs max-md:h-11 pointer-coarse:h-11";
const STICKY_NAME_HEAD_CLASS =
  "h-6 py-0 text-2xs font-medium text-muted-foreground bg-sheet border-r border-border";
const MENU_HEAD_CLASS = "h-6 w-7 p-0 max-md:w-11 pointer-coarse:w-11";
const MENU_CELL_CLASS =
  "size-7 p-0 text-right max-md:size-11 pointer-coarse:size-11";
const FAILED_UNRECORDED_TITLE = "Failed count is not recorded per account";

function isNestedInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('a, button, [role="menuitem"], [data-row-interactive]') !==
      null
  );
}

function collectAccountRefs(
  accounts: readonly BackgroundGoalAccount[],
): EntityRef[] {
  const refs: EntityRef[] = [];
  for (const account of accounts) {
    if (account.vendorAccountId) {
      refs.push({
        entityKind: "vendorAccount",
        entityId: account.vendorAccountId,
      });
    } else if (account.vendorId) {
      refs.push({ entityKind: "vendor", entityId: account.vendorId });
    }
  }
  return refs;
}

function AccountIdentityCell({ account }: { account: BackgroundGoalAccount }) {
  if (account.vendorAccountId) {
    return (
      <div className="flex max-w-full min-w-0 items-center">
        <EntityRefLink
          entity="vendorAccount"
          id={account.vendorAccountId}
          name={account.label}
        />
      </div>
    );
  }
  if (account.vendorId) {
    return (
      <div className="flex max-w-full min-w-0 items-center">
        <EntityRefLink
          entity="vendor"
          id={account.vendorId}
          name={account.label}
        />
      </div>
    );
  }
  return (
    <span
      className="block truncate text-xs text-foreground"
      title={account.label}
    >
      {account.label}
    </span>
  );
}

function MemberIdentityCell({ source }: { source: BackgroundGoalSource }) {
  const { lead } = splitSourceLabel(source.label);
  if (source.memberShortcode) {
    return (
      <div className="flex max-w-full min-w-0 items-center">
        <EntityRefLink
          entity="ledgerParty"
          id={source.memberShortcode}
          name={lead}
        />
      </div>
    );
  }
  return (
    <span className="block truncate text-xs text-foreground" title={lead}>
      {lead}
    </span>
  );
}

function CountValue({
  value,
  tone = "default",
}: {
  value: number;
  tone?: "default" | "destructive";
}) {
  return (
    <span
      className={cn(
        "font-mono text-xs tabular-nums",
        value === 0
          ? "text-muted-foreground"
          : tone === "destructive"
            ? "text-destructive"
            : "text-foreground",
      )}
    >
      {formatCount(value)}
    </span>
  );
}

function CompactRowStatus({ account }: { account: BackgroundGoalAccount }) {
  if (account.state === "running") {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap text-running">
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full bg-running"
        />
        <span>{account.stateLabel || "Running"}</span>
      </span>
    );
  }
  if (account.state === "failed") {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap text-destructive">
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full bg-destructive"
        />
        <span>{account.stateLabel || "Failed"}</span>
      </span>
    );
  }
  if (account.state === "paused") {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap text-warning-ink">
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full bg-stalled-mark"
        />
        <span>{account.stateLabel || "Paused"}</span>
      </span>
    );
  }
  return null;
}

function LastImportCell({ account }: { account: BackgroundGoalAccount }) {
  const m = account.measures?.kind === "import_mail" ? account.measures : null;
  if (account.state === "running") {
    const title = m?.lastImportAt
      ? `Last import ${formatInstant(m.lastImportAt, "timestampExact")}`
      : undefined;
    return (
      <span
        title={title}
        className="inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap text-running"
      >
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full bg-running"
        />
        <span>Now</span>
      </span>
    );
  }
  if (account.state === "failed") {
    const title = m?.lastImportAt
      ? `Last import ${formatInstant(m.lastImportAt, "timestampExact")}`
      : undefined;
    return (
      <span
        title={title}
        className="inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap text-destructive"
      >
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full bg-destructive"
        />
        <span>Failed</span>
      </span>
    );
  }
  if (m?.lastImportAt) {
    return (
      <span
        title={formatInstant(m.lastImportAt, "timestampExact")}
        className="font-mono text-xs text-muted-foreground tabular-nums"
      >
        {formatInstant(m.lastImportAt, "monthDay")}
      </span>
    );
  }
  return <span className="text-xs text-muted-foreground">—</span>;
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

/** Single compact table for `sort_mail` (one row per member source, no inner twirl). */
export function SortMailGoalTable({
  goal,
  sources,
  sort,
  onSort,
  expanded,
  onToggleExpanded,
}: {
  goal: BackgroundGoalEntry;
  sources: readonly BackgroundGoalSource[];
  sort: SortState<SortMailColumn>;
  onSort: (next: SortState<SortMailColumn>) => void;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const isPhone = useIsMobile();
  const boxRef = useRef<HTMLDivElement>(null);
  const sorted = useMemo(
    () => sortSortMailRows(sources, sort),
    [sources, sort],
  );
  const visible = expanded
    ? sorted
    : sorted.slice(0, DEFAULT_VISIBLE_TABLE_ROWS);

  const imageRefs = useMemo<EntityRef[]>(
    () =>
      visible
        .filter((s) => s.memberShortcode !== null)
        .map((s) => ({
          entityKind: "ledgerParty" as const,
          entityId: s.memberShortcode!,
        })),
    [visible],
  );

  const handleSort = (column: SortMailColumn) =>
    onSort(nextSortState(sort, column));

  const memberSort = sortableColumn({
    column: "member",
    label: "Member",
    sort,
    onSort: handleSort,
  });
  const sortedSort = sortableColumn({
    column: "sorted",
    label: "Sorted",
    align: "end",
    sort,
    onSort: handleSort,
  });
  const waitingSort = sortableColumn({
    column: "waiting",
    label: "Left to sort",
    align: "end",
    sort,
    onSort: handleSort,
  });
  const donePctSort = sortableColumn({
    column: "donePct",
    label: "Done %",
    align: "end",
    sort,
    onSort: handleSort,
  });

  const columns: readonly StaticTableColumn<BackgroundGoalSource>[] = [
    {
      id: "member",
      header: memberSort.header,
      headProps: memberSort.headProps,
      headClassName: STICKY_NAME_HEAD_CLASS,
      width: isPhone ? "152px" : undefined,
      cellClassName: cn(COMPACT_CELL_CLASS, "border-r border-border bg-sheet"),
      cell: (source) => <MemberIdentityCell source={source} />,
    },
    {
      id: "sorted",
      header: sortedSort.header,
      headProps: sortedSort.headProps,
      numeric: true,
      width: "96px",
      cell: (source) => {
        const m =
          source.measures?.kind === "sort_mail" ? source.measures : null;
        return m ? (
          <CountValue value={m.sorted} />
        ) : (
          <span className="text-muted-foreground">—</span>
        );
      },
    },
    {
      id: "waiting",
      header: waitingSort.header,
      headProps: waitingSort.headProps,
      numeric: true,
      width: "110px",
      cell: (source) => {
        const m =
          source.measures?.kind === "sort_mail" ? source.measures : null;
        return m ? (
          <CountValue value={m.waiting} />
        ) : (
          <span className="text-muted-foreground">—</span>
        );
      },
    },
    {
      id: "donePct",
      header: donePctSort.header,
      headProps: donePctSort.headProps,
      numeric: true,
      width: "92px",
      cell: (source) => {
        const m =
          source.measures?.kind === "sort_mail" ? source.measures : null;
        if (!m || m.total === 0) {
          return <span className="text-muted-foreground">—</span>;
        }
        return (
          <span className="font-mono text-xs text-foreground tabular-nums">
            {formatPercent(m.sorted / m.total, { maximumFractionDigits: 0 })}
          </span>
        );
      },
    },
    {
      id: "menu",
      header: <span className="sr-only">Actions</span>,
      headClassName: MENU_HEAD_CLASS,
      cellClassName: MENU_CELL_CLASS,
      width: isPhone ? "44px" : "28px",
      cell: (source) => (
        <div data-row-interactive="" className="flex items-center justify-end">
          <GoalRowMenu goal={goal} source={source} account={null} />
        </div>
      ),
    },
  ];

  const handleToggleShowAll = () => {
    const collapsing = expanded;
    onToggleExpanded();
    if (collapsing) {
      requestAnimationFrame(() => {
        boxRef.current?.scrollIntoView?.({ block: "nearest" });
      });
    }
  };

  return (
    <div
      ref={boxRef}
      data-goal-table-kind="sort_mail"
      className="overflow-hidden rounded-well border border-border bg-sheet"
    >
      <EntityDisplayImagesProvider refs={imageRefs}>
        <RecordPillHost host="columns">
          <StaticTable
            aria-label={`${goal.label} by member`}
            rows={visible}
            columns={columns}
            rowKey={(source) => source.id}
            stickyFirstColumn
            layout="fixed"
            className="min-w-lg"
            headClassName={COMPACT_HEAD_CLASS}
            cellClassName={COMPACT_CELL_CLASS}
          />
        </RecordPillHost>
      </EntityDisplayImagesProvider>

      <ShowAllFooter
        shownCount={visible.length}
        totalLoaded={sorted.length}
        totalServer={sorted.length}
        serverTruncated={false}
        expanded={expanded}
        noun={rowNoun("sort_mail", sorted.length)}
        onToggle={handleToggleShowAll}
      />
    </div>
  );
}

/** One collapsible measured section (`import_mail`, `itemize`, `charges`, `research`). */
export function MeasuredSourceSection({
  goal,
  source,
  accounts,
  isOpen,
  onToggleOpen,
  sort,
  onSort,
  showAll,
  onToggleShowAll,
  selectedAccountId,
  onSelectAccount,
}: {
  goal: BackgroundGoalEntry;
  source: BackgroundGoalSource;
  accounts: readonly BackgroundGoalAccount[];
  isOpen: boolean;
  onToggleOpen: () => void;
  sort: SortState<GoalTableSortColumn>;
  onSort: (next: SortState<GoalTableSortColumn>) => void;
  showAll: boolean;
  onToggleShowAll: () => void;
  selectedAccountId: VendorAccountShortcode | null;
  onSelectAccount: (accountId: VendorAccountShortcode) => void;
}) {
  const isPhone = useIsMobile();
  const sectionRef = useRef<HTMLDivElement>(null);
  const kind = sourceAccountsTableKind(source);
  const resolvedKind = kind ?? "import_mail";

  const sortedAccounts = useMemo(() => {
    switch (resolvedKind) {
      case "import_mail":
        return sortImportMailRows(
          accounts,
          sort as SortState<ImportMailColumn>,
        );
      case "itemize":
        return sortItemizeRows(accounts, sort as SortState<ItemizeColumn>);
      case "charges":
        return sortChargesRows(accounts, sort as SortState<ChargesColumn>);
      case "research":
        return sortResearchRows(accounts, sort as SortState<ResearchColumn>);
    }
  }, [accounts, resolvedKind, sort]);

  const visibleAccounts = showAll
    ? sortedAccounts
    : sortedAccounts.slice(0, DEFAULT_VISIBLE_TABLE_ROWS);

  const notImportableSum = useMemo(() => {
    if (resolvedKind !== "import_mail") return 0;
    let sum = 0;
    for (const account of source.accounts) {
      if (account.measures?.kind === "import_mail") {
        sum += account.measures.notImportable;
      }
    }
    return sum;
  }, [resolvedKind, source.accounts]);

  const footnote = useMemo(
    () => buildTableFootnote(source.overlap, notImportableSum),
    [source.overlap, notImportableSum],
  );

  const imageRefs = useMemo<EntityRef[]>(() => {
    const refs = collectAccountRefs(visibleAccounts);
    if (source.memberShortcode) {
      refs.push({
        entityKind: "ledgerParty",
        entityId: source.memberShortcode,
      });
    }
    return refs;
  }, [visibleAccounts, source.memberShortcode]);

  const handleSort = (column: GoalTableSortColumn) =>
    onSort(nextSortState(sort, column));

  const rowClick = (account: BackgroundGoalAccount) =>
    account.vendorAccountId
      ? (event: MouseEvent<HTMLTableCellElement>) => {
          if (isNestedInteractiveTarget(event.target)) return;
          onSelectAccount(account.vendorAccountId!);
        }
      : undefined;

  const nameCellProps = (
    account: BackgroundGoalAccount,
  ): ComponentProps<"td"> => {
    const inspectable = account.vendorAccountId !== null;
    const selected =
      inspectable && selectedAccountId === account.vendorAccountId;
    return {
      tabIndex: inspectable ? 0 : undefined,
      "aria-label": inspectable ? `Inspect ${account.label}` : undefined,
      "aria-selected": inspectable ? selected : undefined,
      onClick: rowClick(account),
      onKeyDown: inspectable
        ? (event: KeyboardEvent<HTMLTableCellElement>) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              onSelectAccount(account.vendorAccountId!);
            }
          }
        : undefined,
      className: cn(
        COMPACT_CELL_CLASS,
        "border-r border-border bg-sheet",
        inspectable &&
          "cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        selected && "bg-selection-surface group-hover/row:bg-selection-surface",
      ),
    };
  };

  const metricCellProps = (
    account: BackgroundGoalAccount,
  ): ComponentProps<"td"> => ({
    onClick: rowClick(account),
    className: cn(
      COMPACT_CELL_CLASS,
      account.vendorAccountId !== null && "cursor-pointer",
    ),
  });

  const menuColumn: StaticTableColumn<BackgroundGoalAccount> = {
    id: "menu",
    header: <span className="sr-only">Actions</span>,
    headClassName: MENU_HEAD_CLASS,
    cellClassName: MENU_CELL_CLASS,
    width: isPhone ? "44px" : "28px",
    cell: (account) => (
      <div data-row-interactive="" className="flex items-center justify-end">
        <GoalRowMenu goal={goal} source={source} account={account} />
      </div>
    ),
  };

  const nameWidth = isPhone ? "152px" : undefined;

  const columns: readonly StaticTableColumn<BackgroundGoalAccount>[] = (() => {
    if (resolvedKind === "import_mail") {
      const s = sort as SortState<ImportMailColumn>;
      const accountSort = sortableColumn({
        column: "account",
        label: "Account",
        sort: s,
        onSort: handleSort,
      });
      const waitingSort = sortableColumn({
        column: "waiting",
        label: "Waiting",
        align: "end",
        sort: s,
        onSort: handleSort,
      });
      const triedSort = sortableColumn({
        column: "triedNoOrder",
        label: "Tried no order",
        align: "end",
        sort: s,
        onSort: handleSort,
      });
      const failedSort = sortableColumn({
        column: "failed",
        label: "Failed",
        align: "end",
        sort: s,
        onSort: handleSort,
      });
      const lastImportSort = sortableColumn({
        column: "lastImport",
        label: "Last import",
        sort: s,
        onSort: handleSort,
      });
      return [
        {
          id: "account",
          header: accountSort.header,
          headProps: accountSort.headProps,
          headClassName: STICKY_NAME_HEAD_CLASS,
          width: nameWidth,
          cellProps: nameCellProps,
          cell: (account) => <AccountIdentityCell account={account} />,
        },
        {
          id: "waiting",
          header: waitingSort.header,
          headProps: waitingSort.headProps,
          numeric: true,
          width: "84px",
          cellProps: metricCellProps,
          cell: (account) => {
            const m =
              account.measures?.kind === "import_mail"
                ? account.measures
                : null;
            return m ? (
              <CountValue value={m.waiting} />
            ) : (
              <span className="text-muted-foreground">—</span>
            );
          },
        },
        {
          id: "triedNoOrder",
          header: triedSort.header,
          headProps: triedSort.headProps,
          numeric: true,
          width: "120px",
          cellProps: metricCellProps,
          cell: (account) => {
            const m =
              account.measures?.kind === "import_mail"
                ? account.measures
                : null;
            return m ? (
              <CountValue value={m.triedNoOrder} />
            ) : (
              <span className="text-muted-foreground">—</span>
            );
          },
        },
        {
          id: "failed",
          header: failedSort.header,
          headProps: failedSort.headProps,
          numeric: true,
          width: "76px",
          cellProps: metricCellProps,
          cell: (account) => {
            const m =
              account.measures?.kind === "import_mail"
                ? account.measures
                : null;
            return m ? (
              <CountValue value={m.failed} tone="destructive" />
            ) : (
              <span className="text-muted-foreground">—</span>
            );
          },
        },
        {
          id: "lastImport",
          header: lastImportSort.header,
          headProps: lastImportSort.headProps,
          width: "108px",
          cellProps: metricCellProps,
          cell: (account) => <LastImportCell account={account} />,
        },
        menuColumn,
      ];
    }

    if (resolvedKind === "itemize") {
      const s = sort as SortState<ItemizeColumn>;
      const accountSort = sortableColumn({
        column: "account",
        label: "Account",
        sort: s,
        onSort: handleSort,
      });
      const itemizedSort = sortableColumn({
        column: "itemized",
        label: "Itemized",
        align: "end",
        sort: s,
        onSort: handleSort,
      });
      const missingSort = sortableColumn({
        column: "missing",
        label: "Missing items",
        align: "end",
        sort: s,
        onSort: handleSort,
      });
      const statusSort = sortableColumn({
        column: "status",
        label: "Status",
        sort: s,
        onSort: handleSort,
      });
      return [
        {
          id: "account",
          header: accountSort.header,
          headProps: accountSort.headProps,
          headClassName: STICKY_NAME_HEAD_CLASS,
          width: nameWidth,
          cellProps: nameCellProps,
          cell: (account) => <AccountIdentityCell account={account} />,
        },
        {
          id: "itemized",
          header: itemizedSort.header,
          headProps: itemizedSort.headProps,
          numeric: true,
          width: "96px",
          cellProps: metricCellProps,
          cell: (account) => {
            const m =
              account.measures?.kind === "itemize" ? account.measures : null;
            return m ? (
              <CountValue value={m.itemized} />
            ) : (
              <span className="text-muted-foreground">—</span>
            );
          },
        },
        {
          id: "missing",
          header: missingSort.header,
          headProps: missingSort.headProps,
          numeric: true,
          width: "118px",
          cellProps: metricCellProps,
          cell: (account) => {
            const m =
              account.measures?.kind === "itemize" ? account.measures : null;
            return m ? (
              <CountValue value={m.missing} />
            ) : (
              <span className="text-muted-foreground">—</span>
            );
          },
        },
        {
          id: "status",
          header: statusSort.header,
          headProps: statusSort.headProps,
          width: "120px",
          cellProps: metricCellProps,
          cell: (account) =>
            hasActionableRowStatus(account) ? (
              <CompactRowStatus account={account} />
            ) : null,
        },
        menuColumn,
      ];
    }

    if (resolvedKind === "charges") {
      const s = sort as SortState<ChargesColumn>;
      const merchantSort = sortableColumn({
        column: "merchant",
        label: "Merchant",
        sort: s,
        onSort: handleSort,
      });
      const chargesSort = sortableColumn({
        column: "charges",
        label: "Charges",
        align: "end",
        sort: s,
        onSort: handleSort,
      });
      const totalSort = sortableColumn({
        column: "total",
        label: "Total",
        align: "end",
        sort: s,
        onSort: handleSort,
      });
      return [
        {
          id: "merchant",
          header: merchantSort.header,
          headProps: merchantSort.headProps,
          headClassName: STICKY_NAME_HEAD_CLASS,
          width: nameWidth,
          cellProps: nameCellProps,
          cell: (account) => <AccountIdentityCell account={account} />,
        },
        {
          id: "charges",
          header: chargesSort.header,
          headProps: chargesSort.headProps,
          numeric: true,
          width: "96px",
          cellProps: metricCellProps,
          cell: (account) => {
            const m =
              account.measures?.kind === "charges" ? account.measures : null;
            return m ? (
              <CountValue value={m.charges} />
            ) : (
              <span className="text-muted-foreground">—</span>
            );
          },
        },
        {
          id: "total",
          header: totalSort.header,
          headProps: totalSort.headProps,
          numeric: true,
          width: "112px",
          cellProps: metricCellProps,
          cell: (account) => {
            const m =
              account.measures?.kind === "charges" ? account.measures : null;
            return m ? (
              <CurrencyValue
                value={m.totalCents / 100}
                tone={false}
                interactive={false}
              />
            ) : (
              <span className="text-muted-foreground">—</span>
            );
          },
        },
        menuColumn,
      ];
    }

    // research
    const s = sort as SortState<ResearchColumn>;
    const accountSort = sortableColumn({
      column: "account",
      label: "Account",
      sort: s,
      onSort: handleSort,
    });
    const researchedSort = sortableColumn({
      column: "researched",
      label: "Researched",
      align: "end",
      sort: s,
      onSort: handleSort,
    });
    const leftSort = sortableColumn({
      column: "left",
      label: "Left",
      align: "end",
      sort: s,
      onSort: handleSort,
    });
    const failedSort = sortableColumn({
      column: "failed",
      label: "Failed",
      align: "end",
      sort: s,
      onSort: handleSort,
    });
    return [
      {
        id: "account",
        header: accountSort.header,
        headProps: accountSort.headProps,
        headClassName: STICKY_NAME_HEAD_CLASS,
        width: nameWidth,
        cellProps: nameCellProps,
        cell: (account) => <AccountIdentityCell account={account} />,
      },
      {
        id: "researched",
        header: researchedSort.header,
        headProps: researchedSort.headProps,
        numeric: true,
        width: "108px",
        cellProps: metricCellProps,
        cell: (account) => {
          const m =
            account.measures?.kind === "research" ? account.measures : null;
          return m ? (
            <CountValue value={m.researched} />
          ) : (
            <span className="text-muted-foreground">—</span>
          );
        },
      },
      {
        id: "left",
        header: leftSort.header,
        headProps: leftSort.headProps,
        numeric: true,
        width: "84px",
        cellProps: metricCellProps,
        cell: (account) => {
          const m =
            account.measures?.kind === "research" ? account.measures : null;
          return m ? (
            <CountValue value={m.left} />
          ) : (
            <span className="text-muted-foreground">—</span>
          );
        },
      },
      {
        id: "failed",
        header: failedSort.header,
        headProps: failedSort.headProps,
        numeric: true,
        width: "84px",
        cellProps: metricCellProps,
        cell: (account) => {
          const m =
            account.measures?.kind === "research" ? account.measures : null;
          if (!m || m.failed === null) {
            return (
              <span
                className="text-muted-foreground"
                title={FAILED_UNRECORDED_TITLE}
              >
                —
              </span>
            );
          }
          return <CountValue value={m.failed} tone="destructive" />;
        },
      },
      menuColumn,
    ];
  })();

  const { lead, rest } = splitSourceLabel(source.label);
  const noun = rowNoun(resolvedKind, sortedAccounts.length);
  const totalCountLabel =
    source.accountsTotal > 0
      ? `${formatCount(source.accountsTotal)} ${rowNoun(resolvedKind, source.accountsTotal)}`
      : null;

  const progressSummary =
    source.progress.kind === "fraction" && source.progress.percent !== null
      ? `${source.progress.percent}% ${source.progress.unit}`
      : source.progress.label;

  const handleToggleShowAll = () => {
    const collapsing = showAll;
    onToggleShowAll();
    if (collapsing) {
      requestAnimationFrame(() => {
        sectionRef.current?.scrollIntoView?.({ block: "nearest" });
      });
    }
  };

  return (
    <div ref={sectionRef} data-source-id={source.id} className="space-y-1">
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

            {isOpen ? (
              <>
                <StaticTable
                  aria-label={source.label}
                  rows={visibleAccounts}
                  columns={columns}
                  rowKey={(account, idx) =>
                    account.vendorAccountId ??
                    account.vendorId ??
                    `${source.id}:${account.label}:${idx}`
                  }
                  stickyFirstColumn
                  layout="fixed"
                  className={
                    resolvedKind === "import_mail"
                      ? "min-w-xl"
                      : resolvedKind === "charges"
                        ? "min-w-md"
                        : "min-w-lg"
                  }
                  headClassName={COMPACT_HEAD_CLASS}
                  cellClassName={COMPACT_CELL_CLASS}
                  rowClassName={(account) =>
                    cn(
                      account.vendorAccountId !== null &&
                        selectedAccountId === account.vendorAccountId &&
                        "bg-selection-surface hover:bg-selection-surface",
                    )
                  }
                />

                <ShowAllFooter
                  shownCount={visibleAccounts.length}
                  totalLoaded={sortedAccounts.length}
                  totalServer={source.accountsTotal}
                  serverTruncated={source.accountsTruncated}
                  expanded={showAll}
                  noun={noun}
                  onToggle={handleToggleShowAll}
                />
              </>
            ) : null}
          </RecordPillHost>
        </EntityDisplayImagesProvider>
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
      cell: (source) => (
        <div className="flex flex-col gap-0.5">
          <div>
            <GoalStateBadge state={source.state} label={source.stateLabel} />
          </div>
          <p className="text-2xs leading-4 text-foreground-secondary">
            {source.reason}
          </p>
        </div>
      ),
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

export function defaultSortForKind(
  kind: GoalTableKind,
): SortState<GoalTableSortColumn> {
  return DEFAULT_SORT_BY_KIND[kind];
}
