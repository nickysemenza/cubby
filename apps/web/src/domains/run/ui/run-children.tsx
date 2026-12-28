import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useInfiniteQuery } from "@tanstack/react-query";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  type DetailSlotComponent,
  useReportSectionLoad,
} from "~/entity/entity-detail/detail-slots";
import { entityList } from "~/integrations/tanstack-query/generated/domains/entityList.gen";
import { formatCount } from "~/lib/number-format";
import { RecordDot, RecordList, RecordRow } from "~/ui/domain/record-list";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

const FULL_PAGE_SIZE = 25;
const pageIndexParam = z.number().int().nonnegative();

const childRunRow = z.object({
  id: z.string(),
  displayName: z.string().nullish(),
  status: z.string().nullish(),
  displayStatus: z.string().nullish(),
  outcomeLine: z.string().nullish(),
  stateReason: z.string().nullish(),
  wallTime: z.string().nullish(),
  fields: z.record(z.string(), z.unknown()).optional(),
});

function readEnvelopeString(
  row: z.infer<typeof childRunRow>,
  key:
    | "displayName"
    | "displayStatus"
    | "outcomeLine"
    | "stateReason"
    | "wallTime",
): string | null {
  const direct = row[key];
  if (typeof direct === "string" && direct.length > 0) return direct;
  const envelope = row.fields?.[key];
  if (envelope && typeof envelope === "object") {
    const val: unknown = fieldValueOf(envelope as never);
    if (typeof val === "string" && val.length > 0) return val;
  }
  return null;
}

const STATUS_LABELS: Record<string, string> = {
  running: "Running",
  paused: "Paused",
  paused_auth: "Needs authorization",
  paused_offline: "Paused",
  waiting_for_funding: "Waiting for funding",
  needs_review: "Needs review",
  completed: "Completed",
  cancelled: "Cancelled",
  failed: "Failed",
  dispatch_failed: "Dispatch failed",
  retried: "Retried",
};

function dotStateOf(
  status: string | null | undefined,
): "done" | "running" | "warning" | "failed" | "not_reached" {
  switch (status) {
    case "completed":
      return "done";
    case "running":
      return "running";
    case "paused":
    case "paused_auth":
    case "needs_review":
    case "waiting_for_funding":
      return "warning";
    case "failed":
    case "dispatch_failed":
      return "failed";
    default:
      return "not_reached";
  }
}

function badgeVariantOf(
  status: string | null | undefined,
): "positive" | "info" | "warning" | "destructive" | "secondary" {
  switch (status) {
    case "completed":
      return "positive";
    case "running":
      return "info";
    case "paused":
    case "paused_auth":
    case "needs_review":
    case "waiting_for_funding":
      return "warning";
    case "failed":
    case "dispatch_failed":
      return "destructive";
    default:
      return "secondary";
  }
}

function statusLabelOf(status: string | null | undefined): string {
  if (!status) return "Unknown";
  return STATUS_LABELS[status] ?? status.replaceAll("_", " ");
}

/** Compact Child runs list: name, state badge, and progress/outcome line. */
export const RunChildrenSection: DetailSlotComponent<"run"> = ({
  record,
  place,
}) => {
  const overviewLimit = place?.rows ?? null;
  const pageSize = overviewLimit ?? FULL_PAGE_SIZE;
  const query = useInfiniteQuery(
    entityList.list.infiniteQueryOptions(
      {
        entity: "run",
        filters: { parentRunId: [record.id] },
        pagination: { pageIndex: 0, pageSize },
        includeCount: true,
      },
      {
        pageParamSchema: pageIndexParam,
        initialPageParam: 0,
        page: (input, pageIndex) => ({
          ...input,
          pagination: { pageIndex, pageSize },
        }),
        getNextPageParam: (lastPage) =>
          lastPage.meta.hasNextPage ? lastPage.meta.pageIndex + 1 : undefined,
      },
    ),
  );

  const pages = query.data?.pages ?? [];
  const rawItems: unknown[] = pages.flatMap(
    (page) => page.items as readonly unknown[],
  );
  const items = rawItems
    .map((item) => childRunRow.safeParse(item))
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []));
  const visibleItems =
    overviewLimit === null ? items : items.slice(0, overviewLimit);
  const lastMeta = pages.at(-1)?.meta;
  const totalCount =
    lastMeta?.totalCount !== undefined ? lastMeta.totalCount : undefined;
  const hasMore =
    Boolean(query.hasNextPage) ||
    (overviewLimit !== null &&
      totalCount !== undefined &&
      totalCount > overviewLimit);
  const retry = () => void query.refetch();

  useReportSectionLoad(
    place,
    query.isPending && items.length === 0
      ? { state: "pending" }
      : query.isError && items.length === 0
        ? { state: "error", error: query.error, retry }
        : items.length === 0 && totalCount === 0 && !query.isError
          ? { state: "empty", count: 0 }
          : {
              state: "ready",
              count: totalCount ?? items.length,
              hasMore,
              error: query.isError ? query.error : undefined,
              retry: query.isError ? retry : undefined,
            },
  );

  if (query.isPending && items.length === 0)
    return <LoadingLine label="Loading child runs…" />;
  if (query.isError && items.length === 0) {
    return place?.reportLoad ? null : (
      <ErrorDisplay error={query.error} title="child runs" onRetry={retry} />
    );
  }

  if (visibleItems.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No child runs were started by this run.
      </p>
    );
  }

  const remaining =
    totalCount !== undefined ? Math.max(totalCount - items.length, 0) : null;

  return (
    <div className="grid min-w-0 gap-2">
      {query.isError && !place?.reportLoad ? (
        <ErrorDisplay error={query.error} title="child runs" onRetry={retry} />
      ) : null}
      <RecordList
        aria-label={`Child runs (${countLabel(totalCount ?? visibleItems.length, "run")})`}
      >
        {visibleItems.map((child) => {
          const name = readEnvelopeString(child, "displayName");
          const state =
            readEnvelopeString(child, "displayStatus") ?? child.status;
          const outcome = readEnvelopeString(child, "outcomeLine");
          const reason = readEnvelopeString(child, "stateReason");
          const wall = readEnvelopeString(child, "wallTime");
          const progress = [outcome, reason]
            .filter((part): part is string => Boolean(part))
            .join(" · ");
          return (
            <RecordRow
              key={child.id}
              leading={
                <RecordDot
                  state={dotStateOf(state)}
                  label={statusLabelOf(state)}
                />
              }
              primary={
                <RecordPillHost host="mixed">
                  <EntityRefLink
                    entity="run"
                    id={child.id}
                    name={name ?? undefined}
                  />
                </RecordPillHost>
              }
              secondary={progress || wall || undefined}
              trailing={
                <Badge variant={badgeVariantOf(state)} size="xs">
                  {statusLabelOf(state)}
                </Badge>
              }
            />
          );
        })}
      </RecordList>
      {overviewLimit === null && query.hasNextPage ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="justify-self-start"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage
            ? "Loading…"
            : remaining && remaining > 0
              ? `Load more (${formatCount(remaining)} remaining)`
              : "Load more"}
        </Button>
      ) : null}
    </div>
  );
};
