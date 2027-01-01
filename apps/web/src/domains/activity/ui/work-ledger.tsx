import { countLabel } from "@cubby/schemas/values/pluralize";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type RefObject, useEffect, useRef, useState } from "react";
import { z } from "zod";

import { WORK_PRIORITY_TIMEOUT_WARNING } from "~/domains/work/work-ledger-warnings";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatInstant } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCount } from "~/lib/number-format";
import { Picker } from "~/ui/forms/picker";
import { SearchField } from "~/ui/forms/search-field";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { RefreshIcon } from "~/ui/icons/refresh.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";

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
  workEntries,
  workRecordContext,
  workStates,
  type WorkEntry,
  type WorkLedgerSearch,
} from "./work-ledger-model";

type SearchChange = (
  patch: Partial<WorkLedgerSearch>,
  replace?: boolean,
) => void;

const columns =
  "grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-start gap-x-2 sm:grid-cols-[2rem_minmax(0,1fr)_minmax(6rem,0.34fr)_8rem]";

function LedgerSearch({
  query,
  onSearch,
}: {
  query: string;
  onSearch: (query?: string) => void;
}) {
  const [draft, setDraft] = useState(query);
  return (
    <search aria-label="Search Work" className="min-w-0 flex-1">
      <form
        className="flex min-w-0 items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          onSearch(draft.trim().slice(0, 200) || undefined);
        }}
      >
        <SearchField
          label="Search outcomes"
          placeholder="Find work"
          value={draft}
          onChange={setDraft}
          onClear={() => {
            setDraft("");
            onSearch(undefined);
          }}
          className="w-40 min-w-0 flex-1"
          hotkey
        />
        <Button
          type="submit"
          variant="outline"
          size="sm"
          className="max-sm:min-h-11"
        >
          Search
        </Button>
      </form>
    </search>
  );
}

function WorkRow({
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
  const rank = entry.kind === "record" ? entry.rank : undefined;
  const recordContext =
    entry.kind === "record" ? workRecordContext(entry.row) : "";
  return (
    <li className="border-b border-hairline-soft last:border-b-0">
      <button
        data-work-position={position}
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className={cn(
          columns,
          "group/row relative w-full min-w-0 px-3 py-2 text-left outline-none focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-sm:min-h-11",
          selected ? "bg-fill-2" : "hover:bg-fill-1",
        )}
      >
        <span
          className={cn(
            "pt-0.5 font-mono text-xs tabular-nums",
            selected ? "text-link" : "text-muted-foreground",
          )}
        >
          {rank !== undefined ? (
            <>
              <span className="sr-only">Forecast position </span>
              {formatCount(rank)}
            </>
          ) : (
            <span aria-hidden>—</span>
          )}
        </span>
        <span className="grid min-w-0">
          <span
            className="block truncate text-sm font-semibold text-foreground-strong"
            title={entry.title}
          >
            {entry.title}
          </span>
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
            <span className="min-w-0 truncate" title={entry.step}>
              {entry.step}
            </span>
            {recordContext && (
              <span className="shrink-0 font-mono text-2xs tabular-nums">
                {recordContext}
              </span>
            )}
          </span>
          <span className="block truncate text-xs text-muted-foreground sm:hidden">
            {entry.resource}
          </span>
        </span>
        <span
          title={entry.resource}
          className="hidden min-w-0 truncate pt-0.5 text-xs text-muted-foreground sm:block"
        >
          {entry.resource}
        </span>
        <span className="flex items-center justify-end gap-1">
          <WorkEntryStatus entry={entry} />
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0",
              selected
                ? "text-link"
                : "text-muted-foreground opacity-0 group-hover/row:opacity-100",
            )}
          />
        </span>
      </button>
    </li>
  );
}

function WorkResources({
  resources,
  value,
  onChange,
}: {
  resources: readonly string[];
  value?: string;
  onChange: (value?: string) => void;
}) {
  const options = [...new Set([...resources, ...(value ? [value] : [])])]
    .sort((a, b) => a.localeCompare(b))
    .map((resource) => ({ value: resource, label: resource }));
  return (
    <Picker
      mode="choose"
      label="Resource"
      className="w-full shrink-0 sm:w-44"
      options={[{ value: "all", label: "All resources" }, ...options]}
      value={value ?? "all"}
      onValueChange={(next) =>
        onChange(next === "all" ? undefined : (next ?? undefined))
      }
    />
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
  if (!read.data)
    return (
      <output className="text-sm text-muted-foreground">
        Reading diagnostics…
      </output>
    );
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
      <Link to="/system/background" className="w-fit text-link hover:underline">
        Background work &amp; recovery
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
    ...workDecisionsQuery({ limit: search.state === "decision" ? 50 : 8 }),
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
  const held = selection?.record === search.record ? selection : undefined;
  const linked = entries.filter((entry) => entry.record?.id === search.record);
  const initial = search.record
    ? (linked.find((entry) => entry.kind === "record") ?? linked[0])
    : shown[0];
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
      !held && search.record && selected.record?.id === search.record;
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
  }, [held, priorityUnavailable, search.record, selected]);

  const updateFilters: SearchChange = (patch) => {
    setSelection(undefined);
    setExplicit(false);
    onSearch({ ...patch, record: undefined });
  };
  const close = () => {
    setSelection(undefined);
    setExplicit(false);
    onSearch({ record: undefined }, true);
    requestAnimationFrame(() => ledgerRef.current?.focus());
  };
  const pick = (entry: WorkEntry, moveFocus = false) => {
    const record = entry.kind === "record" ? entry.record?.id : undefined;
    setSelection({
      entry,
      record,
      priorityUnavailable: isPriorityUnavailable(entry, false),
    });
    setExplicit(true);
    if (record !== search.record) onSearch({ record }, true);
    if (moveFocus && window.matchMedia("(max-width: 1023px)").matches)
      requestAnimationFrame(() => headingRef.current?.focus());
  };
  useScopedHotkeys(
    (event) => {
      if (event.key === "Escape" && (selection || search.record)) {
        close();
        return true;
      }
      const step = ["j", "ArrowDown"].includes(event.key)
        ? 1
        : ["k", "ArrowUp"].includes(event.key)
          ? -1
          : 0;
      if (!step || shown.length === 0) return false;
      const current = shown.findIndex((entry) => entry.key === selected?.key);
      const index = Math.max(0, Math.min(shown.length - 1, current + step));
      const target = shown[index];
      if (!target) return false;
      pick(target);
      ledgerRef.current
        ?.querySelector<HTMLElement>(`[data-work-position="${index}"]`)
        ?.focus();
      return true;
    },
    { scopeRef: ledgerRef },
  );

  return {
    selected,
    priorityUnavailable,
    detailOpen: Boolean(explicit || search.record),
    headingRef,
    ledgerRef,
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
  resources,
  detailOpen,
  onFilter,
}: {
  search: WorkLedgerSearch;
  reads: LedgerReads;
  resources: readonly string[];
  detailOpen: boolean;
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
  return (
    <header
      className={cn("mb-3 grid min-w-0 gap-2", detailOpen && "max-lg:hidden")}
    >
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
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
        >
          <Link
            to="/system/background"
            search={{ view: "jobs" }}
            className="text-link hover:underline"
          >
            Maintenance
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
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div
          aria-label="Filter by state"
          className="flex max-w-full min-w-0 items-center gap-1 overflow-x-auto whitespace-nowrap"
        >
          {[{ value: undefined, label: "All work" }, ...workStates].map(
            ({ value, label }) => (
              <Button
                key={label}
                size="sm"
                variant={value === search.state ? "secondary" : "ghost"}
                aria-pressed={value === search.state}
                className="shrink-0 max-sm:min-h-11"
                onClick={() => onFilter({ state: value })}
              >
                {label}
              </Button>
            ),
          )}
        </div>
        <div className="flex w-full min-w-0 flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
          <WorkResources
            resources={resources}
            value={search.resource}
            onChange={(resource) => onFilter({ resource })}
          />
          <LedgerSearch
            key={search.query ?? ""}
            query={search.query ?? ""}
            onSearch={(query) => onFilter({ query })}
          />
        </div>
      </div>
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

function LedgerGroupNote({
  label,
  searched,
  observed,
}: {
  label: string;
  searched: boolean;
  observed?: string;
}) {
  if (label === "Ranked outcomes" && !searched)
    return "Ranked estimate · actual picks depend on availability";
  if (label === "In progress" && observed) return `Observed ${at(observed)}`;
  if (label === "Scans & recurring work") return "Cadence estimates";
  if (label === "Priority" || label === "Member decisions")
    return (
      <Link
        to="/work"
        search={{ tab: "decide" }}
        className="text-link hover:underline"
      >
        Open Decide
      </Link>
    );
  return null;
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
      <div className="grid gap-2 p-4">
        <output className="sr-only">Reading Work</output>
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
  groups,
  shown,
  selection,
}: {
  reads: LedgerReads;
  search: WorkLedgerSearch;
  groups: ReturnType<typeof groupWork>;
  shown: readonly WorkEntry[];
  selection: ReturnType<typeof useLedgerSelection>;
}) {
  const { ledger, background, decisions } = reads;
  const position = new Map(shown.map((entry, index) => [entry.key, index]));
  const filteringDecisions = search.state === "decision";
  return (
    <section
      ref={selection.ledgerRef}
      tabIndex={-1}
      aria-label="Ranked outcomes and current work"
      className={cn(
        "min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selection.detailOpen && "max-lg:hidden",
      )}
    >
      <div
        className={cn(
          columns,
          "border-b border-hairline-soft bg-fill-1 px-3 py-2 text-xs font-medium text-muted-foreground",
        )}
      >
        <span aria-label="Forecast position">#</span>
        <span>Outcome &amp; current step</span>
        <span className="hidden sm:inline">Resource</span>
        <span className="text-right">State</span>
      </div>
      {groups.map(({ label, items }) => (
        <section
          key={label}
          aria-label={label}
          className="border-b border-hairline-soft last:border-b-0"
        >
          <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 bg-canvas px-3 py-1.5">
            <h2 className="text-xs font-semibold text-foreground-strong">
              {label}
            </h2>
            <span className="text-xs text-muted-foreground">
              <LedgerGroupNote
                label={label}
                searched={Boolean(search.query)}
                observed={background.data?.observedAt}
              />
            </span>
          </div>
          <ol>
            {items.map((entry) => (
              <WorkRow
                key={entry.key}
                entry={entry}
                selected={selection.selected?.key === entry.key}
                position={position.get(entry.key) ?? 0}
                onSelect={() => selection.pick(entry, true)}
              />
            ))}
          </ol>
        </section>
      ))}
      {shown.length === 0 && (
        <LedgerEmpty
          isPending={ledger.isPending || decisions.isPending}
          filtered={Boolean(search.query || search.state || search.resource)}
          hasNextPage={ledger.hasNextPage || decisions.hasNextPage}
          clear={() =>
            selection.updateFilters({
              query: undefined,
              state: undefined,
              resource: undefined,
            })
          }
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline-soft px-3 py-2 text-xs text-muted-foreground">
        <span>
          {countLabel(shown.length, "row", { formatted: true })} shown
        </span>
        {decisions.hasNextPage &&
          (filteringDecisions || search.query ? (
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
          ) : (
            <Link
              to="/work"
              search={{ tab: "decide" }}
              className="text-link hover:underline"
            >
              All decisions
            </Link>
          ))}
        {ledger.hasNextPage && !filteringDecisions && (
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
        <output className="text-sm text-muted-foreground">
          Reading record work…
        </output>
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
  const groups = groupWork(
    entries.filter((entry) => matchesWork(entry, search)),
  );
  const shown = groups.flatMap(({ items }) => items);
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
  const { selected, detailOpen, close, headingRef, priorityUnavailable } =
    selection;
  const record = search.record ? parseShortcode(search.record) : null;

  return (
    <section className="min-w-0" aria-label="Work ledger">
      <LedgerToolbar
        search={search}
        reads={reads}
        resources={entries.map((entry) => entry.resource)}
        onFilter={selection.updateFilters}
        detailOpen={detailOpen}
      />
      <div className="grid min-w-0 items-start overflow-clip rounded-sheet border border-border bg-sheet lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
        <LedgerRows
          reads={reads}
          search={search}
          groups={groups}
          shown={shown}
          selection={selection}
        />
        <aside
          aria-label="Casebook"
          className={cn(
            "min-w-0 self-stretch border-hairline-soft bg-sheet lg:border-l",
            !detailOpen && "max-lg:hidden",
          )}
        >
          {selected ? (
            <WorkCasebook
              key={selected.key}
              entry={selected}
              live={live}
              questions={questions}
              recent={overview.data?.data?.recentEvents ?? []}
              sourceObservation={overview.data ?? undefined}
              priorityUnavailable={priorityUnavailable}
              recordReason={
                selected.kind === "record" &&
                selected.record?.id === search.record
                  ? scoped.data?.items.find(
                      (row) => row.key === selected.row.key,
                    )?.reason
                  : undefined
              }
              headingRef={headingRef}
              onClose={detailOpen ? close : undefined}
              onRetain={selection.retain}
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
          )}
        </aside>
      </div>
    </section>
  );
}
