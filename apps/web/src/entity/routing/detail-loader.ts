import { type Entity, entitySchema } from "@cubby/schemas/entity";
import { onDetailSurface } from "@cubby/schemas/entity-detail-summary";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { mealShortcode } from "@cubby/schemas/identifiers";
import {
  isCountedRelation,
  type ResolvedRecordPage,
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
import { z } from "zod";

import {
  entityMetadataQueryOptions,
  peekEntityMetadata,
} from "~/entity/metadata";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";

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
  // SECTIONS-SHIM: keep only the resolved page's relations.
  const shown = isMigratedPage(metadata.summary)
    ? pageRelations(page)
    : detail.sections.flatMap((section) =>
        section.kind === "relation" && onDetailSurface(section, "web")
          ? [section.relation]
          : [],
      );
  return shown.filter((relation) => {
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
 * SECTIONS-SHIM: whether an entity declares its page as `sections`. Until the
 * last one does, this picks the renderer, once per entity.
 */
export const isMigratedPage = (summary: {
  detail: { sections: readonly unknown[]; summary: readonly unknown[] };
}) =>
  summary.detail.sections.length === 0 && summary.detail.summary.length === 0;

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

function startDetailSidecars(
  queryClient: QueryClient,
  entity: Entity,
  shortcode: string,
): Promise<unknown>[] {
  const prefetches: Promise<unknown>[] = [];
  if (entity === "meal") {
    const parsedMealId = mealShortcode.safeParse(shortcode);
    if (parsedMealId.success) {
      prefetches.push(
        queryClient.prefetchQuery(
          meal.getPreparations.queryOptions({ mealId: parsedMealId.data }),
        ),
        queryClient.prefetchQuery(
          meal.getNutrition.queryOptions({ mealId: parsedMealId.data }),
        ),
      );
    }
  }
  if (entityRoster[entity].graph) {
    const relations = countedDetailRelations(queryClient, entity);
    if (relations.length > 0) {
      prefetches.push(
        queryClient.prefetchQuery(
          relationCountsQueryOptions(entity, shortcode, relations),
        ),
      );
    } else if (!peekEntityMetadata(queryClient, entity)) {
      // Metadata loads alongside this call in `Promise.all([ensureDetailRecord, ensureEntityMetadata])`.
      // Yield one microtask so the sibling `ensureEntityMetadata` registers its fetch, then start
      // `entityGraph.graph` as soon as metadata lands instead of waiting for post-mount hydration.
      prefetches.push(
        (async () => {
          await Promise.resolve();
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
          const loadedRelations = countedDetailRelations(queryClient, entity);
          if (loadedRelations.length === 0) return;
          await queryClient.prefetchQuery(
            relationCountsQueryOptions(entity, shortcode, loadedRelations),
          );
        })(),
      );
    }
  }
  return prefetches;
}

/**
 * Prefetch a `$shortcode` route's record, and 404 on an unknown code.
 *
 * ⚠️ `loader` is deliberately NOT in the router plugin's split groupings — it
 * has to run before the route's chunk loads, which is the whole point of a
 * prefetching loader. So everything reachable from here is eager, and this
 * module stays React-free on purpose. Page bodies belong in `./list-page` and `./detail-page`,
 * which no unsplittable route property may reference.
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
  requested?: { entity: ShortcodeType; shortcode: string; href: string },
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
  const sidecarPrefetches =
    requestedEntity !== undefined && canonicalShortcode !== undefined
      ? startDetailSidecars(queryClient, requestedEntity, canonicalShortcode)
      : [];
  const invalidated = queryClient.getQueryState(
    options.queryKey,
  )?.isInvalidated;
  // An inspector can release the last mounted observer while this loader
  // awaits the same request. Keep the route's consumer subscribed so that
  // unmount cannot cancel its read. The loader owns when to fetch.
  const observer = new QueryObserver(queryClient, {
    ...options,
    enabled: false,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  const record = await (async () => {
    try {
      return invalidated
        ? await queryClient.fetchQuery({ ...options, staleTime: 0 })
        : await queryClient.ensureQueryData(options);
    } finally {
      unsubscribe();
      // Keep server reads inside the request database scope; client navigation streams them.
      if (import.meta.env.SSR && sidecarPrefetches.length > 0) {
        await Promise.allSettled(sidecarPrefetches);
      }
    }
  })();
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
