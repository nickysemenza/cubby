import { CheckCircleIcon } from "@phosphor-icons/react/dist/csr/CheckCircle";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import {
  todayKind,
  type TodayAction,
  type TodayKind,
  type TodayRow,
} from "~/contracts/today.contract";
import { ScopeChips } from "~/entity/suggestions/queue/scope-chips";
import { parseRecordParam } from "~/entity/suggestions/queue/suggestions-search";
import { SweepStatusLine } from "~/entity/suggestions/queue/sweep-status";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { suggestions } from "~/integrations/tanstack-query/generated/domains/suggestions.gen";
import { today } from "~/integrations/tanstack-query/generated/domains/today.gen";
import { formatCompactRelative } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { useDisplayNow } from "~/ui/hooks/use-display-now";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Badge } from "~/ui/reui/badge";

import {
  NeedsYouCardBody,
  NeedsYouSubject,
  TODAY_KINDS,
  type CardHandlers,
} from "./needs-you-card";
import type { TodaySearch } from "./today-search";

/** Home's key figure and the navigation count share the member-gap read. */
export function useNeedsYou() {
  return useQuery(machinery.needsYou.queryOptions({}));
}

const PAGE_SIZE = 50;

/** The Today report's first page for a kind chip; the route loader preloads it. */
export const needsYouQueryOptions = (kind: TodayKind | undefined) =>
  cursorQueryOptions(today.needsYou, {
    kind: kind ? [kind] : undefined,
    limit: PAGE_SIZE,
  });

/**
 * Focus that owns its keys: text entry, a picker, a menu, a dialog or a
 * segmented group. The list's letters never steal keys from them.
 */
const ownsKeys = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) ||
    target.closest(
      "[role=combobox],[role=listbox],[role=menu],[role=menubar],[role=menuitem],[role=option],[role=dialog],[role=alertdialog],[role=group][aria-label],[aria-haspopup]:not([aria-haspopup=false])",
    ) !== null);

/** A control that answers Enter itself. */
const activatesOnEnter = (target: EventTarget | null) =>
  target instanceof Element && target.closest("a, button, summary") !== null;

const ACTION_KEYS = new Map<string, TodayAction>(
  Object.entries({
    y: "accept",
    n: "reject",
    e: "edit",
    s: "skip",
    o: "open",
    enter: "open",
  }),
);

/** What `accept` says on each kind that offers it. */
const acceptLabel = (row: TodayRow) =>
  row.kind === "overdue_task" ? "Mark done" : "Accept";

const ageOf = (since: string, now: number | undefined) =>
  now === undefined
    ? ""
    : formatCompactRelative(since, now).replace(/ ago$/, "");

function TierBadge({ row }: { row: TodayRow }) {
  if (row.tier === "overdue")
    return (
      <Badge variant="warning-light" size="xs">
        {row.kind === "aging_evidence" ? "Waiting" : "Overdue"}
      </Badge>
    );
  if (row.kind === "member_hold")
    return (
      <Badge variant="outline" size="xs">
        Your call
      </Badge>
    );
  return null;
}

function KindChip({
  label,
  count,
  pressed,
  onClick,
}: {
  label: string;
  count: number | undefined;
  pressed: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      size="xs"
      variant={pressed ? "secondary" : "outline"}
      aria-pressed={pressed}
      onClick={onClick}
      className="max-md:min-h-11 max-md:px-3"
    >
      {label}
      {count !== undefined ? (
        <span className="font-mono text-muted-foreground tabular-nums">
          {formatCount(count)}
        </span>
      ) : null}
    </Button>
  );
}

function ListRow({
  row,
  current,
  skipped,
  now,
  onSelect,
}: {
  row: TodayRow;
  current: boolean;
  skipped: boolean;
  now: number | undefined;
  onSelect: () => void;
}) {
  const kind = TODAY_KINDS[row.kind];
  const Glyph = kind.icon;
  return (
    <li className="border-b border-hairline-soft">
      <button
        type="button"
        aria-current={current ? "true" : undefined}
        onClick={onSelect}
        className={cn(
          "grid w-full min-w-0 grid-cols-[0.875rem_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-px px-3 py-1.5 text-left outline-none hover:bg-(--row-hover) focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-md:min-h-11",
          current && "bg-(--row-current) hover:bg-(--row-current)",
        )}
      >
        <Glyph aria-hidden className="size-3.5 text-muted-foreground" />
        <span
          className={cn(
            "truncate text-sm/4.5",
            skipped
              ? "text-muted-foreground"
              : "font-medium text-foreground-strong",
          )}
        >
          {row.title}
        </span>
        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
          {ageOf(row.since, now)}
        </span>
        <span className="col-start-2 flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
          <span className="truncate">
            {row.detail ? `${kind.label} · ${row.detail}` : kind.label}
          </span>
          <TierBadge row={row} />
          {skipped ? (
            <Badge variant="outline" size="xs">
              Skipped
            </Badge>
          ) : null}
        </span>
      </button>
    </li>
  );
}

function KeyHint({ keys, children }: { keys: string[]; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1">
      {keys.map((key) => (
        <Kbd key={key}>{key}</Kbd>
      ))}
      {children}
    </span>
  );
}

/**
 * Today's Needs you: one flat ranked list with kind chips, and the selected
 * row's card beside it. j/k move, y accepts, n rejects, e edits, s skips,
 * Enter or o opens. A money or identity row has no one-key write: y and e put
 * the member in its existing editor, which confirms the write.
 */
export function NeedsYouList({
  search,
  onSearch,
}: {
  search: TodaySearch;
  onSearch: (patch: Partial<TodaySearch>) => void;
}) {
  const navigate = useNavigate();
  const now = useDisplayNow();
  const query = useInfiniteQuery(needsYouQueryOptions(search.kind));
  const runSuggestions = useQuery({
    ...suggestions.list.queryOptions({ runId: search.run, limit: 200 }),
    enabled: search.run !== undefined,
  });
  const recordCode = parseRecordParam(search.record)?.code;
  const scoped = recordCode !== undefined || search.run !== undefined;
  // A pair names either record; the record's own Suggestions say which rows are its.
  const recordSuggestions = useQuery({
    ...suggestions.list.queryOptions({
      recordIds: recordCode ? [recordCode] : [],
      limit: 200,
    }),
    enabled: recordCode !== undefined,
  });

  const first = query.data?.pages[0];
  const generatedAt = first?.generatedAt;
  // An answered row leaves at once; the next report replaces this guess.
  const [settled, setSettled] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [skipped, setSkipped] = useState<readonly string[]>([]);
  const [selectedId, setSelectedId] = useState<string>();

  const rows = useMemo(() => {
    const seen = new Set<string>();
    const inRun = runSuggestions.data
      ? new Set(runSuggestions.data.items.map((item) => item.suggestionId))
      : null;
    const ofRecord = recordSuggestions.data
      ? {
          ids: new Set(
            recordSuggestions.data.items.map((item) => item.suggestionId),
          ),
          records: new Set(
            recordSuggestions.data.items.flatMap((item) => [
              item.record.id,
              ...(item.other ? [item.other.id] : []),
            ]),
          ),
        }
      : null;
    const loaded = (query.data?.pages ?? [])
      .flatMap((page) => page.rows)
      .filter((row) => {
        if (seen.has(row.id)) return false;
        seen.add(row.id);
        if (generatedAt && settled.get(row.id) === generatedAt) return false;
        if (
          recordCode &&
          row.subject?.id !== recordCode &&
          !(
            "suggestionId" in row.source &&
            ofRecord?.ids.has(row.source.suggestionId)
          ) &&
          !(
            (row.kind === "transfer_pair" || row.kind === "product_merge") &&
            row.subject &&
            ofRecord?.records.has(row.subject.id)
          )
        )
          return false;
        if (search.run)
          return (
            "suggestionId" in row.source &&
            (inRun?.has(row.source.suggestionId) ?? false)
          );
        return true;
      });
    // Skipped rows wait at the end, in the order they were skipped.
    const later = new Map(loaded.map((row) => [row.id, row]));
    return [
      ...loaded.filter((row) => !skipped.includes(row.id)),
      ...skipped.flatMap((id) => later.get(id) ?? []),
    ];
  }, [
    query.data,
    runSuggestions.data,
    recordSuggestions.data,
    generatedAt,
    settled,
    skipped,
    recordCode,
    search.run,
  ]);

  // A scope filters loaded rows, so it reads every page.
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  useEffect(() => {
    if (scoped && hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [scoped, hasNextPage, isFetchingNextPage, fetchNextPage]);

  // The selection survives its row leaving: the row now at that index is next.
  const lastIndex = useRef(0);
  const selectedIndex = rows.findIndex((row) => row.id === selectedId);
  const index =
    selectedIndex >= 0
      ? selectedIndex
      : Math.min(lastIndex.current, rows.length - 1);
  const current = rows[index];
  useEffect(() => {
    lastIndex.current = Math.max(index, 0);
  }, [index]);

  const listRef = useRef<HTMLUListElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const handlers = useRef<CardHandlers>({});
  const reveal = () =>
    requestAnimationFrame(() =>
      listRef.current
        ?.querySelector("[aria-current=true]")
        ?.scrollIntoView({ block: "nearest" }),
    );
  const select = (row: TodayRow | undefined) => {
    if (!row) return;
    setSelectedId(row.id);
    reveal();
  };

  const openRow = (row: TodayRow) => {
    if (!row.open) return;
    // SAFETY: the report names an existing route with its own validated search.
    void navigate({
      to: row.open.to,
      search: row.open.search,
      hash: row.open.hash,
    } as never);
  };
  const settle = (row: TodayRow) => {
    if (generatedAt)
      setSettled((previous) => new Map(previous).set(row.id, generatedAt));
  };
  const act = (action: TodayAction | "next" | "previous") => {
    if (action === "next" || action === "previous") {
      const next = rows[index + (action === "next" ? 1 : -1)];
      if (next) select(next);
      else if (action === "next" && hasNextPage && !isFetchingNextPage)
        void fetchNextPage();
      return;
    }
    if (!current) return;
    const offered = (candidate: TodayAction) =>
      current.actions.includes(candidate);
    const edit = () => {
      if (offered("edit") && handlers.current.edit) handlers.current.edit();
      else openRow(current);
    };
    switch (action) {
      case "accept":
        // Without a one-key write, y opens the existing editor to confirm in.
        if (offered("accept")) handlers.current.accept?.();
        else edit();
        return;
      case "reject":
        if (offered("reject")) handlers.current.reject?.();
        return;
      case "edit":
        edit();
        return;
      case "open":
        openRow(current);
        return;
      case "skip":
        setSkipped((previous) => [
          ...previous.filter((id) => id !== current.id),
          current.id,
        ]);
        select(rows[index + 1] ?? rows[0]);
    }
  };

  const keys = useRef(act);
  keys.current = act;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        ownsKeys(event.target)
      )
        return;
      const key = event.key.toLowerCase();
      const action =
        key === "j" || key === "arrowdown"
          ? "next"
          : key === "k" || key === "arrowup"
            ? "previous"
            : ACTION_KEYS.get(key);
      if (!action || (key === "enter" && activatesOnEnter(event.target)))
        return;
      event.preventDefault();
      keys.current(action);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const counts = first?.counts;
  const all = counts
    ? todayKind.options.reduce((sum, kind) => sum + (counts[kind] ?? 0), 0)
    : undefined;
  const chips = todayKind.options.filter(
    (kind) => (counts?.[kind] ?? 0) > 0 || kind === search.kind,
  );

  return (
    <section
      aria-labelledby="needs-you-heading"
      className="record-card @container/needs flex min-w-0 flex-col overflow-hidden p-0!"
    >
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-2.5">
        <h2
          id="needs-you-heading"
          className="text-base/4.5 font-semibold text-foreground"
        >
          Needs you
        </h2>
        {all !== undefined ? (
          <Badge variant={all > 0 ? "warning-light" : "outline"} size="xs">
            <span className="tabular-nums">{formatCount(all)}</span>
          </Badge>
        ) : null}
        <fieldset
          aria-label="Needs you kinds"
          className="ml-1 flex min-w-0 flex-wrap items-center gap-1"
        >
          <KindChip
            label="All"
            count={all}
            pressed={search.kind === undefined}
            onClick={() => onSearch({ kind: undefined })}
          />
          {chips.map((kind) => (
            <KindChip
              key={kind}
              label={TODAY_KINDS[kind].label}
              count={counts?.[kind]}
              pressed={search.kind === kind}
              onClick={() =>
                onSearch({ kind: search.kind === kind ? undefined : kind })
              }
            />
          ))}
        </fieldset>
      </div>
      {scoped || search.sweep ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-3 py-2">
          <ScopeChips
            record={search.record}
            runId={search.run}
            onClear={(scope) => onSearch({ [scope]: undefined })}
          />
          {search.sweep ? (
            <SweepStatusLine
              key={search.sweep}
              runId={search.sweep}
              // A finished Sweep published new Suggestions.
              onSettled={() => void query.refetch()}
            />
          ) : null}
        </div>
      ) : null}
      {query.isPending ? (
        <div
          aria-busy="true"
          aria-label="Loading Needs you"
          className="grid gap-2 p-3"
        >
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-2/3" />
        </div>
      ) : query.isError ? (
        <div className="p-3">
          <ErrorDisplay
            error={query.error}
            title="Needs you"
            onRetry={() => void query.refetch()}
          />
        </div>
      ) : !current ? (
        <div className="flex flex-col items-center gap-1 px-4 py-10 text-center">
          <CheckCircleIcon aria-hidden className="size-5 text-positive" />
          <p className="text-base/5 font-semibold text-foreground">
            Nothing needs you
          </p>
          <p className="text-sm text-muted-foreground">
            {search.kind || scoped
              ? "Nothing matches this filter."
              : "Cubby will ask here when it can’t decide on its own."}
          </p>
          {search.kind || scoped ? (
            <Button
              size="sm"
              variant="outline"
              className="mt-2"
              onClick={() =>
                onSearch({ kind: undefined, record: undefined, run: undefined })
              }
            >
              Show everything
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="grid min-h-0 grid-cols-1 @min-[44rem]/needs:h-[min(40rem,calc(100dvh-11rem))] @min-[44rem]/needs:grid-cols-[19rem_minmax(0,1fr)]">
          <div className="max-h-80 min-h-0 overflow-y-auto border-border @max-[44rem]/needs:order-2 @max-[44rem]/needs:border-t @min-[44rem]/needs:max-h-none @min-[44rem]/needs:border-r">
            <ul ref={listRef} aria-label="Needs you">
              {rows.map((row) => (
                <ListRow
                  key={row.id}
                  row={row}
                  current={row.id === current.id}
                  skipped={skipped.includes(row.id)}
                  now={now}
                  onSelect={() => setSelectedId(row.id)}
                />
              ))}
            </ul>
            {hasNextPage ? (
              <div className="px-3 py-2">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={isFetchingNextPage}
                  onClick={() => void fetchNextPage()}
                >
                  {isFetchingNextPage ? "Loading…" : "Show more"}
                </Button>
              </div>
            ) : null}
          </div>
          <NeedsYouCard
            // Each row owns its draft, dialogs and errors.
            key={current.id}
            row={current}
            now={now}
            handlers={handlers}
            body={bodyRef}
            onAct={act}
            onSettled={() => settle(current)}
          />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-1.5 text-2xs text-muted-foreground max-md:hidden">
        <KeyHint keys={["j", "k"]}>move</KeyHint>
        <KeyHint keys={["y"]}>accept</KeyHint>
        <KeyHint keys={["n"]}>reject</KeyHint>
        <KeyHint keys={["e"]}>edit</KeyHint>
        <KeyHint keys={["s"]}>skip</KeyHint>
        <KeyHint keys={["↵"]}>open</KeyHint>
        <span className="ml-auto">
          Overdue and waiting first, then money, then oldest
        </span>
      </div>
    </section>
  );
}

/** The selected row: what it asks, its existing review, what accepting writes, its answers. */
function NeedsYouCard({
  row,
  now,
  handlers,
  body,
  onAct,
  onSettled,
}: {
  row: TodayRow;
  now: number | undefined;
  handlers: React.RefObject<CardHandlers>;
  body: React.RefObject<HTMLDivElement | null>;
  onAct: (action: TodayAction) => void;
  onSettled: () => void;
}) {
  const kind = TODAY_KINDS[row.kind];
  const Glyph = kind.icon;
  const offered = (action: TodayAction) => row.actions.includes(action);
  const age = ageOf(row.since, now);
  return (
    <article
      aria-label={row.title}
      className="flex min-h-0 min-w-0 flex-col @max-[44rem]/needs:order-1"
    >
      <div className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto px-4 pt-3.5 pb-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" size="xs">
            <Glyph aria-hidden />
            {kind.label}
          </Badge>
          <TierBadge row={row} />
          {age ? (
            <span className="ml-auto text-2xs text-muted-foreground tabular-nums">
              {age === "now" ? "asked just now" : `asked ${age} ago`}
            </span>
          ) : null}
        </div>
        <div className="grid gap-1">
          <h3 className="text-base/5 font-semibold text-balance text-foreground-strong">
            {row.title}
          </h3>
          {row.detail ? (
            <p className="text-sm text-muted-foreground">{row.detail}</p>
          ) : null}
          <NeedsYouSubject row={row} />
        </div>
        <div ref={body} className="grid min-w-0 gap-2 empty:hidden">
          <NeedsYouCardBody
            row={row}
            handlers={handlers}
            body={body}
            onSettled={onSettled}
          />
        </div>
        {row.effect.length > 0 ? (
          <div className="rounded-md bg-muted px-2.5 py-2">
            <h4 className="text-2xs font-medium text-muted-foreground">
              {offered("accept")
                ? `${acceptLabel(row)} writes exactly this`
                : "Confirming writes exactly this"}
            </h4>
            <ul className="mt-0.5 grid gap-0.5 text-sm">
              {row.effect.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 border-t border-border px-4 py-2.5">
        {offered("accept") ? (
          <Button
            size="sm"
            aria-keyshortcuts="Y"
            className="max-md:min-h-11"
            onClick={() => onAct("accept")}
          >
            {acceptLabel(row)} <Kbd>y</Kbd>
          </Button>
        ) : null}
        {offered("reject") ? (
          <Button
            size="sm"
            variant="outline"
            aria-keyshortcuts="N"
            className="max-md:min-h-11"
            onClick={() => onAct("reject")}
          >
            Reject <Kbd>n</Kbd>
          </Button>
        ) : null}
        {offered("edit") ? (
          <Button
            size="sm"
            variant={offered("accept") ? "outline" : "default"}
            aria-keyshortcuts={offered("accept") ? "E" : "E Y"}
            className="max-md:min-h-11"
            onClick={() => onAct("edit")}
          >
            {offered("accept") ? "Edit" : "Review"} <Kbd>e</Kbd>
          </Button>
        ) : null}
        {row.open && offered("open") ? (
          <Button
            size="sm"
            variant="outline"
            aria-keyshortcuts="O"
            className="max-md:min-h-11"
            onClick={() => onAct("open")}
          >
            Open <Kbd>o</Kbd>
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          aria-keyshortcuts="S"
          className="max-md:min-h-11"
          onClick={() => onAct("skip")}
        >
          Skip <Kbd>s</Kbd>
        </Button>
        <span className="ml-auto text-2xs text-muted-foreground">
          {offered("accept")
            ? "Applies at once. Change it later on the record."
            : "Nothing is written until you confirm."}
        </span>
      </div>
    </article>
  );
}
