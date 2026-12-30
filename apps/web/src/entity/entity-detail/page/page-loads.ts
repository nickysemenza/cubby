import {
  dataCheck,
  dataCheckPresentation,
  type DataQuality,
} from "@cubby/schemas/data-quality";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import {
  REPORT_BATCH_LIMIT,
  reportSlot,
  type ReportSetting,
  type ReportSlot,
} from "@cubby/schemas/entity-report";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  isPagedReport,
  isPageRead,
  type OutputKey,
  type PageSurface,
  type ResolvedRecordPage,
  type ResolvedSection,
  sectionShows,
  sectionsOn,
} from "@cubby/schemas/record-page";
import {
  type UseQueryResult,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { chunk, partition } from "es-toolkit";
import { useCallback, useEffect, useRef, useState } from "react";

import { entityMetadata } from "~/entity/metadata";
import { useEntityWebPlugin } from "~/entity/plugin-registry";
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
import { connectedViews, type ReadLoad } from "../plan/plan-detail-page";
import { recordPhotos } from "../record-photos";
import { connectionsPreviewOptions } from "../record-relations";
import { reportIsEmpty } from "../report-empty";
import { reportFailureOf } from "../report-failure";
import { isCutTo } from "../report-limit";
import { LIVE_REPORT_POLL_MS, syncRecordStatus } from "../report-slot";
import type {
  PageLoadsContextValue,
  SharedChartEntry,
  SharedRecordsEntry,
  SharedReportEntry,
} from "./page-loads-context";
import type { PageOperations } from "./page-operations";

type Field = EntityFieldModel["fields"][number];

const useNoReportSetting = (): ReportSetting | undefined => undefined;

/** Bookkeeping "How Cubby knows this" always shows, so Details leaves it out. */
const BOOKKEEPING: ReadonlySet<string> = new Set(["createdAt", "updatedAt"]);

/** Deduplicate, sort, drop paged slots (they load through their own section), and chunk to the server's batch limit (16). */
export function chunkReportSlots(slots: readonly ReportSlot[]): ReportSlot[][] {
  const batchable = [
    ...new Set(slots.filter((slot) => !isPagedReport(slot))),
  ].sort();
  return chunk(batchable, REPORT_BATCH_LIMIT);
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
  const empty = report.state === "empty" || report.count === 0;
  if (report.state === "error" || (empty && report.hasError))
    return { state: "error", hasMore: report.hasMore };
  if (empty && report.hasMore !== true) return { state: "empty" };
  return {
    state: "ready",
    ...listedCount(report.count, report.hasMore),
    error: report.hasError || undefined,
  };
};

/**
 * A table can list more than its own count: descendants' rows under a record
 * with none of its own. That count of 0 stays, so View all does too.
 */
const listedCount = (
  count: number | undefined,
  hasMore: boolean | undefined,
) => ({
  count,
  hasMore,
  ...(count === 0 && hasMore === true ? { kept: true } : {}),
});

/**
 * What a section last said about its own read, after `next`. A replacement
 * read (another page size) starts from nothing, so while it loads or fails the
 * page keeps what it knew. In the full view "no more" only means every page is
 * loaded, not that the overview would fit it: only the overview's own read
 * takes the full view away.
 */
export function mergeSectionReport(
  current: StoredSectionReport | undefined,
  next: SectionLoadReport,
  full: boolean,
): StoredSectionReport {
  if (
    next.state === "pending" &&
    current !== undefined &&
    current.state !== "error"
  )
    return current;
  const known = current?.hasMore === true;
  const stored: StoredSectionReport = {
    state: next.state,
    count: next.count,
    hasMore:
      next.hasMore === true ||
      (known && (full || next.state === "error" || next.state === "pending")) ||
      undefined,
    hasError: next.state === "error" || next.error !== undefined,
    error: next.error,
  };
  return current !== undefined &&
    current.state === stored.state &&
    current.count === stored.count &&
    current.hasMore === stored.hasMore &&
    current.hasError === stored.hasError &&
    current.error === stored.error
    ? current
    : stored;
}

/**
 * How far every read behind a record page has got, in the terms the planner
 * uses, and how to try a failed one again. Each output names one query shared
 * by planning and drawing, so counts, figures and sections never disagree.
 * A `loadOnOpen` section's reports are pending until it is open, which keeps
 * the closed section in place.
 */
export function usePageLoads<E extends GenericDetailEntity>({
  entity,
  record,
  page,
  surface,
  quality,
  operations,
  isOpen,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  page: ResolvedRecordPage;
  surface: PageSurface;
  quality: DataQuality | null | undefined;
  operations: PageOperations;
  /** Whether the member has a section's fold or tab open. */
  isOpen: (sectionId: string) => boolean;
}) {
  const queryClient = useQueryClient();
  const hydrated = useHydrated();
  const { id } = record;
  const metadata = entityMetadata(queryClient, entity);
  const graph = operations.graph ?? entityGraph;
  const sections = sectionsOn(page, surface);
  const connected = sections.find(({ body }) => body.kind === "connected");
  // Everything a section shows or declares in `reads` is loaded, drawn or not.
  const outputsOf = (section: ResolvedSection): OutputKey[] => [
    ...sectionShows(page, section, surface),
    ...section.reads,
  ];
  const wanted = new Set(sections.flatMap(outputsOf));
  // One filtered preview answers for all of Connected, direct links included,
  // because it is the read the section draws.
  const viaPreview = new Set<OutputKey>(
    connected ? sectionShows(page, connected, surface) : [],
  );
  const owned = [...wanted].filter((output) => !viaPreview.has(output));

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
    (sectionId: string, next: SectionLoadReport, full = false) => {
      if (next.retry) retryBySection.current.set(sectionId, next.retry);
      else if (next.state !== "pending")
        retryBySection.current.delete(sectionId);
      setReported((previous) => {
        const stored = mergeSectionReport(previous[sectionId], next, full);
        return stored === previous[sectionId]
          ? previous
          : { ...previous, [sectionId]: stored };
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
    ...connectionsPreviewOptions(
      entity,
      id,
      page.remainder[surface].relations,
      connectedViews(page, surface),
    ),
    enabled: hydrated && viaPreview.size > 0 && supportsEntityGraph(entity),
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

  // Closed evidence loads beside the rest, so a slow report there holds
  // nothing up. What grows with the record's history waits to be opened.
  const [onOpening, withPage] = partition(
    sections,
    ({ loadOnOpen }) => loadOnOpen !== null,
  );
  const [aside, first] = partition(
    withPage,
    ({ weight, folded, tab }) => weight === "evidence" && (folded || tab),
  );
  const groups = [first, aside, ...onOpening.map((section) => [section])];
  const consumers = new Map<ReportSlot, Set<number>>();
  groups.forEach((group, index) => {
    for (const key of suffixes(group.flatMap(outputsOf), "report:")) {
      const slot = reportSlot.parse(key);
      const indexes = consumers.get(slot) ?? new Set<number>();
      indexes.add(index);
      consumers.set(slot, indexes);
    }
  });

  // Batch slots with identical consumers to keep keys stable as folds open.
  // An eager consumer keeps the slot eager even if it is also drawn lazily.
  const slotsByConsumers = new Map<string, ReportSlot[]>();
  for (const [slot, indexes] of consumers) {
    const key = [...indexes].join(",");
    const slots = slotsByConsumers.get(key) ?? [];
    slots.push(slot);
    slotsByConsumers.set(key, slots);
  }
  const reportBatches = [...slotsByConsumers.values()].flatMap((slots) => {
    const indexes = consumers.get(slots[0]!)!;
    const first = indexes.has(0);
    const onOpening = !first && !indexes.has(1);
    const polls =
      first ||
      [...indexes].some((index) =>
        groups[index]?.some((section) => isOpen(section.id)),
      );
    return chunkReportSlots(slots).map((slots) => ({
      slots,
      reads: !onOpening || polls,
      polls,
      first,
      onOpening,
    }));
  });
  const useReportSetting =
    useEntityWebPlugin(entity)?.useReportSetting ?? useNoReportSetting;
  // SAFETY: the plugin registered for `entity` reads that entity's record.
  const setting = useReportSetting(record as never);
  const pollReports = entity === "run";
  const reportBatchQueries = useQueries({
    queries: reportBatches.map(({ slots, reads, polls }) => ({
      ...entityReport.getMany.queryOptions({ id, slots, setting }),
      enabled: hydrated && reads,
      refetchInterval:
        pollReports && polls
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
        // A closed section's last read can hold a status the run has left.
        .flatMap((query, index) =>
          reportBatches[index]?.first ? (query.data?.reports ?? []) : [],
        )
        .find((entry) => entry.report.status !== undefined)?.report.status
    : undefined;
  useEffect(() => {
    if (pollReports) {
      syncRecordStatus(queryClient, id, batchServerStatus, shownStatus);
    }
  }, [pollReports, queryClient, id, batchServerStatus, shownStatus]);

  const batchIndexBySlot = new Map<ReportSlot, number>();
  reportBatches.forEach(({ slots }, index) => {
    for (const slot of slots) batchIndexBySlot.set(slot, index);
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

  /** Rows a report section lists on the overview. */
  const reportLimit = (output: OutputKey): number | null => {
    const owner = ownerSectionByOutput.get(output);
    const section = sections.find(({ id: key }) => key === owner);
    return section?.body.kind === "report" ? section.limit : null;
  };

  const relationLoad = (relation: string): ReadLoad | undefined => {
    const output = `relation:${relation}` as const;
    const selfReported = reportedFor(output);
    if (counted.includes(relation)) {
      const base = resolveQueryLoad(counts, ({ branches }) => ({
        state: "ready",
        // The server answers for every relation asked, zero included.
        count: branches.find((branch) => branch.relationshipKey === relation)
          ?.totalCount,
      }));
      if (selfReported && base.state === "ready") {
        // The graph owns the count; the table adds its overflow and failure.
        return {
          ...base,
          ...listedCount(base.count, selfReported.hasMore),
          error: base.error || selfReported.hasError || undefined,
        };
      }
      return base;
    }
    // Only its own table knows; until that reports, nobody does.
    return selfReported ? reportedToReadLoad(selfReported) : undefined;
  };

  const read = (output: OutputKey): ReadLoad | undefined => {
    if (viaPreview.has(output)) {
      if (!supportsEntityGraph(entity)) return { state: "empty" };
      return resolveQueryLoad(preview, ({ views }) => ({
        state: "ready",
        count: views.reduce((sum, view) => sum + view.totalCount, 0),
      }));
    }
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
            state: months.some((month) => month.cents !== 0)
              ? "ready"
              : "empty",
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
              if (reportFailureOf(data, parsed.data)) return { state: "error" };
              const report = data.reports.find(
                ({ slot }) => slot === key,
              )?.report;
              if (report && !reportIsEmpty(report.blocks))
                return {
                  state: "ready",
                  hasMore: report.blocks.some((block) =>
                    isCutTo(block, reportLimit(output)),
                  ),
                };
              // It was opened to be read, so it stays and says it is empty.
              if (reportBatches[batchIndex]?.onOpening)
                return { state: "ready" };
              return {
                state: "empty",
                figure: (report?.figure ?? report?.digest ?? null) !== null,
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
    if (!gaps.has(output)) return load;
    if (load?.state === "empty") return { state: "ready" };
    return load?.state === "ready" && !load.error
      ? { ...load, kept: true }
      : load;
  };

  const pageReads = (output: OutputKey) =>
    viaPreview.has(output) ||
    isPageRead(output, (relation) => counted.includes(relation));

  /**
   * Whether a section must stay mounted although the page would not draw it:
   * its own read failed, or found nothing, and only its component can tell
   * when that changes. Without it a Retry would succeed unseen.
   */
  const watches = (section: Pick<ResolvedSection, "id" | "draws">): boolean => {
    const report = reported[section.id];
    if (report === undefined) return false;
    return (
      report.hasError ||
      ((report.state === "empty" || report.count === 0) &&
        !section.draws.every(pageReads))
    );
  };

  /** The query behind an output that can fail as a whole. */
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

  /** What failed behind an output: its whole read, or this one report of it. */
  const errorOf = (output: OutputKey): Error | null => {
    const query = queryOf(output);
    if (query?.isError) return query.error;
    const slot = reportSlot.safeParse(output.replace("report:", ""));
    const index = slot.success ? batchIndexBySlot.get(slot.data) : undefined;
    return index === undefined || !slot.success
      ? null
      : reportFailureOf(reportBatchQueries[index]?.data, slot.data);
  };

  const reportOf = (slot: ReportSlot): SharedReportEntry | undefined => {
    const batchIndex = batchIndexBySlot.get(slot);
    if (batchIndex === undefined) return undefined;
    const query = reportBatchQueries[batchIndex];
    if (!query) return undefined;
    const entry = query.data?.reports.find((item) => item.slot === slot);
    const failure = reportFailureOf(query.data, slot);
    return {
      isPending: query.isPending,
      isError: query.isError || failure !== null,
      isSuccess: query.isSuccess && failure === null,
      error: query.error ?? failure,
      report: entry?.report,
      refetch: () => void query.refetch(),
    };
  };

  const queryEntry = <T>(
    viewKey: string,
    views: readonly string[],
    queries: readonly Pick<
      UseQueryResult<T>,
      "isPending" | "isError" | "error" | "data" | "refetch"
    >[],
  ) => {
    const query = queries[views.indexOf(viewKey)];
    if (!query) return undefined;
    return {
      isPending: query.isPending,
      isError: query.isError,
      error: query.error,
      data: query.data,
      refetch: () => void query.refetch(),
    };
  };
  const recordsOf = (viewKey: string): SharedRecordsEntry | undefined =>
    queryEntry(viewKey, recordViews, records);
  const chartOf = (viewKey: string): SharedChartEntry | undefined =>
    queryEntry(viewKey, chartViews, charts);

  const context: PageLoadsContextValue = {
    reportOf,
    recordsOf,
    chartOf,
    reportSectionLoad,
  };

  return {
    loadOf,
    watches,
    reportSectionLoad,
    context,
    /** What failed among `outputs`, ready for a section's or figure's retry. */
    failureOf: (outputs: readonly OutputKey[]) => {
      const failed = outputs.flatMap((output) => {
        const error = errorOf(output);
        return error === null ? [] : [{ error, query: queryOf(output) }];
      });
      const failedQueries = [...new Set(failed.map(({ query }) => query))];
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
        failed[0]?.error ??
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
