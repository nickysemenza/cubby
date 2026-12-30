import { type Entity, entitySchema } from "@cubby/schemas/entity";
import {
  REPORT_BATCH_LIMIT,
  reportSlot,
  type ReportSetting,
  type ReportSlot,
} from "@cubby/schemas/entity-report";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { mealShortcode } from "@cubby/schemas/identifiers";
import {
  isCountedRelation,
  isPagedReport,
  type OutputKey,
  type PageSurface,
  type ResolvedRecordPage,
  type ResolvedSection,
  sectionShows,
  sectionsOn,
} from "@cubby/schemas/record-page";
import {
  parseShortcode,
  type ShortcodeType,
} from "@cubby/schemas/values/shortcode";
import type {
  EnsureQueryDataOptions,
  QueryClient,
  QueryKey,
} from "@tanstack/react-query";
import { QueryObserver } from "@tanstack/react-query";
import { notFound, redirect } from "@tanstack/react-router";
import { chunk, partition } from "es-toolkit";
import { z } from "zod";

import { connectedViews } from "~/entity/entity-detail/plan/plan-detail-page";
import {
  entityMetadataQueryOptions,
  peekEntityMetadata,
} from "~/entity/metadata";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";

/** Records each linked kind names in the connections preview; its "+N" opens the rest. */
const PREVIEW_ROWS = 3;

const listKeyPayloadSchema = z.object({
  entity: z.string(),
});

const provisionalRowSchema = z.looseObject({
  id: z.string(),
});

/** A cached list row used only for provisional hero rendering before authoritative detail arrives. */
export type ProvisionalDetailRow = z.infer<typeof provisionalRowSchema>;

/**
 * The web detail relation keys whose counts `entityGraph.graph` resolves in
 * one batched query: local-path relations without a filter override.
 */
export function countedDetailRelations(
  queryClient: QueryClient,
  entity: Entity,
): string[] {
  if (!entityRoster[entity].graph) return [];
  const metadata = peekEntityMetadata(queryClient, entity);
  if (!metadata) return [];
  const { detail, page } = metadata.summary;
  return pageRelations(page).filter((relation) => {
    const declared = metadata.descriptor.relationships.find(
      (candidate) => candidate.key === relation,
    );
    return (
      declared !== undefined &&
      isCountedRelation({
        graph: true,
        filtered: detail.relationFilterOverrides?.[relation] !== undefined,
        provenance: [declared, ...declared.sources].map(
          ({ provenance }) => provenance.kind,
        ),
      })
    );
  });
}

/**
 * Every relation the record page or its inspector draws, counts or reads.
 * Connected counts its own through one filtered preview.
 */
const pageRelations = (page: ResolvedRecordPage): string[] => [
  ...new Set(
    (["page", "inspector"] as const).flatMap((surface) =>
      sectionsOn(page, surface).flatMap((section) =>
        section.body.kind === "connected"
          ? []
          : [...sectionShows(page, section, surface), ...section.reads].flatMap(
              (output) =>
                output.startsWith("relation:")
                  ? [output.slice("relation:".length)]
                  : [],
            ),
      ),
    ),
  ),
];

const outputSuffixes = (outputs: Iterable<OutputKey>, prefix: string) => [
  ...new Set(
    [...outputs].flatMap((output) =>
      output.startsWith(prefix) ? [output.slice(prefix.length)] : [],
    ),
  ),
];

/** Deduplicate, sort, drop paged slots (they load through their own section), and chunk to the server's batch limit (16). */
export function chunkReportSlots(slots: readonly ReportSlot[]): ReportSlot[][] {
  const batchable = [
    ...new Set(slots.filter((slot) => !isPagedReport(slot))),
  ].sort();
  return chunk(batchable, REPORT_BATCH_LIMIT);
}

interface PlannedReportBatch {
  slots: ReportSlot[];
  first: boolean;
  onOpening: boolean;
  sectionIds: string[];
}

export interface DetailPageSidecarPlan {
  sections: readonly ResolvedSection[];
  connected: ResolvedSection | undefined;
  wanted: Set<OutputKey>;
  viaPreview: Set<OutputKey>;
  owned: OutputKey[];
  recordViews: string[];
  chartViews: string[];
  reportBatches: PlannedReportBatch[];
}

/**
 * Pure sidecar read plan shared by the route loader (`startDetailSidecars`) and
 * `usePageLoads`, guaranteeing identical batch partitioning and TanStack Query
 * keys across Wave 1 prefetch and post-mount reads.
 */
export function detailPageSidecarPlan(
  page: ResolvedRecordPage,
  surface: PageSurface,
): DetailPageSidecarPlan {
  const sections = sectionsOn(page, surface);
  const connected = sections.find(({ body }) => body.kind === "connected");
  const outputsOf = (section: ResolvedSection): OutputKey[] => [
    ...sectionShows(page, section, surface),
    ...section.reads,
  ];
  const wanted = new Set(sections.flatMap(outputsOf));
  const viaPreview = new Set<OutputKey>(
    connected ? sectionShows(page, connected, surface) : [],
  );
  const owned = [...wanted].filter((output) => !viaPreview.has(output));
  const recordViews = outputSuffixes(owned, "records:");
  const chartViews = outputSuffixes(owned, "chart:");

  // Closed evidence loads beside the rest, so a slow report there holds
  // nothing up. What grows with the record's history (`loadOnOpen`) waits to
  // be opened and is never prefetched eagerly.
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
    for (const key of outputSuffixes(group.flatMap(outputsOf), "report:")) {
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
    const isFirst = indexes.has(0);
    const isOnOpening = !isFirst && !indexes.has(1);
    const sectionIds = [...indexes].flatMap(
      (index) => groups[index]?.map((section) => section.id) ?? [],
    );
    return chunkReportSlots(slots).map((batchSlots) => ({
      slots: batchSlots,
      first: isFirst,
      onOpening: isOnOpening,
      sectionIds,
    }));
  });

  return {
    sections,
    connected,
    wanted,
    viaPreview,
    owned,
    recordViews,
    chartViews,
    reportBatches,
  };
}

export function relationCountsQueryOptions(
  entity: Entity,
  id: string,
  relations: readonly string[],
  operations: Pick<typeof entityGraph, "graph"> = entityGraph,
) {
  return operations.graph.queryOptions({
    roots: [{ entityKind: entity, entityId: id }],
    relationshipKeys: [...relations],
    limit: 0,
  });
}

export function connectionsPreviewQueryOptions(
  entity: Entity,
  recordId: string,
  allowedDirectRelations?: readonly string[],
  allowedIndirectViews?: readonly string[],
) {
  return entityGraph.connectedRecordsPreview.queryOptions({
    source: { entityKind: entity, entityId: recordId },
    limit: PREVIEW_ROWS,
    ...(allowedDirectRelations === undefined
      ? {}
      : { allowedDirectRelations: [...allowedDirectRelations].sort() }),
    ...(allowedIndirectViews === undefined
      ? {}
      : { allowedIndirectViews: [...allowedIndirectViews].sort() }),
  });
}

export function connectedRecordsSidecarQueryOptions(
  entity: Entity,
  id: string,
  viewKey: string,
) {
  return entityGraph.connectedRecords.queryOptions({
    source: { entityKind: entity, entityId: id },
    viewKey,
    limit: 2,
  });
}

export function monthlyExpenseSpendSidecarQueryOptions(
  entity: Entity,
  id: string,
  viewKey: string,
) {
  return entityGraph.monthlyExpenseSpend.queryOptions({
    source: { entityKind: entity, entityId: id },
    viewKey,
  });
}

export function reportBatchSidecarQueryOptions(
  id: string,
  slots: readonly ReportSlot[],
  setting?: ReportSetting,
) {
  return entityReport.getMany.queryOptions({
    id,
    slots: [...slots],
    setting,
  });
}

/**
 * Look up an already-cached list row for `(entity, shortcode)` so client
 * navigation can render a provisional hero immediately without waiting on
 * `entity.detail`. Never writes partial list rows into the detail query cache.
 */
export function findCachedListRow(
  queryClient: QueryClient,
  entity: Entity | ShortcodeType,
  shortcode: string,
): ProvisionalDetailRow | undefined {
  const canonical = parseShortcode(shortcode)?.shortcode ?? shortcode;
  const listQueries = queryClient
    .getQueryCache()
    .findAll({ queryKey: ["operation", "entity.list"] })
    .filter((query) => {
      if (query.state.status !== "success" || query.state.data === undefined) {
        return false;
      }
      const key = query.queryKey;
      const payload = key[2] === "infinite" ? key[3] : key[2];
      const parsed = listKeyPayloadSchema.safeParse(payload);
      return parsed.success && parsed.data.entity === entity;
    })
    .sort(
      (left, right) => right.state.dataUpdatedAt - left.state.dataUpdatedAt,
    );

  for (const query of listQueries) {
    const data = query.state.data;
    if (!data || typeof data !== "object") continue;
    const pages =
      "pages" in data && Array.isArray(data.pages) ? data.pages : [data];
    for (const page of pages) {
      if (
        !page ||
        typeof page !== "object" ||
        !("items" in page) ||
        !Array.isArray(page.items)
      ) {
        continue;
      }
      for (const item of page.items) {
        const parsed = provisionalRowSchema.safeParse(item);
        if (parsed.success && parsed.data.id === canonical) {
          return parsed.data;
        }
      }
    }
  }
  return undefined;
}

function cancelUnobservedQuery(queryClient: QueryClient, queryKey: QueryKey) {
  const cached = queryClient.getQueryCache().find({ queryKey, exact: true });
  if ((cached?.getObserversCount() ?? 0) === 0) {
    void queryClient.cancelQueries({ queryKey, exact: true });
  }
}

function prefetchCancelableSidecar(
  queryClient: QueryClient,
  options: { queryKey: QueryKey },
  prefetch: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) return Promise.resolve();
  const onAbort = () => {
    cancelUnobservedQuery(queryClient, options.queryKey);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  return prefetch().finally(() => {
    signal?.removeEventListener("abort", onAbort);
  });
}

function prefetchMetadataSidecars(
  queryClient: QueryClient,
  entity: Entity,
  shortcode: string,
  signal?: AbortSignal,
): Promise<unknown>[] {
  const metadata = peekEntityMetadata(queryClient, entity);
  if (!metadata) return [];
  const prefetches: Promise<unknown>[] = [];
  const { page } = metadata.summary;
  const plan = detailPageSidecarPlan(page, "page");

  if (entityRoster[entity].graph) {
    const relations = countedDetailRelations(queryClient, entity);
    if (relations.length > 0) {
      const options = relationCountsQueryOptions(entity, shortcode, relations);
      prefetches.push(
        prefetchCancelableSidecar(
          queryClient,
          options,
          () => queryClient.prefetchQuery(options),
          signal,
        ),
      );
    }
    if (plan.viaPreview.size > 0) {
      const options = connectionsPreviewQueryOptions(
        entity,
        shortcode,
        page.remainder.page.relations,
        connectedViews(page, "page"),
      );
      prefetches.push(
        prefetchCancelableSidecar(
          queryClient,
          options,
          () => queryClient.prefetchQuery(options),
          signal,
        ),
      );
    }
  }

  for (const viewKey of plan.recordViews) {
    const options = connectedRecordsSidecarQueryOptions(
      entity,
      shortcode,
      viewKey,
    );
    prefetches.push(
      prefetchCancelableSidecar(
        queryClient,
        options,
        () => queryClient.prefetchQuery(options),
        signal,
      ),
    );
  }

  for (const viewKey of plan.chartViews) {
    const options = monthlyExpenseSpendSidecarQueryOptions(
      entity,
      shortcode,
      viewKey,
    );
    prefetches.push(
      prefetchCancelableSidecar(
        queryClient,
        options,
        () => queryClient.prefetchQuery(options),
        signal,
      ),
    );
  }

  // `recipe` derives `setting` (`scale` + `decisions`) from the loaded recipe
  // row and workflow state (`useRecipeReportSetting`), so its report batch key
  // is row-dependent and stays owned by `usePageLoads`. Every other entity's
  // eager and closed-evidence report batches are row-independent.
  if (entity !== "recipe") {
    for (const batch of plan.reportBatches) {
      if (batch.onOpening) continue;
      const options = reportBatchSidecarQueryOptions(
        shortcode,
        batch.slots,
        undefined,
      );
      prefetches.push(
        prefetchCancelableSidecar(
          queryClient,
          options,
          () => queryClient.prefetchQuery(options),
          signal,
        ),
      );
    }
  }

  return prefetches;
}

function startDetailSidecars(
  queryClient: QueryClient,
  entity: Entity,
  shortcode: string,
  signal?: AbortSignal,
): Promise<unknown>[] {
  if (signal?.aborted) return [];
  const prefetches: Promise<unknown>[] = [];
  if (entity === "meal") {
    const parsedMealId = mealShortcode.safeParse(shortcode);
    if (parsedMealId.success) {
      const preparations = meal.getPreparations.queryOptions({
        mealId: parsedMealId.data,
      });
      const nutrition = meal.getNutrition.queryOptions({
        mealId: parsedMealId.data,
      });
      prefetches.push(
        prefetchCancelableSidecar(
          queryClient,
          preparations,
          () => queryClient.prefetchQuery(preparations),
          signal,
        ),
        prefetchCancelableSidecar(
          queryClient,
          nutrition,
          () => queryClient.prefetchQuery(nutrition),
          signal,
        ),
      );
    }
  }
  if (peekEntityMetadata(queryClient, entity)) {
    prefetches.push(
      ...prefetchMetadataSidecars(queryClient, entity, shortcode, signal),
    );
  } else {
    // Metadata loads alongside this call in `Promise.all([ensureDetailRecord, ensureEntityMetadata])`.
    // Yield one microtask so the sibling `ensureEntityMetadata` registers its fetch, then start
    // row-independent sidecars as soon as metadata lands instead of waiting for post-mount hydration.
    prefetches.push(
      (async () => {
        await Promise.resolve();
        if (signal?.aborted) return;
        const metadataOptions = entityMetadataQueryOptions(entity);
        const state = queryClient.getQueryState(metadataOptions.queryKey);
        if (state?.fetchStatus !== "fetching" && state?.data === undefined) {
          return;
        }
        try {
          await queryClient.ensureQueryData(metadataOptions);
        } catch {
          // SILENT: metadata load failures surface through the route loader's own `ensureEntityMetadata`.
          return;
        }
        if (signal?.aborted) return;
        await Promise.allSettled(
          prefetchMetadataSidecars(queryClient, entity, shortcode, signal),
        );
      })(),
    );
  }
  return prefetches;
}

/**
 * Prefetch a `$shortcode` route's record, and 404 on an unknown code.
 *
 * This module stays React-free on purpose so loader code stays decoupled from
 * page bodies (`./list-page` and `./detail-page`) even though `vite.config.ts`
 * groups a route's loader and UI into one lazy chunk.
 */
export async function ensureDetailRecord<
  TQueryFnData,
  TError,
  TData,
  TQueryKey extends QueryKey,
>(
  queryClient: QueryClient,
  options: EnsureQueryDataOptions<TQueryFnData, TError, TData, TQueryKey>,
  /**
   * The route's entity, the `$shortcode` as requested and the page's href. A
   * legacy alias (`P-`/`L-`) resolves to the same record; the route then
   * redirects to the canonical code so links, titles and the browser history
   * carry one spelling.
   */
  requested?: {
    entity: ShortcodeType;
    shortcode: string;
    href: string;
    signal?: AbortSignal;
  },
): Promise<void> {
  let canonicalShortcode: string | undefined;
  let requestedEntity: Entity | undefined;
  if (requested) {
    const parsed = parseShortcode(requested.shortcode);
    // A segment that is not a shortcode at all (a retired route such as
    // `/inventory/session`) is a 404, not a validation error from the query.
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    if (!parsed) throw notFound();
    // Another entity's code under this route (`/purchases/SHO-…`) would fail
    // the detail query's shortcode contract: the `/$shortcode` landing route
    // sends it to its own entity's page, or 404s.
    if (parsed.type !== requested.entity)
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
      throw redirect({
        href: requested.href.replace(/^[^?#]*/u, `/${parsed.shortcode}`),
        replace: true,
      });
    canonicalShortcode = parsed.shortcode;
    const parsedEntity = entitySchema.safeParse(requested.entity);
    if (parsedEntity.success) requestedEntity = parsedEntity.data;
  }
  const signal = requested?.signal;
  if (signal?.aborted) return;

  const sidecarPrefetches =
    requestedEntity !== undefined && canonicalShortcode !== undefined
      ? startDetailSidecars(
          queryClient,
          requestedEntity,
          canonicalShortcode,
          signal,
        )
      : [];
  const existingState = queryClient.getQueryState(options.queryKey);
  const invalidated = existingState?.isInvalidated;

  // On client-side navigation, if a cached list row can render the provisional
  // hero immediately and the route already uses the canonical shortcode, start
  // `entity.detail` alongside Wave 2 sidecars without blocking the transition.
  const canRenderProvisional =
    !import.meta.env.SSR &&
    !invalidated &&
    existingState?.data === undefined &&
    requested !== undefined &&
    requestedEntity !== undefined &&
    canonicalShortcode !== undefined &&
    canonicalShortcode === requested.shortcode &&
    findCachedListRow(queryClient, requestedEntity, canonicalShortcode) !==
      undefined;

  // An inspector can release the last mounted observer while this loader
  // awaits the same request. Keep the route's consumer subscribed so that
  // unmount cannot cancel its read. The loader owns when to fetch.
  const observer = new QueryObserver(queryClient, {
    ...options,
    enabled: false,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  let observerReleased = false;
  const releaseObserver = () => {
    if (observerReleased) return;
    observerReleased = true;
    unsubscribe();
  };
  const cancelDetailOnAbort = () => {
    releaseObserver();
    cancelUnobservedQuery(queryClient, options.queryKey);
  };

  if (canRenderProvisional) {
    signal?.addEventListener("abort", cancelDetailOnAbort, { once: true });
    // SILENT: TanStack Query retains any rejection under `options.queryKey`;
    // the mounted detail page subscribes to the same key and throws to the
    // route error boundary or notFoundComponent once settled.
    void queryClient
      .ensureQueryData(options)
      .catch(() => {})
      .finally(() => {
        signal?.removeEventListener("abort", cancelDetailOnAbort);
        releaseObserver();
      });
    return;
  }

  signal?.addEventListener("abort", cancelDetailOnAbort, { once: true });
  let record: TData;
  try {
    record = invalidated
      ? await queryClient.fetchQuery({ ...options, staleTime: 0 })
      : await queryClient.ensureQueryData(options);
  } catch (error) {
    if (signal?.aborted) return;
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancelDetailOnAbort);
    releaseObserver();
    // Keep server reads inside the request database scope; client navigation streams them.
    if (import.meta.env.SSR && sidecarPrefetches.length > 0) {
      await Promise.allSettled(sidecarPrefetches);
    }
  }
  if (signal?.aborted) return;
  // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
  if (!record) throw notFound();
  if (!requested) return;
  const identified = identifiedRecord.safeParse(record);
  if (identified.success && identified.data.id !== requested.shortcode) {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({
      href: requested.href.replace(requested.shortcode, identified.data.id),
      replace: true,
    });
  }
}

const identifiedRecord = z.object({ id: z.string() });
