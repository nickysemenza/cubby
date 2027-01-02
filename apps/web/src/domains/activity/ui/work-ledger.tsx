import { entityRoster } from "@cubby/schemas/entity-roster";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";

import { WORK_PRIORITY_TIMEOUT_WARNING } from "~/domains/work/work-ledger-warnings";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { LikelyDuplicatesList } from "~/entity/machinery/likely-duplicates-list";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { reconcileLoadedWorkLedger } from "~/integrations/tanstack-query/work-ledger-cache";
import { formatInstant } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useMediaQuery } from "~/lib/hooks/use-media-query";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { FilterBar } from "~/ui/data-ink/table/filter-bar";
import {
  columnFiltersToStringMap,
  type Filter,
  type FilterBarField,
  filterStateToBarFilters,
  normalizeBarFilters,
  stringRecordToColumnFilters,
} from "~/ui/data-ink/table/filter-bar-core";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { RefreshIcon } from "~/ui/icons/refresh.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Overlay } from "~/ui/surfaces/overlay";

import { domainEntityFilterOptions } from "./handled-page";
import {
  RecordCaseHistory,
  WorkCasebook,
  WorkEntryStatus,
} from "./work-casebook";
import { workDecisionsQuery } from "./work-decisions-query";
import {
  at,
  groupWork,
  matchesWork,
  sortWork,
  workGain,
  workEntries,
  workStates,
  type WorkEntry,
  type WorkLedgerSearch,
  type WorkSort,
} from "./work-ledger-model";
import { WorkSourceStrip } from "./work-source-strip";

type SearchChange = (
  patch: Partial<WorkLedgerSearch>,
  replace?: boolean,
) => void;

const workColumns = [
  { key: "rank", label: "#", className: "w-9 text-right", sort: "rank" },
  {
    key: "work",
    label: "Work",
    className: "@[56rem]/queue:w-[35%]",
    sort: "work",
  },
  {
    key: "why",
    label: "Why it’s here",
    className: "hidden @[56rem]/queue:table-cell",
  },
  {
    key: "source",
    label: "Source",
    className: "hidden w-28 @[40rem]/queue:table-cell",
    sort: "source",
  },
  {
    key: "score",
    label: "Score",
    className: "hidden w-14 text-right @[32rem]/queue:table-cell",
    sort: "score",
  },
  {
    key: "gain",
    label: "Gain",
    className: "hidden w-14 text-right @[32rem]/queue:table-cell",
    sort: "gain",
  },
  {
    key: "waiting",
    label: "Waiting",
    className: "hidden w-16 text-right @[61rem]/queue:table-cell",
    sort: "waiting",
  },
  {
    key: "amount",
    label: "Amount",
    className: "hidden w-16 text-right @[61rem]/queue:table-cell",
    sort: "amount",
  },
  {
    key: "next",
    label: "Next",
    className: "w-[7.75rem] @[40rem]/queue:w-36",
    sort: "next",
  },
] as const satisfies readonly {
  key: string;
  label: string;
  className: string;
  sort?: WorkSort;
}[];

function WorkEntryMark({ entry }: { entry: WorkEntry }) {
  const record = entry.record;
  const seeded =
    entry.kind === "record" ? entry.row.displayImages[0] : undefined;
  const resolvedImage = useEntityDisplayImage(
    record
      ? { entityKind: record.entity, entityId: record.id }
      : { entityKind: "product", entityId: "" },
    record ? seeded : null,
  );
  if (!record) return null;
  return (
    <EntityIdentityMark
      entity={record.entity}
      id={record.id}
      name={record.name ?? entry.title}
      displayImage={seeded ?? resolvedImage}
      pixels={28}
      entityBadge
      preview={false}
    />
  );
}

function WorkTitleCell({
  entry,
  selected,
  onSelect,
  position,
}: {
  entry: WorkEntry;
  selected: boolean;
  onSelect: () => void;
  position: number;
}) {
  const row = entry.kind === "record" ? entry.row : undefined;
  const score = row?.dataQuality?.score;
  const title = entry.record?.name ?? entry.title;
  const detail = title === entry.title ? entry.step : entry.title;
  const mobileFacts = [
    entry.resource,
    score != null ? `score ${score}` : null,
    row?.waitingDays == null ? null : `${row.waitingDays}d`,
    row?.amount == null ? null : formatCurrency(row.amount),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <button
      data-work-position={position}
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className="flex min-h-11 w-full min-w-0 items-center gap-3 py-2 text-left break-words outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset lg:min-h-0"
    >
      <WorkEntryMark entry={entry} />
      <span className="grid min-w-0 flex-1 content-center gap-0.5">
        <span className="text-sm font-semibold text-foreground-strong">
          {title}
        </span>
        <span className="text-xs text-muted-foreground">{detail}</span>
        <span className="text-xs text-muted-foreground lg:hidden">
          {mobileFacts}
        </span>
      </span>
    </button>
  );
}

function LedgerCoverage({ warnings }: { warnings: readonly string[] }) {
  if (warnings.length === 0) return null;
  return (
    <Disclosure
      summary={
        <span className="inline-flex items-center gap-1 text-xs text-warning-ink">
          <WarningIcon aria-hidden className="size-3.5" /> Partial coverage
        </span>
      }
    >
      <ul className="mt-1 grid gap-1 border-l border-hairline-soft pl-2">
        {warnings.map((warning) => (
          <li key={warning}>
            <ShortcodeProse>{warning}</ShortcodeProse>
          </li>
        ))}
      </ul>
    </Disclosure>
  );
}

function LedgerDiagnostics() {
  const read = useQuery(workQueue.diagnostics.queryOptions({}));
  if (read.isError) return <QueryError query={read} title="Work diagnostics" />;
  if (!read.data) return <LoadingLine label="Reading diagnostics…" />;
  return (
    <div className="grid gap-2 text-sm">
      <p className="text-xs text-muted-foreground">
        Observed{" "}
        <time dateTime={read.data.observedAt}>{at(read.data.observedAt)}</time>
      </p>
      {read.data.failures.length > 0 ? (
        <ul className="divide-y divide-hairline-soft">
          {read.data.failures.map((failure) => (
            <li
              key={`${failure.target.type}:${failure.target.type === "ask" ? failure.target.id : `${failure.target.kind}:${failure.target.key}`}:${failure.at}`}
              className="grid gap-1 py-2"
            >
              <div className="flex flex-wrap items-center gap-x-2 font-medium">
                <ShortcodeProse>{failure.label}</ShortcodeProse>
                {failure.record && (
                  <EntityRefLink {...failure.record} shortLabel="Open record" />
                )}
              </div>
              <p className="break-words text-muted-foreground">
                <ShortcodeProse>{failure.error}</ShortcodeProse>
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground">
          No individual failures were reported.
        </p>
      )}
      <Link
        to="/system/background"
        search={{ view: "providers" }}
        className="w-fit text-link hover:underline"
      >
        Sources &amp; provider recovery
      </Link>
    </div>
  );
}

function useLedgerReads(search: WorkLedgerSearch) {
  const enabled = useHydrated();
  const ledger = useInfiniteQuery({
    ...workQueue.ledger.infiniteQueryOptions(
      search.query ? { query: search.query } : {},
      {
        pageParamSchema: z.string().optional(),
        initialPageParam: undefined,
        page: (input, cursor) => ({ ...input, cursor }),
        getNextPageParam: (last) => last.nextCursor || undefined,
      },
    ),
    enabled,
  });
  const scoped = useQuery({
    ...workQueue.ledger.queryOptions(
      search.record ? { id: search.record } : {},
    ),
    enabled: enabled && Boolean(search.record),
  });
  const background = useQuery({
    ...machinery.backgroundWork.queryOptions({
      includeItems: true,
      readOnly: true,
    }),
    enabled,
    refetchInterval: ({ state }) =>
      state.data?.items.some((item) => item.state === "active") ||
      state.data?.drain?.phase === "draining" ||
      state.data?.drain?.phase === "admitting"
        ? 15_000
        : false,
    refetchOnWindowFocus: false,
  });
  const overview = useQuery({
    ...observability.backgroundOverview.queryOptions({
      accountLimit: 1,
      readOnly: true,
    }),
    enabled,
  });
  const schedule = useQuery({
    ...machinery.scheduledJobs.queryOptions({ readOnly: true }),
    enabled,
  });
  const decisions = useInfiniteQuery({
    ...workDecisionsQuery({ limit: 50, domain: search.domain }),
    enabled,
  });
  return { ledger, scoped, background, overview, schedule, decisions };
}

type LedgerReads = ReturnType<typeof useLedgerReads>;

function ledgerWarnings({
  ledger,
  scoped,
  background,
  overview,
  schedule,
}: LedgerReads) {
  const warnings = [
    ...(ledger.data?.pages.flatMap((page) => page.partial) ?? []),
    ...(scoped.data?.partial ?? []),
  ];
  if (background.data?.partialReason)
    warnings.push("Some live work is unavailable in this observation.");
  const liveCount = background.data?.items.length ?? 0;
  if (background.data?.nextCursor || (background.data?.count ?? 0) > liveCount)
    warnings.push(
      `Showing the first ${countLabel(liveCount, "live item", { formatted: true })}.`,
    );
  if (overview.data && !overview.data.data)
    warnings.push("Source coverage has no current snapshot.");
  if (overview.data?.meta.stale)
    warnings.push("Source coverage is from the last saved snapshot.");
  if (
    schedule.data &&
    (!schedule.data.schedulerAvailable || !schedule.data.runsAvailable)
  )
    warnings.push("Some scheduler or Run observations are unavailable.");
  return [...new Set(warnings)];
}

function useLedgerSelection({
  search,
  onSearch,
  entries,
  shown,
  isPriorityUnavailable,
}: {
  search: WorkLedgerSearch;
  onSearch: SearchChange;
  entries: readonly WorkEntry[];
  shown: readonly WorkEntry[];
  isPriorityUnavailable: (entry: WorkEntry, retained: boolean) => boolean;
}) {
  const [selection, setSelection] = useState<{
    entry: WorkEntry;
    record?: string;
    priorityUnavailable: boolean;
  }>();
  const [explicit, setExplicit] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const ledgerRef = useRef<HTMLElement>(null);
  const scopeRef = useRef<HTMLElement>(null);
  const held =
    selection?.record === search.record &&
    (!search.item || selection?.entry.key === search.item)
      ? selection
      : undefined;
  const linked = entries.filter((entry) => entry.record?.id === search.record);
  const initial = search.item
    ? entries.find((entry) => entry.key === search.item)
    : search.record
      ? (linked.find((entry) => entry.kind === "record") ?? linked[0])
      : undefined;
  const fresh = held
    ? entries.find((entry) => entry.key === held.entry.key)
    : initial;
  const selected = fresh ?? held?.entry;
  // An absent row cannot establish that its priority is available again.
  const priorityUnavailable =
    selected !== undefined &&
    (isPriorityUnavailable(selected, !fresh) ||
      (!fresh && held?.priorityUnavailable === true));
  useEffect(() => {
    if (!selected) return;
    const openedFromLink =
      !held &&
      (search.item === selected.key ||
        (search.record && selected.record?.id === search.record));
    const updatedRecord =
      selected.kind === "record" &&
      held?.entry.kind === "record" &&
      (selected.row !== held.entry.row ||
        priorityUnavailable !== held.priorityUnavailable);
    if (openedFromLink || updatedRecord) {
      setSelection({
        entry: selected,
        record: search.record,
        priorityUnavailable,
      });
    }
  }, [held, priorityUnavailable, search.item, search.record, selected]);

  const updateFilters: SearchChange = (patch) => {
    setSelection(undefined);
    setExplicit(false);
    onSearch({ ...patch, record: undefined, item: undefined });
  };
  const close = () => {
    setSelection(undefined);
    setExplicit(false);
    const position = shown.findIndex((entry) => entry.key === selected?.key);
    onSearch({ record: undefined, item: undefined }, true);
    requestAnimationFrame(() => {
      const trigger = ledgerRef.current?.querySelector<HTMLElement>(
        `[data-work-position="${position}"]`,
      );
      (trigger ?? ledgerRef.current)?.focus({ preventScroll: true });
    });
  };
  const pick = (entry: WorkEntry, moveFocus = false) => {
    const record = entry.kind === "record" ? entry.record?.id : undefined;
    setSelection({
      entry,
      record,
      priorityUnavailable: isPriorityUnavailable(entry, false),
    });
    setExplicit(true);
    if (record !== search.record || search.item !== entry.key)
      onSearch({ record, item: entry.key }, true);
    if (moveFocus) requestAnimationFrame(() => headingRef.current?.focus());
  };
  useScopedHotkeys(
    (event) => {
      if (
        event.key === "Escape" &&
        (selection || search.record || search.item)
      ) {
        close();
        return true;
      }
      const step = ["j", "ArrowDown"].includes(event.key)
        ? 1
        : ["k", "ArrowUp"].includes(event.key)
          ? -1
          : 0;
      if (!step || shown.length === 0) return false;
      const focused =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>("[data-work-position]")
          : null;
      if (event.key.startsWith("Arrow") && !focused) return false;
      const focusedPosition = focused?.dataset.workPosition;
      const parsedPosition =
        focusedPosition !== undefined ? Number(focusedPosition) : Number.NaN;
      const current = Number.isInteger(parsedPosition)
        ? parsedPosition
        : shown.findIndex((entry) => entry.key === selected?.key);
      const index = Math.max(0, Math.min(shown.length - 1, current + step));
      const target = shown[index];
      if (!target) return false;
      pick(target);
      ledgerRef.current
        ?.querySelector<HTMLElement>(`[data-work-position="${index}"]`)
        ?.focus();
      return true;
    },
    { scopeRef },
  );

  return {
    selected,
    priorityUnavailable,
    detailOpen: Boolean(explicit || search.record || search.item),
    headingRef,
    ledgerRef,
    scopeRef,
    updateFilters,
    close,
    pick,
    retain: () => {
      if (selected)
        setSelection({
          entry: selected,
          record: search.record,
          priorityUnavailable,
        });
    },
  };
}

function LedgerToolbar({
  search,
  reads,
  entities,
  onFilter,
}: {
  search: WorkLedgerSearch;
  reads: LedgerReads;
  entities: readonly NonNullable<WorkLedgerSearch["entity"]>[];
  onFilter: SearchChange;
}) {
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const { ledger, scoped, background, overview, schedule, decisions } = reads;
  const queries = [
    { query: ledger, title: "ranked outcomes" },
    { query: background, title: "live work" },
    { query: overview, title: "source overview" },
    { query: schedule, title: "scheduled work" },
    { query: decisions, title: "member decisions" },
  ];
  const observed = ledger.data?.pages[0]?.observedAt;
  const quiet = overview.data?.data?.sharedLimits.quietHours;
  const filterFields = useMemo<FilterBarField[]>(
    () => [
      {
        key: "query",
        label: "outcomes",
        type: "text",
        valueType: "text",
        placeholder: "Search outcomes",
      },
      {
        key: "entity",
        label: "Record type",
        type: "select",
        valueType: "enum",
        shelf: "index",
        omnibarScopeLabel: "Type",
        shelfLabel: "Record types",
        allOption: { label: "All types" },
        options: domainEntityFilterOptions(entities),
      },
      {
        key: "state",
        label: "State",
        type: "select",
        valueType: "enum",
        options: workStates.map(({ value, label }) => ({ value, label })),
      },
      ...(search.state === "decision"
        ? [
            {
              key: "domain",
              label: "Decision domain",
              type: "select" as const,
              valueType: "enum" as const,
              options: [{ value: "finance", label: "Finance" }],
            },
          ]
        : []),
      {
        key: "knownGain",
        label: "Known gain",
        type: "select",
        valueType: "enum",
        options: [{ value: "true", label: "Known gain only" }],
      },
    ],
    [entities, search.state],
  );
  const barFilters = useMemo(
    () =>
      filterStateToBarFilters(
        stringRecordToColumnFilters({
          query: search.query,
          entity: search.entity,
          state: search.state,
          domain: search.state === "decision" ? search.domain : undefined,
          knownGain: search.knownGain ? "true" : undefined,
        }),
        filterFields,
      ),
    [
      filterFields,
      search.domain,
      search.entity,
      search.knownGain,
      search.query,
      search.state,
    ],
  );
  const handleFiltersChange = (nextFilters: Filter[]) => {
    const { columnFilters } = normalizeBarFilters(nextFilters, filterFields);
    const values = columnFiltersToStringMap(columnFilters);
    const nextState = workStates.find(
      ({ value }) => value === values.get("state"),
    )?.value;
    onFilter({
      query: values.get("query")?.trim().slice(0, 200) || undefined,
      entity: entities.find((entity) => entity === values.get("entity")),
      state: nextState,
      domain:
        nextState === "decision" && values.get("domain") === "finance"
          ? "finance"
          : undefined,
      knownGain: values.get("knownGain") === "true" ? true : undefined,
    });
  };
  return (
    <header className="mb-3 grid min-w-0 gap-2">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <ActivityIcon aria-hidden className="size-3.5 text-running" />
            {observed ? (
              <>
                Observed{" "}
                <time
                  dateTime={observed}
                  title={at(observed)}
                  className="font-mono tabular-nums"
                >
                  {formatInstant(observed, "monthDayTime")}
                </time>
              </>
            ) : (
              "Ranked forecast"
            )}
          </span>
          <LedgerCoverage warnings={ledgerWarnings(reads)} />
        </div>
        <nav
          aria-label="Work tools"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground pointer-coarse:gap-3"
        >
          <Link
            to="/system/background"
            search={{ view: "jobs" }}
            className="text-link hover:underline"
          >
            Maintenance
          </Link>
          <Link
            to="/system/background"
            search={{ view: "retailers" }}
            className="text-link hover:underline"
          >
            Capture review and files
          </Link>
          <Link to="/finance/triage" className="text-link hover:underline">
            Bank triage
          </Link>
          <Link to="/system/runs" className="text-link hover:underline">
            Runs
          </Link>
          <Button
            size="xs"
            variant="link"
            className="px-0"
            aria-expanded={diagnosticsOpen}
            onClick={() => setDiagnosticsOpen(!diagnosticsOpen)}
          >
            Diagnostics
          </Button>
          <Button
            aria-label="Refresh Work"
            size="icon-xs"
            variant="ghost"
            disabled={queries.some(({ query }) => query.isFetching)}
            onClick={() => {
              for (const { query } of queries) void query.refetch();
              if (scoped.isEnabled) void scoped.refetch();
            }}
          >
            <RefreshIcon aria-hidden className="size-3.5" />
          </Button>
        </nav>
      </div>
      {diagnosticsOpen && <LedgerDiagnostics />}
      <FilterBar
        fields={filterFields}
        filters={barFilters}
        onChange={handleFiltersChange}
        searchKey="query"
        searchPlaceholder="Search outcomes"
        searchRoleLabel="Search Work"
        searchSubmitMode="submit"
        defaultShelfOpen={false}
        trailingSlot={
          <>
            <Button
              variant={search.group ? "secondary" : "outline"}
              size="sm"
              mobileSize="compact"
              aria-pressed={Boolean(search.group)}
              onClick={() =>
                onFilter({ group: search.group ? undefined : true })
              }
              className="min-h-(--input-height) shrink-0 aria-pressed:border-hairline-strong max-sm:min-h-11 pointer-coarse:min-h-11"
            >
              Group by record
            </Button>
            <Button
              variant={search.possible ? "secondary" : "outline"}
              size="sm"
              mobileSize="compact"
              aria-pressed={Boolean(search.possible)}
              onClick={() =>
                onFilter({ possible: search.possible ? undefined : true })
              }
              className="min-h-(--input-height) shrink-0 aria-pressed:border-hairline-strong max-sm:min-h-11 pointer-coarse:min-h-11"
            >
              Possible duplicates
            </Button>
          </>
        }
      />
      {quiet?.active && (
        <p className="text-xs text-muted-foreground">{quiet.summary}</p>
      )}
      {queries
        .filter(({ query }) => query.isError)
        .map(({ query, title }) => (
          <QueryError key={title} query={query} title={title} />
        ))}
    </header>
  );
}

function LedgerEmpty({
  isPending,
  filtered,
  hasNextPage,
  clear,
}: {
  isPending: boolean;
  filtered: boolean;
  hasNextPage: boolean;
  clear: () => void;
}) {
  if (isPending)
    return (
      <div className="grid gap-2 p-4" aria-busy="true">
        <span className="sr-only">Reading Work…</span>
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </div>
    );
  return (
    <div className="grid gap-2 p-4">
      <p className="text-sm text-muted-foreground">
        {filtered
          ? "No matching work on the loaded pages."
          : hasNextPage
            ? "This page contains no open outcomes."
            : "No work reported in the available sources."}
      </p>
      {filtered && (
        <Button size="sm" variant="outline" className="w-fit" onClick={clear}>
          Clear filters
        </Button>
      )}
    </div>
  );
}

function LedgerRows({
  reads,
  search,
  ranks,
  shown,
  selection,
}: {
  reads: LedgerReads;
  search: WorkLedgerSearch;
  ranks: ReadonlyMap<string, number>;
  shown: readonly WorkEntry[];
  selection: ReturnType<typeof useLedgerSelection>;
}) {
  const { ledger, decisions } = reads;
  const sort = search.sort ?? "rank";
  const sortHeader = (column: (typeof workColumns)[number]) => {
    const key = "sort" in column ? column.sort : undefined;
    if (!key) return column.label;
    const active = sort === key;
    return (
      <button
        type="button"
        aria-label={
          key === "rank" ? "Rank" : `Sort by ${column.label.toLowerCase()}`
        }
        className="min-h-6 rounded-chip outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onClick={() =>
          selection.updateFilters({
            sort: key,
            descending: active && !search.descending ? true : undefined,
          })
        }
      >
        {column.label}
        {active && <span aria-hidden>{search.descending ? " ↓" : " ↑"}</span>}
      </button>
    );
  };
  const sortHeadProps = (column: (typeof workColumns)[number]) => {
    const key = "sort" in column ? column.sort : undefined;
    const active = key !== undefined && sort === key;
    return active
      ? {
          "aria-sort": search.descending
            ? ("descending" as const)
            : ("ascending" as const),
        }
      : undefined;
  };
  const columns: StaticTableColumn<WorkEntry>[] = [
    {
      id: "rank",
      header: sortHeader(workColumns[0]),
      headProps: sortHeadProps(workColumns[0]),
      headClassName: workColumns[0].className,
      align: "right",
      numeric: true,
      cellClassName: "h-auto py-2 pl-2 align-top text-xs text-muted-foreground",
      cell: (entry) => {
        const rank = ranks.get(entry.key);
        return rank === undefined ? "—" : formatCount(rank);
      },
    },
    {
      id: "work",
      header: sortHeader(workColumns[1]),
      headProps: sortHeadProps(workColumns[1]),
      headClassName: workColumns[1].className,
      cellClassName: "h-auto px-2 py-0 text-left align-top whitespace-normal",
      cell: (entry, position) => (
        <WorkTitleCell
          entry={entry}
          selected={selection.selected?.key === entry.key}
          position={position}
          onSelect={() => selection.pick(entry, true)}
        />
      ),
    },
    {
      id: "why",
      header: sortHeader(workColumns[2]),
      headProps: sortHeadProps(workColumns[2]),
      headClassName: workColumns[2].className,
      cellClassName:
        "hidden h-auto px-2 py-2 align-top text-xs whitespace-normal text-muted-foreground @[56rem]/queue:table-cell",
      cell: (entry) => <ShortcodeProse>{entry.explanation}</ShortcodeProse>,
    },
    {
      id: "source",
      header: sortHeader(workColumns[3]),
      headProps: sortHeadProps(workColumns[3]),
      headClassName: workColumns[3].className,
      cellClassName:
        "hidden h-auto px-2 py-2 align-top text-xs text-muted-foreground @[40rem]/queue:table-cell",
      cell: (entry) => entry.resource,
    },
    {
      id: "score",
      header: sortHeader(workColumns[4]),
      headProps: sortHeadProps(workColumns[4]),
      headClassName: workColumns[4].className,
      align: "right",
      numeric: true,
      cellClassName:
        "hidden h-auto px-2 py-2 align-top text-xs @[32rem]/queue:table-cell",
      cell: (entry) => {
        const score =
          entry.kind === "record" ? entry.row.dataQuality?.score : null;
        return score == null ? "—" : formatCount(score);
      },
    },
    {
      id: "gain",
      header: sortHeader(workColumns[5]),
      headProps: sortHeadProps(workColumns[5]),
      headClassName: workColumns[5].className,
      align: "right",
      numeric: true,
      cellClassName:
        "hidden h-auto px-2 py-2 align-top text-xs @[32rem]/queue:table-cell",
      cell: (entry) => {
        const gain = workGain(entry);
        return (
          <span
            className={cn(
              gain != null && gain > 0 && "font-semibold text-positive",
            )}
          >
            {gain === null ? "—" : gain > 0 ? `+${gain}` : gain}
          </span>
        );
      },
    },
    {
      id: "waiting",
      header: sortHeader(workColumns[6]),
      headProps: sortHeadProps(workColumns[6]),
      headClassName: workColumns[6].className,
      align: "right",
      numeric: true,
      cellClassName:
        "hidden h-auto px-2 py-2 align-top text-xs @[61rem]/queue:table-cell",
      cell: (entry) => {
        const waitingDays =
          entry.kind === "record" ? entry.row.waitingDays : undefined;
        return waitingDays == null ? "—" : `${formatCount(waitingDays)}d`;
      },
    },
    {
      id: "amount",
      header: sortHeader(workColumns[7]),
      headProps: sortHeadProps(workColumns[7]),
      headClassName: workColumns[7].className,
      align: "right",
      numeric: true,
      cellClassName:
        "hidden h-auto px-2 py-2 align-top text-xs @[61rem]/queue:table-cell",
      cell: (entry) => {
        const amount = entry.kind === "record" ? entry.row.amount : undefined;
        return amount == null ? "—" : formatCurrency(amount);
      },
    },
    {
      id: "next",
      header: sortHeader(workColumns[8]),
      headProps: sortHeadProps(workColumns[8]),
      headClassName: workColumns[8].className,
      cellClassName: "h-auto px-2 py-2 align-top whitespace-normal",
      cell: (entry) => (
        <>
          <WorkEntryStatus entry={entry} />
          {entry.next && (
            <div className="hidden text-xs text-muted-foreground @[56rem]/queue:block">
              {entry.next}
            </div>
          )}
        </>
      ),
    },
  ];
  return (
    <section
      ref={selection.ledgerRef}
      tabIndex={-1}
      aria-label="Ranked outcomes and current work"
      className={cn(
        "@container/queue min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
      )}
    >
      <StaticTable
        aria-label="Work queue"
        layout="fixed"
        rows={shown}
        columns={columns}
        rowKey={(entry) => entry.key}
        className="[overflow-wrap:anywhere]"
        headClassName="h-auto bg-fill-1 px-2 py-2 font-medium"
        rowClassName={(entry) =>
          cn(
            "align-top",
            selection.selected?.key === entry.key
              ? "bg-fill-2"
              : "hover:bg-fill-1",
          )
        }
      />
      {shown.length === 0 && (
        <LedgerEmpty
          isPending={ledger.isPending || decisions.isPending}
          filtered={Boolean(
            search.query ||
            search.state ||
            search.resource ||
            search.entity ||
            search.knownGain,
          )}
          hasNextPage={ledger.hasNextPage || decisions.hasNextPage}
          clear={() =>
            selection.updateFilters({
              query: undefined,
              state: undefined,
              resource: undefined,
              entity: undefined,
              knownGain: undefined,
            })
          }
        />
      )}
      <div className="flex flex-wrap items-center gap-2 border-t border-hairline-soft px-3 py-2 text-xs text-muted-foreground">
        <span className="mr-auto">
          {countLabel(shown.length, "row", { formatted: true })} shown
        </span>
        {decisions.hasNextPage && (
          <Button
            size="sm"
            variant="outline"
            disabled={decisions.isFetching}
            onClick={() => void decisions.fetchNextPage()}
          >
            {decisions.isFetchingNextPage
              ? "Reading decisions…"
              : "Load more decisions"}
          </Button>
        )}
        {ledger.hasNextPage && search.state !== "decision" && (
          <Button
            size="sm"
            variant="outline"
            disabled={ledger.isFetching}
            onClick={() => void ledger.fetchNextPage()}
          >
            {ledger.isFetchingNextPage ? "Reading more…" : "Load more outcomes"}
          </Button>
        )}
      </div>
    </section>
  );
}

function UnrankedRecordCase({
  record,
  scoped,
  headingRef,
  onClose,
}: {
  record: NonNullable<ReturnType<typeof parseShortcode>>;
  scoped: LedgerReads["scoped"];
  headingRef: RefObject<HTMLHeadingElement | null>;
  onClose: () => void;
}) {
  return (
    <div className="grid gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold">
          Record casebook
        </h2>
        <Button size="sm" variant="ghost" onClick={onClose}>
          Back to ledger
        </Button>
      </div>
      {scoped.isSuccess && (
        <div>
          <EntityRefLink entity={record.type} id={record.shortcode} />
        </div>
      )}
      {scoped.isError ? (
        <QueryError query={scoped} title="record work" />
      ) : !scoped.data ? (
        <LoadingLine label="Reading record work…" />
      ) : (
        <p className="text-sm text-muted-foreground">
          {scoped.data.partial.length
            ? "No open checks were returned. Coverage is partial."
            : "No open checks were reported for this record."}
        </p>
      )}
      {scoped.isSuccess && (
        <RecordCaseHistory
          key={record.shortcode}
          record={{ entity: record.type, id: record.shortcode }}
        />
      )}
    </div>
  );
}

export function WorkLedger({
  search,
  onSearch,
}: {
  search: WorkLedgerSearch;
  onSearch: SearchChange;
}) {
  const client = useQueryClient();
  const compact = useMediaQuery("(max-width: 1023px)");
  const reads = useLedgerReads(search);
  const { ledger, scoped, background, overview, schedule, decisions } = reads;
  const live = background.data?.items ?? [];
  const questions = decisions.data?.pages.flatMap((page) => page.items) ?? [];
  const pages = ledger.data?.pages ?? [];
  const rows = [
    ...new Map(
      pages.flatMap((page) => page.items).map((row) => [row.key, row]),
    ).values(),
  ];
  const entries = workEntries({
    rows,
    scopedRows: search.record ? (scoped.data?.items ?? []) : [],
    live,
    goals: overview.data?.data?.goals ?? [],
    jobs: schedule.data?.jobs ?? [],
    maintenance: schedule.data?.maintenance,
    questions,
    ranked: !search.query,
  });
  const ranked = groupWork(
    entries.filter(
      (entry) => entry.kind !== "schedule" && entry.kind !== "goal",
    ),
  ).flatMap(({ items }) => items);
  const ranks = new Map(ranked.map((entry, index) => [entry.key, index + 1]));
  const sorted = sortWork(
    ranked.filter((entry) => matchesWork(entry, search)),
    ranks,
    search,
  );
  const grouped = new Map<string, WorkEntry[]>();
  for (const entry of sorted) {
    const key = entry.record?.id ?? entry.key;
    const group = grouped.get(key) ?? [];
    group.push(entry);
    grouped.set(key, group);
  }
  const shown = search.group ? [...grouped.values()].flat() : sorted;
  const selection = useLedgerSelection({
    entries,
    shown,
    search,
    onSearch,
    isPriorityUnavailable: (entry, retained) =>
      entry.kind === "record" &&
      (pages.some(
        (page) =>
          page.partial.includes(WORK_PRIORITY_TIMEOUT_WARNING) &&
          (retained || page.items.includes(entry.row)),
      ) ||
        (entry.record?.id === search.record &&
          scoped.data?.partial.includes(WORK_PRIORITY_TIMEOUT_WARNING) ===
            true)),
  });
  const sources = entries.filter(
    (entry) => entry.kind === "goal" || entry.kind === "schedule",
  );
  const { selected, detailOpen, close, headingRef, priorityUnavailable } =
    selection;
  const record = search.record ? parseShortcode(search.record) : null;

  const details = selected ? (
    <WorkCasebook
      key={selected.key}
      entry={selected}
      rank={ranks.get(selected.key)}
      live={live}
      questions={questions}
      recent={overview.data?.data?.recentEvents ?? []}
      sourceObservation={overview.data ?? undefined}
      priorityUnavailable={priorityUnavailable}
      recordReason={
        selected.kind === "record" && selected.record?.id === search.record
          ? scoped.data?.items.find((row) => row.key === selected.row.key)
              ?.reason
          : undefined
      }
      headingRef={headingRef}
      onClose={compact ? undefined : close}
      onRetain={selection.retain}
      onPriorityChange={(outcome) => {
        void reconcileLoadedWorkLedger(client, new Set([outcome.id]));
        if (search.record === outcome.id) void scoped.refetch();
      }}
    />
  ) : record ? (
    <UnrankedRecordCase
      record={record}
      scoped={scoped}
      headingRef={headingRef}
      onClose={close}
    />
  ) : (
    <p className="px-4 py-3 text-sm text-muted-foreground">
      Select an outcome to inspect its evidence and next step.
    </p>
  );

  return (
    <section
      ref={selection.scopeRef}
      className="min-w-0"
      aria-label="Work queue"
    >
      <div className="mb-3">
        <WorkSourceStrip
          entries={ranked}
          sources={sources}
          resource={search.resource}
          coverage={Boolean(overview.data?.data && !overview.data.meta.stale)}
          onFilter={(resource) => selection.updateFilters({ resource })}
          onSelect={(entry) => selection.pick(entry, true)}
        />
      </div>
      <LedgerToolbar
        search={search}
        reads={reads}
        entities={[
          ...new Set([
            ...ranked.flatMap((entry) =>
              entry.record ? [entry.record.entity] : [],
            ),
            ...(search.entity ? [search.entity] : []),
          ]),
        ].sort((a, b) =>
          entityRoster[a].plural.localeCompare(entityRoster[b].plural),
        )}
        onFilter={selection.updateFilters}
      />
      {search.possible ? (
        <LikelyDuplicatesList
          confidence="possible"
          domain={search.domain}
          showHeader={false}
        />
      ) : (
        <div
          className={cn(
            "grid min-w-0 items-start overflow-clip rounded-sheet border border-border bg-sheet",
            detailOpen &&
              !compact &&
              "lg:grid-cols-[minmax(0,1.65fr)_minmax(19rem,1fr)]",
          )}
        >
          <LedgerRows
            reads={reads}
            search={search}
            ranks={ranks}
            shown={shown}
            selection={selection}
          />
          {detailOpen &&
            (compact ? (
              <Overlay
                open
                title="Work details"
                onOpenChange={(open) => {
                  if (!open) close();
                }}
                size="lg"
              >
                {details}
              </Overlay>
            ) : (
              <aside
                aria-label="Casebook"
                className="min-w-0 self-stretch border-l border-hairline-soft bg-sheet"
              >
                {details}
              </aside>
            ))}
        </div>
      )}
    </section>
  );
}
