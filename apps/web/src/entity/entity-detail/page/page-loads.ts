import {
  dataCheck,
  dataCheckPresentation,
  type DataQuality,
} from "@cubby/schemas/data-quality";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import {
  REPORT_BATCH_LIMIT,
  reportSlot,
  type ReportSlot,
} from "@cubby/schemas/entity-report";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type OutputKey,
  type PageSurface,
  type ResolvedRecordPage,
  sectionShows,
  sectionsOn,
} from "@cubby/schemas/record-page";
import {
  type UseQueryResult,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { chunk } from "es-toolkit";
import { useCallback, useEffect, useRef, useState } from "react";

import { entityMetadata } from "~/entity/metadata";
import {
  countedDetailRelations,
  relationCountsQueryOptions,
} from "~/entity/routing/detail-loader";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";

import { supportsEntityGraph } from "../../relationships/entity-relations";
import type { DetailRecordOf, GenericDetailEntity } from "../detail-record";
import type { SectionLoadReport } from "../detail-slots";
import { fieldRecorded } from "../entity-record-fields";
import { detailFiles } from "../generic-entity-summary";
import type { ReadLoad } from "../plan/plan-detail-page";
import { recordPhotos } from "../record-photos";
import {
  connectionsPreviewOptions,
  filterConnectedPreviewViews,
} from "../record-relations";
import { LIVE_REPORT_POLL_MS, syncRecordStatus } from "../report-slot";
import type {
  PageLoadsContextValue,
  SharedChartEntry,
  SharedRecordsEntry,
  SharedReportEntry,
} from "./page-loads-context";
import type { PageOperations } from "./page-operations";

type Field = EntityFieldModel["fields"][number];

/** Bookkeeping "How Cubby knows this" always shows, so Details leaves it out. */
const BOOKKEEPING: ReadonlySet<string> = new Set(["createdAt", "updatedAt"]);

/** Cursor-paged reports read through their own infinite query instead of `getMany`. */
export const PAGED_REPORT_SLOTS: ReadonlySet<ReportSlot> = new Set([
  "run.changes",
  "run.ai-usage",
]);

export const isPagedReportSlot = (slot: ReportSlot): boolean =>
  PAGED_REPORT_SLOTS.has(slot);

/** Deduplicate, sort, drop paged slots, and chunk to the server's batch limit (16). */
export function chunkReportSlots(slots: readonly ReportSlot[]): ReportSlot[][] {
  const batchable = [
    ...new Set(slots.filter((slot) => !isPagedReportSlot(slot))),
  ].sort();
  return batchable.length === 0 ? [] : chunk(batchable, REPORT_BATCH_LIMIT);
}

/** The outputs an open quality check asks about: they stay visible while empty. */
function gapOutputs(
  page: ResolvedRecordPage,
  quality: DataQuality | null | undefined,
): ReadonlySet<OutputKey> {
  return new Set(
    (quality?.gaps ?? []).flatMap(({ check }): OutputKey[] => {
      const parsed = dataCheck.safeParse(check);
      const placement = parsed.success
        ? dataCheckPresentation[parsed.data].placement
        : null;
      if (placement === null) return [];
      if ("field" in placement) return [`field:${placement.field}`];
      if (placement.section === "images") return ["photos"];
      return [
        ...(page.sections.find(({ id }) => id === placement.section)?.draws ??
          []),
      ];
    }),
  );
}

const suffixes = (outputs: Iterable<OutputKey>, prefix: string) => [
  ...new Set(
    [...outputs].flatMap((output) =>
      output.startsWith(prefix) ? [output.slice(prefix.length)] : [],
    ),
  ),
];

/**
 * A read's progress, with what its data says about being empty.
 * A failed refresh never hides behind empty cached data, and stale non-empty
 * data stays visible beside its refetch error.
 */
export function resolveQueryLoad<T>(
  query: Pick<UseQueryResult<T>, "isPending" | "isError" | "data">,
  settled: (data: T) => ReadLoad,
): ReadLoad {
  if (query.data !== undefined) {
    const result = settled(query.data);
    if (!query.isError) return result;
    if (
      result.state === "empty" ||
      (result.state === "ready" && result.count === 0)
    ) {
      return { state: "error" };
    }
    if (result.state === "ready") return { ...result, error: true };
    return result;
  }
  return { state: query.isError ? "error" : "pending" };
}

interface StoredSectionReport {
  state: SectionLoadReport["state"];
  count: number | undefined;
  hasMore: boolean | undefined;
  hasError: boolean;
  error: unknown;
}

const reportedToReadLoad = (report: StoredSectionReport): ReadLoad => {
  if (report.state === "pending") return { state: "pending" };
  if (report.state === "error") return { state: "error" };
  if (report.state === "empty")
    return report.hasError ? { state: "error" } : { state: "empty" };
  if (report.count === 0)
    return report.hasError ? { state: "error" } : { state: "empty" };
  return {
    state: "ready",
    count: report.count,
    hasMore: report.hasMore,
    error: report.hasError || undefined,
  };
};

/**
 * How far every read behind a record page has got, in the terms the planner
 * uses, and how to try a failed one again. Each output names one query shared
 * by planning and drawing, so counts, figures and sections never disagree.
 */
export function usePageLoads<E extends GenericDetailEntity>({
  entity,
  record,
  page,
  surface,
  quality,
  operations,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  page: ResolvedRecordPage;
  surface: PageSurface;
  quality: DataQuality | null | undefined;
  operations: PageOperations;
}) {
  const queryClient = useQueryClient();
  const hydrated = useHydrated();
  const { id } = record;
  const metadata = entityMetadata(queryClient, entity);
  const graph = operations.graph ?? entityGraph;
  const sections = sectionsOn(page, surface);
  const connected = sections.find(({ body }) => body.kind === "connected");
  const shown = new Set(
    sections.flatMap((section) => sectionShows(page, section, surface)),
  );
  const viaPreview = new Set<OutputKey>(
    connected ? (page.remainder[surface].indirect ?? connected.draws) : [],
  );
  const owned = [...shown].filter((output) => !viaPreview.has(output));

  // Map each drawn output back to its owning section so self-reporting bodies
  // (custom `view:` sections, uncounted relations, paged reports) feed the plan.
  const ownerSectionByOutput = new Map<OutputKey, string>();
  for (const section of sections) {
    for (const output of section.draws)
      ownerSectionByOutput.set(output, section.id);
  }

  const [reported, setReported] = useState<
    Readonly<Record<string, StoredSectionReport>>
  >({});
  const retryBySection = useRef<Map<string, () => void>>(new Map());
  const reportSectionLoad = useCallback(
    (sectionId: string, next: SectionLoadReport) => {
      if (next.retry) retryBySection.current.set(sectionId, next.retry);
      else retryBySection.current.delete(sectionId);
      const stored: StoredSectionReport = {
        state: next.state,
        count: next.count,
        hasMore: next.hasMore,
        hasError: next.state === "error" || next.error !== undefined,
        error: next.error,
      };
      setReported((previous) => {
        const current = previous[sectionId];
        if (
          current &&
          current.state === stored.state &&
          current.count === stored.count &&
          current.hasMore === stored.hasMore &&
          current.hasError === stored.hasError &&
          current.error === stored.error
        ) {
          return previous;
        }
        return { ...previous, [sectionId]: stored };
      });
    },
    [],
  );

  const counted = countedDetailRelations(queryClient, entity);
  const counts = useQuery({
    ...relationCountsQueryOptions(entity, id, counted, graph),
    enabled: hydrated && counted.length > 0 && supportsEntityGraph(entity),
  });
  const preview = useQuery({
    ...connectionsPreviewOptions(entity, id),
    enabled:
      hydrated &&
      connected !== undefined &&
      (viaPreview.size > 0 || page.remainder[surface].relations.length > 0) &&
      supportsEntityGraph(entity),
  });
  const source = { entityKind: entity, entityId: id };
  const recordViews = suffixes(owned, "records:");
  const records = useQueries({
    queries: recordViews.map((viewKey) => ({
      ...entityGraph.connectedRecords.queryOptions({
        source,
        viewKey,
        limit: 2,
      }),
      enabled: hydrated,
    })),
  });
  const chartViews = suffixes(owned, "chart:");
  const charts = useQueries({
    queries: chartViews.map((viewKey) => ({
      ...entityGraph.monthlyExpenseSpend.queryOptions({ source, viewKey }),
      enabled: hydrated,
    })),
  });

  const allReportSlots = suffixes(owned, "report:").map((slot): ReportSlot =>
    reportSlot.parse(slot),
  );
  const reportBatches = chunkReportSlots(allReportSlots);
  const pollReports = entity === "run";
  const reportBatchQueries = useQueries({
    queries: reportBatches.map((wanted) => ({
      ...entityReport.getMany.queryOptions({ id, slots: wanted }),
      enabled: hydrated,
      refetchInterval: pollReports
        ? (state: {
            state: {
              data?: { reports: readonly { report: { live?: boolean } }[] };
            };
          }) =>
            state.state.data?.reports.some((entry) => entry.report.live)
              ? LIVE_REPORT_POLL_MS
              : false
        : false,
    })),
  });

  // Keep Run's header record in sync when a polled report batch sees a new status.
  const shownStatus =
    entity === "run" && "status" in record && typeof record.status === "string"
      ? record.status
      : undefined;
  const batchServerStatus = pollReports
    ? reportBatchQueries
        .flatMap((query) => query.data?.reports ?? [])
        .find((entry) => entry.report.status !== undefined)?.report.status
    : undefined;
  useEffect(() => {
    if (pollReports) {
      syncRecordStatus(queryClient, id, batchServerStatus, shownStatus);
    }
  }, [pollReports, queryClient, id, batchServerStatus, shownStatus]);

  const batchIndexBySlot = new Map<ReportSlot, number>();
  reportBatches.forEach((batch, index) => {
    for (const slot of batch) batchIndexBySlot.set(slot, index);
  });

  const gaps = gapOutputs(page, quality);
  const fields: readonly Field[] = metadata.fields.fields;
  const { documents } = detailFiles(entity, record);
  const photoCount = recordPhotos(entity, record).count;
  const active =
    metadata.descriptor.auditable ||
    metadata.summary.detail.activityRelations.length > 0;

  const fieldLoad = (key: string): ReadLoad => {
    if (BOOKKEEPING.has(key)) return { state: "empty" };
    if (entity === "run" && key === "chargedCost") {
      const runRecord = record as unknown as {
        fields?: {
          chargedCost?: unknown;
          chargedUnpricedCount?: unknown;
          chargedCostLabel?: unknown;
        };
      };
      const label = runRecord.fields?.chargedCostLabel
        ? fieldValueOf(runRecord.fields.chargedCostLabel as never)
        : null;
      const cost = runRecord.fields?.chargedCost
        ? (fieldValueOf(runRecord.fields.chargedCost as never) as number | null)
        : 0;
      const unpriced = runRecord.fields?.chargedUnpricedCount
        ? (fieldValueOf(runRecord.fields.chargedUnpricedCount as never) as
            | number
            | null)
        : 0;
      if (!label && (cost ?? 0) === 0 && (unpriced ?? 0) === 0) {
        return { state: "empty" };
      }
    }
    const field = fields.find((candidate) => candidate.key === key);
    return field === undefined || fieldRecorded(entity, record, field)
      ? { state: "ready" }
      : { state: "empty" };
  };

  const reportedFor = (output: OutputKey): StoredSectionReport | undefined => {
    const owner = ownerSectionByOutput.get(output);
    return owner === undefined ? undefined : reported[owner];
  };

  const relationLoad = (relation: string): ReadLoad => {
    const output = `relation:${relation}` as const;
    const selfReported = reportedFor(output);
    if (counted.includes(relation)) {
      const base = resolveQueryLoad(counts, ({ branches }) => ({
        state: "ready",
        count:
          branches.find((branch) => branch.relationshipKey === relation)
            ?.totalCount ?? 0,
      }));
      if (selfReported && base.state === "ready") {
        return {
          ...base,
          count: selfReported.count ?? base.count,
          hasMore: selfReported.hasMore ?? base.hasMore,
          error: base.error || selfReported.hasError || undefined,
        };
      }
      return base;
    }
    if (selfReported) return reportedToReadLoad(selfReported);
    return { state: "ready" };
  };

  const read = (output: OutputKey): ReadLoad | undefined => {
    if (viaPreview.has(output))
      return resolveQueryLoad(preview, ({ views }) => {
        const filtered = filterConnectedPreviewViews(
          views,
          page.remainder[surface].relations,
        );
        return {
          state: "ready",
          count: filtered.reduce((sum, view) => sum + view.totalCount, 0),
        };
      });
    const at = output.indexOf(":");
    const key = output.slice(at + 1);
    switch (at === -1 ? output : output.slice(0, at)) {
      case "field":
        return fieldLoad(key);
      case "relation":
        return relationLoad(key);
      case "records": {
        const query = records[recordViews.indexOf(key)];
        return (
          query &&
          resolveQueryLoad(query, ({ totalCount }) => ({
            state: "ready",
            count: totalCount,
          }))
        );
      }
      case "chart": {
        const query = charts[chartViews.indexOf(key)];
        return (
          query &&
          resolveQueryLoad(query, (months) => ({
            state: months.length > 0 ? "ready" : "empty",
          }))
        );
      }
      case "report": {
        const parsed = reportSlot.safeParse(key);
        if (!parsed.success) return undefined;
        const batchIndex = batchIndexBySlot.get(parsed.data);
        if (batchIndex !== undefined) {
          const query = reportBatchQueries[batchIndex];
          return (
            query &&
            resolveQueryLoad(query, (data) => {
              const report = data.reports.find(
                ({ slot }) => slot === key,
              )?.report;
              return {
                state: report && report.blocks.length > 0 ? "ready" : "empty",
              };
            })
          );
        }
        // Paged report: driven by its section's infinite query.
        const selfReported = reportedFor(output);
        return selfReported
          ? reportedToReadLoad(selfReported)
          : { state: "pending" };
      }
      case "photos":
        return { state: "ready", count: photoCount };
      case "documents":
        return { state: "ready", count: documents.length };
      case "activity":
        return { state: active ? "ready" : "empty" };
      case "timeline":
        return { state: "ready" };
      case "view": {
        const selfReported = reportedFor(output);
        return selfReported ? reportedToReadLoad(selfReported) : undefined;
      }
      default:
        return undefined;
    }
  };

  const loadOf = (output: OutputKey): ReadLoad | undefined => {
    const load = read(output);
    const empty =
      load?.state === "empty" ||
      (load?.state === "ready" && load.count === 0 && !load.error);
    return empty && gaps.has(output) ? { state: "ready" } : load;
  };

  /** The query behind an output that can fail. */
  const queryOf = (output: OutputKey) => {
    if (viaPreview.has(output)) return preview;
    if (output.startsWith("relation:")) {
      const relation = output.slice("relation:".length);
      return counted.includes(relation) ? counts : undefined;
    }
    if (output.startsWith("report:")) {
      const parsed = reportSlot.safeParse(output.slice("report:".length));
      if (!parsed.success) return undefined;
      const batchIndex = batchIndexBySlot.get(parsed.data);
      return batchIndex === undefined
        ? undefined
        : reportBatchQueries[batchIndex];
    }
    if (output.startsWith("records:"))
      return records[recordViews.indexOf(output.slice("records:".length))];
    if (output.startsWith("chart:"))
      return charts[chartViews.indexOf(output.slice("chart:".length))];
    return undefined;
  };

  const reportOf = (slot: ReportSlot): SharedReportEntry | undefined => {
    const batchIndex = batchIndexBySlot.get(slot);
    if (batchIndex === undefined) return undefined;
    const query = reportBatchQueries[batchIndex];
    if (!query) return undefined;
    const entry = query.data?.reports.find((item) => item.slot === slot);
    return {
      isPending: query.isPending,
      isError: query.isError,
      isSuccess: query.isSuccess,
      error: query.error,
      report: entry?.report,
      refetch: () => void query.refetch(),
    };
  };

  const recordsOf = (viewKey: string): SharedRecordsEntry | undefined => {
    const index = recordViews.indexOf(viewKey);
    const query = index === -1 ? undefined : records[index];
    if (!query) return undefined;
    return {
      isPending: query.isPending,
      isError: query.isError,
      error: query.error,
      data: query.data,
      refetch: () => void query.refetch(),
    };
  };

  const chartOf = (viewKey: string): SharedChartEntry | undefined => {
    const index = chartViews.indexOf(viewKey);
    const query = index === -1 ? undefined : charts[index];
    if (!query) return undefined;
    return {
      isPending: query.isPending,
      isError: query.isError,
      error: query.error,
      data: query.data,
      refetch: () => void query.refetch(),
    };
  };

  const context: PageLoadsContextValue = {
    reportOf,
    recordsOf,
    chartOf,
    reportSectionLoad,
  };

  return {
    loadOf,
    reportSectionLoad,
    context,
    /** What failed among `outputs`, ready for a section's or figure's retry. */
    failureOf: (outputs: readonly OutputKey[]) => {
      const failedQueries = [
        ...new Set(outputs.map(queryOf).filter((query) => query?.isError)),
      ];
      const failedSections = [
        ...new Set(
          outputs
            .map((output) => ownerSectionByOutput.get(output))
            .filter(
              (sectionId): sectionId is string =>
                sectionId !== undefined &&
                reported[sectionId]?.hasError === true,
            ),
        ),
      ];
      if (failedQueries.length === 0 && failedSections.length === 0) {
        return null;
      }
      const error =
        failedQueries[0]?.error ??
        reported[failedSections[0] ?? ""]?.error ??
        new Error("Failed to load");
      return {
        error,
        onRetry: () => {
          for (const query of failedQueries) void query?.refetch();
          for (const sectionId of failedSections) {
            retryBySection.current.get(sectionId)?.();
          }
        },
      };
    },
  };
}
