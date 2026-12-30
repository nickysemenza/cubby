import type { SearchDiagnostics } from "@cubby/schemas/search";
import {
  hashKey,
  useQuery,
  useQueryClient,
  type QueryKey,
  type UseQueryOptions,
} from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";

import { lexicalSearch } from "~/integrations/tanstack-query/generated/domains/lexicalSearch.gen";
import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";
import { recordCommandSearch } from "~/lib/perf/perf-store";

import { withSearchDeadline } from "./search-deadline";

const labels = {
  lexical: "Lexical",
  semantic: "Semantic",
  photos: "Photos",
  documents: "Docs",
};
export type SearchLaneId = keyof typeof labels;
type SearchLaneState =
  | "idle"
  | "pending"
  | "ready"
  | "unavailable"
  | "error"
  | "skipped";
export interface SearchLaneMetrics {
  id: SearchLaneId;
  label: string;
  state: SearchLaneState;
  startedAtOffsetMs: number;
  clientMs: number | null;
  resultCount: number;
  diagnostics: SearchDiagnostics | null;
  detail?: string;
}

interface RequestTiming {
  start: number;
  end?: number;
}
const operations = new Set<string>([
  lexicalSearch.grouped.id,
  search.relatedGrouped.id,
  search.photos.id,
  search.documents.id,
]);

export function useSearchLaneTiming(
  query: string,
  scope: string | undefined,
  recordCommand = false,
) {
  const cache = useQueryClient().getQueryCache();
  const requests = useMemo(() => new WeakMap<object, RequestTiming>(), []);
  const hasQuery = Boolean(query.trim());
  // Cache events bracket the actual fetch, including deduplicated requests and retries.
  // Query observers already schedule the renders that expose each transition.
  useLayoutEffect(() => {
    if (!hasQuery) return;
    return cache.subscribe((event) => {
      if (event.type !== "updated" && event.type !== "observerAdded") return;
      const operation = event.query.queryKey[1];
      if (typeof operation !== "string" || !operations.has(operation)) return;
      if (event.type === "observerAdded") {
        // This surface can join a fetch already in flight in another observer.
        if (
          event.query.state.fetchStatus === "fetching" &&
          !requests.has(event.query)
        ) {
          requests.set(event.query, { start: performance.now() });
        }
        return;
      }
      if (event.action.type === "fetch") {
        requests.set(event.query, { start: performance.now() });
      } else if (
        event.action.type === "success" ||
        event.action.type === "error"
      ) {
        const timing = requests.get(event.query);
        if (timing && timing.end === undefined) timing.end = performance.now();
      }
    });
  }, [cache, requests, hasQuery]);
  return useMemo(
    () => ({
      cache,
      requests,
      // oxlint-disable-next-line react/purity -- lane timing starts when the memo's query changes.
      start: performance.now(),
      query,
      scope,
      recordCommand,
    }),
    [cache, requests, query, scope, recordCommand],
  );
}

export type SearchTimeline = ReturnType<typeof useSearchLaneTiming>;
export type SearchLaneGate = "active" | "idle" | "skipped";

type LaneResponse = {
  diagnostics?: SearchDiagnostics;
  status?: "ready" | "unavailable";
  detail?: string;
} & ({ groups: readonly unknown[] } | { results: readonly unknown[] });

export function useSearchLaneQuery<
  Data extends LaneResponse,
  Key extends QueryKey,
>(
  timeline: SearchTimeline,
  id: SearchLaneId,
  gate: SearchLaneGate,
  options: UseQueryOptions<Data, Error, Data, Key>,
) {
  const queryFn = options.queryFn;
  const query = useQuery({
    ...options,
    ...(id !== "lexical" && typeof queryFn === "function"
      ? {
          retry: false,
          queryFn: (context: Parameters<typeof queryFn>[0]) =>
            withSearchDeadline(context.signal, (signal) =>
              Promise.resolve(queryFn({ ...context, signal })),
            ),
        }
      : {}),
  });
  const active = gate === "active";
  const activation = useMemo(
    // oxlint-disable-next-line react/purity -- stamps when the lane becomes active.
    () => ({ at: performance.now(), timeline, active }),
    [timeline, active],
  );
  const entry = timeline.cache.get(hashKey(options.queryKey));
  const request = entry && timeline.requests.get(entry);
  const state: SearchLaneState =
    gate !== "active"
      ? gate
      : query.isFetching || query.isPending || query.isPlaceholderData
        ? "pending"
        : query.isError
          ? "error"
          : (query.data?.status ?? "ready");
  const settled =
    state === "ready" || state === "unavailable" || state === "error";
  // A fresh cache read settles immediately. Keep the response's original server
  // diagnostics available for inspection without reusing its old client RTT.
  const measured =
    active &&
    request &&
    (request.end === undefined ? !settled : request.end >= activation.at)
      ? request
      : undefined;
  const start = Math.max(activation.at, measured?.start ?? activation.at);
  const clientMs = settled
    ? Math.max(0, (measured?.end ?? start) - start)
    : null;
  const data = settled && !query.isError ? query.data : undefined;
  const diagnostics = data?.diagnostics ?? null;
  const resultCount = data
    ? "groups" in data
      ? data.groups.length
      : data.results.length
    : 0;
  const detail =
    state === "error"
      ? query.error?.message
      : (data?.detail ?? (data && !measured ? "Client cache" : undefined));
  const metrics: SearchLaneMetrics = {
    id,
    label: labels[id],
    state,
    startedAtOffsetMs: active ? start - timeline.start : 0,
    clientMs,
    resultCount,
    diagnostics,
    detail,
  };
  const recorded = useRef<{
    activation: typeof activation;
    request?: RequestTiming;
  } | null>(null);
  useEffect(() => {
    if (!timeline.recordCommand || clientMs === null) return;
    if (
      recorded.current?.activation === activation &&
      recorded.current.request === measured
    )
      return;
    recorded.current = { activation, request: measured };
    recordCommandSearch({
      phase: id,
      durationMs: clientMs,
      resultCount,
      scoped: Boolean(timeline.scope),
      queryLength: timeline.query.trim().length,
      serverMs: measured ? diagnostics?.totalMs : undefined,
      usedFuzzy: diagnostics?.usedFuzzy,
    });
  }, [activation, measured, timeline, id, clientMs, resultCount, diagnostics]);
  return { query, metrics };
}
