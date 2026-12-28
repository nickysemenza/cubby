import {
  dataCheck,
  dataCheckPresentation,
  type DataQuality,
} from "@cubby/schemas/data-quality";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import { reportSlot, type ReportSlot } from "@cubby/schemas/entity-report";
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
import { fieldRecorded } from "../entity-record-fields";
import { detailFiles } from "../generic-entity-summary";
import type { ReadLoad } from "../plan/plan-detail-page";
import { recordPhotos } from "../record-photos";
import {
  connectionsPreviewOptions,
  filterConnectedPreviewViews,
} from "../record-relations";
import type { PageOperations } from "./page-operations";

type Field = EntityFieldModel["fields"][number];

/** Bookkeeping "How Cubby knows this" always shows, so Details leaves it out. */
const BOOKKEEPING: ReadonlySet<string> = new Set(["createdAt", "updatedAt"]);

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

const suffixes = (outputs: Iterable<OutputKey>, prefix: string) =>
  [...outputs].flatMap((output) =>
    output.startsWith(prefix) ? [output.slice(prefix.length)] : [],
  );

/** A read's progress, with what its data says about being empty. */
function loadFrom<T>(
  query: Pick<UseQueryResult<T>, "isPending" | "isError" | "data">,
  settled: (data: T) => ReadLoad,
): ReadLoad {
  if (query.data !== undefined) return settled(query.data);
  return { state: query.isError ? "error" : "pending" };
}

/**
 * How far every read behind a record page has got, in the terms the planner
 * uses, and how to try a failed one again. Each output names one query, so a
 * count, its figure and its table never disagree.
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
  const viaPreview = new Set<OutputKey>(connected?.draws);
  const owned = [...shown].filter((output) => !viaPreview.has(output));

  const counted = countedDetailRelations(queryClient, entity);
  const counts = useQuery({
    ...relationCountsQueryOptions(entity, id, counted, graph),
    enabled: hydrated && counted.length > 0 && supportsEntityGraph(entity),
  });
  const preview = useQuery({
    ...connectionsPreviewOptions(entity, id),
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
  const slots = suffixes(owned, "report:").map((slot): ReportSlot =>
    reportSlot.parse(slot),
  );
  // The read refuses an empty list, so a page without reports asks nothing.
  const [reports] = useQueries({
    queries: (slots.length > 0 ? [slots] : []).map((wanted) => ({
      ...entityReport.getMany.queryOptions({ id, slots: wanted }),
      enabled: hydrated,
    })),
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
  const relationLoad = (relation: string): ReadLoad =>
    counted.includes(relation)
      ? loadFrom(counts, ({ branches }) => ({
          state: "ready",
          count:
            branches.find((branch) => branch.relationshipKey === relation)
              ?.totalCount ?? 0,
        }))
      : { state: "ready" };

  const read = (output: OutputKey): ReadLoad | undefined => {
    if (viaPreview.has(output))
      return loadFrom(preview, ({ views }) => {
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
          loadFrom(query, ({ totalCount }) => ({
            state: "ready",
            count: totalCount,
          }))
        );
      }
      case "chart": {
        const query = charts[chartViews.indexOf(key)];
        return (
          query &&
          loadFrom(query, (months) => ({
            state: months.length > 0 ? "ready" : "empty",
          }))
        );
      }
      case "report":
        return (
          reports &&
          loadFrom(reports, (data) => {
            const report = data.reports.find(
              ({ slot }) => slot === key,
            )?.report;
            return {
              state: report && report.blocks.length > 0 ? "ready" : "empty",
            };
          })
        );
      case "photos":
        return { state: "ready", count: photoCount };
      case "documents":
        return { state: "ready", count: documents.length };
      case "activity":
        return { state: active ? "ready" : "empty" };
      case "timeline":
        return { state: "ready" };
      default:
        // `view:` data belongs to the one component that reads it.
        return undefined;
    }
  };
  const loadOf = (output: OutputKey): ReadLoad | undefined => {
    const load = read(output);
    const empty =
      load?.state === "empty" || (load?.state === "ready" && load.count === 0);
    return empty && gaps.has(output) ? { state: "ready" } : load;
  };

  /** The query behind an output that can fail. */
  const queryOf = (output: OutputKey) => {
    if (viaPreview.has(output)) return preview;
    if (output.startsWith("relation:")) return counts;
    if (output.startsWith("report:")) return reports;
    if (output.startsWith("records:"))
      return records[recordViews.indexOf(output.slice("records:".length))];
    if (output.startsWith("chart:"))
      return charts[chartViews.indexOf(output.slice("chart:".length))];
    return undefined;
  };
  return {
    loadOf,
    /** What failed among `outputs`, ready for a section's retry. */
    failureOf: (outputs: readonly OutputKey[]) => {
      const failed = [
        ...new Set(outputs.map(queryOf).filter((query) => query?.isError)),
      ];
      return failed.length === 0
        ? null
        : {
            error: failed[0]?.error,
            onRetry: () => {
              for (const query of failed) void query?.refetch();
            },
          };
    },
  };
}
