import { searchableEntities } from "@cubby/schemas/entity-roster";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { parseShortcode } from "@cubby/schemas/values/shortcode";

import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import {
  countAllListEntities,
  findFallbackShortcodesSlice,
  findMemberVisibleSlice,
} from "~/domains/work/server/repo/work-records";
import {
  browseItemFromEntityRow,
  browseItemFromUsdaRow,
  listProjectionFields,
} from "~/domains/work/work-records-projection";
import {
  WORK_RECORD_ORDER,
  workRecordBrowseInput,
  type WorkRecordBrowseInput,
  type WorkRecordBrowseItem,
  type WorkRecordBrowseOut,
  type WorkRecordCountsOut,
  type WorkRecordEntity,
} from "~/domains/work/work-records.contract";
import { listEntities, type ListEntity } from "~/entity/model/list-contracts";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { isMemberPrivateEntity } from "~/server/entity-kernel/repo/member-visible-entity";
import {
  countLexicalSearchCandidates,
  findLexicalSearchCandidates,
} from "~/server/generic/search/service/search.service";
import { createLogger } from "~/server/observability/log";

const log = createLogger("workRecords");

const SEARCHABLE_SET: ReadonlySet<string> = new Set(searchableEntities);

/** Non-searchable entities whose owning generic list accepts a native text filter. */
const NATIVE_TEXT_FILTER_KEY: Partial<Record<ListEntity, string>> = {
  ledgerParty: "search",
  ledgerTransfer: "search",
  vendorAccount: "search",
  productCategory: "search",
  device: "search",
  deviceInstall: "installationId",
  spendingCategory: "search",
  email: "search",
  shopOrder: "search",
  artist: "search",
};

export type WorkRecordsContext = EntityKernelContext & {
  usdaService: NonNullable<EntityKernelContext["usdaService"]>;
};

async function countLinkedUsdaFoods(
  usdaService: WorkRecordsContext["usdaService"],
  nameFilter?: string,
): Promise<WorkRecordCountsOut["usdaLinked"]> {
  try {
    const count = usdaService.countLinkedFoods
      ? await usdaService.countLinkedFoods(nameFilter, true)
      : (
          await usdaService.listFoods(
            nameFilter,
            undefined,
            nameFilter
              ? { orderBy: "relevance", direction: "asc" }
              : { orderBy: "fdc_id", direction: "asc" },
            { pageIndex: 0, pageSize: 0 },
            true,
            undefined,
            true,
          )
        ).count;
    return {
      available: true,
      count,
      error: null,
    };
  } catch (error) {
    const message =
      error instanceof Error && error.message
        ? error.message
        : "Linked USDA foods are unavailable right now.";
    log.warn("Linked USDA food count unavailable", { error });
    return {
      available: false,
      count: null,
      error: message,
    };
  }
}

async function resolveMemberPartyId(
  context: Pick<EntityKernelContext, "db" | "actorContext">,
  explicitMemberPartyId?: LedgerPartyId | null,
): Promise<LedgerPartyId | null> {
  if (explicitMemberPartyId !== undefined) return explicitMemberPartyId;
  return (
    (await currentMemberLedgerParty(context.db, context.actorContext))?.id ??
    null
  );
}

export async function readWorkRecordCounts(
  context: Pick<WorkRecordsContext, "db" | "actorContext" | "usdaService">,
  now: Date = new Date(),
  memberPartyId?: LedgerPartyId | null,
): Promise<WorkRecordCountsOut> {
  const resolvedMember = await resolveMemberPartyId(context, memberPartyId);
  const [counts, usdaLinked] = await Promise.all([
    countAllListEntities(context.db, resolvedMember),
    countLinkedUsdaFoods(context.usdaService),
  ]);
  const localTotal = listEntities.reduce(
    (sum, entity) => sum + (counts[entity] ?? 0),
    0,
  );
  return {
    observedAt: now.toISOString(),
    counts,
    usdaLinked,
    totalKnown: localTotal + (usdaLinked.count ?? 0),
  };
}

async function slicePages(
  offset: number,
  take: number,
  readPage: (
    pageIndex: number,
    pageSize: number,
    includeCount: boolean,
  ) => Promise<{
    items: WorkRecordBrowseItem[];
    totalCount: number;
    hasNextPage: boolean;
  }>,
): Promise<{ items: WorkRecordBrowseItem[]; totalCount: number }> {
  if (take <= 0) return { items: [], totalCount: 0 };
  const chunkSize = Math.min(100, Math.max(take, 50));
  const firstPage = Math.floor(offset / chunkSize);
  const lastPage = Math.floor((offset + take - 1) / chunkSize);
  const collected: WorkRecordBrowseItem[] = [];
  let totalCount = 0;

  for (let pageIndex = firstPage; pageIndex <= lastPage; pageIndex++) {
    const page = await readPage(pageIndex, chunkSize, pageIndex === firstPage);
    if (pageIndex === firstPage) totalCount = page.totalCount;
    collected.push(...page.items);
    if (!page.hasNextPage) break;
  }

  const start = offset - firstPage * chunkSize;
  return {
    items: collected.slice(start, start + take),
    totalCount,
  };
}

/**
 * Fetch an arbitrary `[offset, offset + take)` slice from one entity's owning
 * generic list projection without hydrating rows outside the slice.
 */
async function readEntitySlice(
  context: WorkRecordsContext,
  entity: ListEntity,
  offset: number,
  take: number,
  filters: Record<string, unknown> = {},
  memberPartyId: LedgerPartyId | null = null,
): Promise<{ items: WorkRecordBrowseItem[]; totalCount: number }> {
  if (take <= 0) return { items: [], totalCount: 0 };
  if (isMemberPrivateEntity(entity)) {
    const exactId =
      Array.isArray(filters.ids) && typeof filters.ids[0] === "string"
        ? filters.ids[0]
        : undefined;
    const { shortcodes, totalCount } = await findMemberVisibleSlice(
      context.db,
      entity,
      memberPartyId,
      { exactShortcode: exactId, offset, take },
    );
    const items = await hydrateByShortcodes(
      context,
      shortcodes.map((id) => ({ entity, id })),
    );
    return { items, totalCount };
  }
  const operations = await listOperations(entity);
  const fields = listProjectionFields(entity);
  return slicePages(offset, take, async (pageIndex, pageSize, includeCount) => {
    const page = await operations.listFields(
      context,
      {
        filters,
        pagination: { pageIndex, pageSize },
        includeCount,
        includeTotals: false,
        includeSummaries: false,
        includeActions: false,
      },
      fields,
    );
    return {
      items: page.items.map((row) => browseItemFromEntityRow(entity, row)),
      totalCount: page.meta.totalCount ?? 0,
      hasNextPage: page.meta.hasNextPage,
    };
  });
}

async function readLinkedUsdaSlice(
  context: WorkRecordsContext,
  offset: number,
  take: number,
  nameFilter?: string,
): Promise<{ items: WorkRecordBrowseItem[]; totalCount: number }> {
  if (take <= 0) return { items: [], totalCount: 0 };
  const sort = nameFilter
    ? ({ orderBy: "relevance", direction: "asc" } as const)
    : ({ orderBy: "fdc_id", direction: "asc" } as const);
  if (context.usdaService.sliceLinkedFoods) {
    const page = await context.usdaService.sliceLinkedFoods(
      nameFilter,
      sort,
      offset,
      take,
      true,
    );
    return {
      items: page.data.map(browseItemFromUsdaRow),
      totalCount: page.count,
    };
  }
  return slicePages(offset, take, async (pageIndex, pageSize) => {
    const page = await context.usdaService.listFoods(
      nameFilter,
      undefined,
      sort,
      { pageIndex, pageSize },
      true,
      undefined,
      true,
    );
    return {
      items: page.data.map(browseItemFromUsdaRow),
      totalCount: page.count,
      hasNextPage: (pageIndex + 1) * pageSize < page.count,
    };
  });
}

async function hydrateByShortcodes(
  context: WorkRecordsContext,
  refs: readonly { entity: ListEntity; id: string }[],
): Promise<WorkRecordBrowseItem[]> {
  if (refs.length === 0) return [];
  const byEntity = new Map<ListEntity, string[]>();
  for (const ref of refs) {
    const ids = byEntity.get(ref.entity) ?? [];
    if (!ids.includes(ref.id)) ids.push(ref.id);
    byEntity.set(ref.entity, ids);
  }
  const resolved = new Map<string, WorkRecordBrowseItem>();
  await mapConcurrently([...byEntity.entries()], 3, async ([entity, ids]) => {
    const operations = await listOperations(entity);
    const fields = listProjectionFields(entity);
    const page = await operations.listFields(
      context,
      {
        filters: { ids },
        pagination: { pageIndex: 0, pageSize: Math.min(100, ids.length) },
        includeCount: false,
        includeTotals: false,
        includeSummaries: false,
        includeActions: false,
      },
      fields,
    );
    for (const row of page.items) {
      const item = browseItemFromEntityRow(entity, row);
      resolved.set(`${entity}:${item.id}`, item);
    }
  });
  return refs
    .map((ref) => resolved.get(`${ref.entity}:${ref.id}`))
    .filter((item): item is WorkRecordBrowseItem => item !== undefined);
}

type NonSearchableEntityStrategy =
  | { kind: "memberPrivate" }
  | { kind: "nativeText"; filterKey: string }
  | { kind: "fallback" };

function nonSearchableEntityStrategy(
  entity: ListEntity,
): NonSearchableEntityStrategy {
  if (isMemberPrivateEntity(entity)) return { kind: "memberPrivate" };
  const filterKey = NATIVE_TEXT_FILTER_KEY[entity];
  if (filterKey) return { kind: "nativeText", filterKey };
  return { kind: "fallback" };
}

async function readNonSearchableEntitySlice(
  context: WorkRecordsContext,
  entity: ListEntity,
  query: string,
  offset: number,
  take: number,
  memberPartyId: LedgerPartyId | null,
  exactShortcode?: string,
): Promise<{ items: WorkRecordBrowseItem[]; totalCount: number }> {
  const strategy = nonSearchableEntityStrategy(entity);
  switch (strategy.kind) {
    case "memberPrivate": {
      const { shortcodes, totalCount } = await findMemberVisibleSlice(
        context.db,
        entity,
        memberPartyId,
        exactShortcode
          ? { exactShortcode, offset, take }
          : { query, offset, take },
      );
      const items = await hydrateByShortcodes(
        context,
        shortcodes.map((id) => ({ entity, id })),
      );
      return { items, totalCount };
    }
    case "nativeText":
      return readEntitySlice(
        context,
        entity,
        offset,
        take,
        { [strategy.filterKey]: query },
        memberPartyId,
      );
    case "fallback": {
      const { shortcodes, totalCount } = await findFallbackShortcodesSlice(
        context.db,
        entity,
        query,
        offset,
        take,
        memberPartyId,
      );
      const items = await hydrateByShortcodes(
        context,
        shortcodes.map((id) => ({ entity, id })),
      );
      return { items, totalCount };
    }
  }
}

async function countNonSearchableEntityMatches(
  context: WorkRecordsContext,
  entity: ListEntity,
  query: string,
  memberPartyId: LedgerPartyId | null,
): Promise<number> {
  const strategy = nonSearchableEntityStrategy(entity);
  switch (strategy.kind) {
    case "memberPrivate": {
      const { totalCount } = await findMemberVisibleSlice(
        context.db,
        entity,
        memberPartyId,
        { query, offset: 0, take: 0 },
      );
      return totalCount;
    }
    case "nativeText": {
      const operations = await listOperations(entity);
      const page = await operations.listFields(
        context,
        {
          filters: { [strategy.filterKey]: query },
          pagination: { pageIndex: 0, pageSize: 1 },
          includeCount: true,
          includeTotals: false,
          includeSummaries: false,
          includeActions: false,
        },
        ["id"],
      );
      return page.meta.totalCount ?? 0;
    }
    case "fallback": {
      const { totalCount } = await findFallbackShortcodesSlice(
        context.db,
        entity,
        query,
        0,
        0,
        memberPartyId,
      );
      return totalCount;
    }
  }
}

async function searchSingleListEntity(
  context: WorkRecordsContext,
  entity: ListEntity,
  query: string,
  pageIndex: number,
  pageSize: number,
  memberPartyId: LedgerPartyId | null,
): Promise<{ items: WorkRecordBrowseItem[]; totalCount: number }> {
  const parsedCode = parseShortcode(query);
  const exactShortcode =
    parsedCode && parsedCode.type === entity ? parsedCode.shortcode : undefined;
  const offset = pageIndex * pageSize;
  if (isMemberPrivateEntity(entity)) {
    return readNonSearchableEntitySlice(
      context,
      entity,
      query,
      offset,
      pageSize,
      memberPartyId,
      exactShortcode,
    );
  }
  if (exactShortcode) {
    return readEntitySlice(
      context,
      entity,
      offset,
      pageSize,
      { ids: [exactShortcode] },
      memberPartyId,
    );
  }
  if (SEARCHABLE_SET.has(entity)) {
    return readEntitySlice(
      context,
      entity,
      offset,
      pageSize,
      { searchQuery: query },
      memberPartyId,
    );
  }
  return readNonSearchableEntitySlice(
    context,
    entity,
    query,
    offset,
    pageSize,
    memberPartyId,
  );
}

export async function browseWorkRecords(
  context: WorkRecordsContext,
  rawInput: WorkRecordBrowseInput,
  now: Date = new Date(),
  explicitMemberPartyId?: LedgerPartyId | null,
): Promise<WorkRecordBrowseOut> {
  const input = workRecordBrowseInput.parse(rawInput);
  const { type, pageIndex, pageSize } = input;
  const query = input.query && input.query.length > 0 ? input.query : undefined;
  const partialWarnings: string[] = [];
  const memberPartyId = await resolveMemberPartyId(
    context,
    explicitMemberPartyId,
  );

  // Single-type path: delegate straight to the owning list API.
  if (type) {
    if (type === "usda-food") {
      try {
        const result = await readLinkedUsdaSlice(
          context,
          pageIndex * pageSize,
          pageSize,
          query,
        );
        return {
          observedAt: now.toISOString(),
          items: result.items,
          totalCount: result.totalCount,
          pageIndex,
          pageSize,
          hasNextPage: (pageIndex + 1) * pageSize < result.totalCount,
          partialWarnings,
        };
      } catch (error) {
        log.warn("Linked USDA food browse unavailable", { error });
        throw error;
      }
    }
    const result = query
      ? await searchSingleListEntity(
          context,
          type,
          query,
          pageIndex,
          pageSize,
          memberPartyId,
        )
      : await readEntitySlice(
          context,
          type,
          pageIndex * pageSize,
          pageSize,
          {},
          memberPartyId,
        );
    return {
      observedAt: now.toISOString(),
      items: result.items,
      totalCount: result.totalCount,
      pageIndex,
      pageSize,
      hasNextPage: (pageIndex + 1) * pageSize < result.totalCount,
      partialWarnings,
    };
  }

  // Cross-type unfiltered browse: slice canonically across per-type counts so
  // only the 1–3 entity types intersecting the requested page are read.
  if (!query) {
    const summary = await readWorkRecordCounts(context, now, memberPartyId);
    if (!summary.usdaLinked.available) {
      partialWarnings.push(
        "Linked USDA foods could not be loaded right now; local records are shown below.",
      );
    }
    const pageStart = pageIndex * pageSize;
    const pageEnd = pageStart + pageSize;
    let cursor = 0;
    const slices: Array<{
      entity: WorkRecordEntity;
      offset: number;
      take: number;
    }> = [];

    for (const entity of WORK_RECORD_ORDER) {
      const count =
        entity === "usda-food"
          ? (summary.usdaLinked.count ?? 0)
          : (summary.counts[entity] ?? 0);
      if (count <= 0) continue;
      const entityStart = cursor;
      const entityEnd = cursor + count;
      cursor = entityEnd;
      if (entityEnd <= pageStart) continue;
      if (entityStart >= pageEnd) break;
      const sliceStart = Math.max(0, pageStart - entityStart);
      const sliceEnd = Math.min(count, pageEnd - entityStart);
      slices.push({
        entity,
        offset: sliceStart,
        take: sliceEnd - sliceStart,
      });
    }

    const pages = await mapConcurrently(slices, 3, async (slice) => {
      if (slice.entity === "usda-food") {
        try {
          return (await readLinkedUsdaSlice(context, slice.offset, slice.take))
            .items;
        } catch (error) {
          log.warn("Linked USDA slice unavailable during All records browse", {
            error,
          });
          partialWarnings.push("Linked USDA foods could not be loaded.");
          return [];
        }
      }
      return (
        await readEntitySlice(
          context,
          slice.entity,
          slice.offset,
          slice.take,
          {},
          memberPartyId,
        )
      ).items;
    });

    const items = pages.flat();
    return {
      observedAt: summary.observedAt,
      items,
      totalCount: summary.totalKnown,
      pageIndex,
      pageSize,
      hasNextPage: pageEnd < summary.totalKnown,
      partialWarnings,
    };
  }

  // Cross-type search:
  // 1) Exact shortcode match hits only the owning entity list.
  const parsedCode = parseShortcode(query);
  if (parsedCode) {
    const exact = await readEntitySlice(
      context,
      parsedCode.type,
      pageIndex * pageSize,
      pageSize,
      { ids: [parsedCode.shortcode] },
      memberPartyId,
    );
    return {
      observedAt: now.toISOString(),
      items: exact.items,
      totalCount: exact.totalCount,
      pageIndex,
      pageSize,
      hasNextPage: (pageIndex + 1) * pageSize < exact.totalCount,
      partialWarnings,
    };
  }

  // 2) General text search across searchable entities (indexed lexical count +
  // offset), non-searchable entities with live rows, and linked USDA foods.
  // Compute exact counts per bucket first so totals stay stable across pages
  // and only buckets overlapping `[pageStart, pageEnd)` are hydrated.
  const summary = await readWorkRecordCounts(context, now, memberPartyId);
  const nonSearchableEntities = listEntities.filter(
    (entity) =>
      !SEARCHABLE_SET.has(entity) && (summary.counts[entity] ?? 0) > 0,
  );
  const listEntitySet = new Set<string>(listEntities);
  const searchableListKinds = searchableEntities.filter((entity) =>
    listEntitySet.has(entity),
  );

  const [lexicalTotal, nonSearchableCounts, usdaTotal] = await Promise.all([
    countLexicalSearchCandidates(context.db, {
      query,
      entityKinds: searchableListKinds,
    }),
    mapConcurrently(nonSearchableEntities, 3, async (entity) => ({
      entity,
      count: await countNonSearchableEntityMatches(
        context,
        entity,
        query,
        memberPartyId,
      ),
    })),
    summary.usdaLinked.available
      ? summary.usdaLinked.count && summary.usdaLinked.count > 0
        ? countLinkedUsdaFoods(context.usdaService, query).then((result) => {
            if (!result.available) {
              partialWarnings.push(
                "Linked USDA foods could not be searched right now.",
              );
              return 0;
            }
            return result.count ?? 0;
          })
        : Promise.resolve(0)
      : Promise.resolve(
          (() => {
            partialWarnings.push(
              "Linked USDA foods are unavailable right now; local records are shown below.",
            );
            return 0;
          })(),
        ),
  ]);

  type SearchBucket =
    | { kind: "lexical"; count: number }
    | { kind: "nonSearchable"; entity: ListEntity; count: number }
    | { kind: "usda"; count: number };

  const buckets: SearchBucket[] = [
    ...(lexicalTotal > 0
      ? [{ kind: "lexical" as const, count: lexicalTotal }]
      : []),
    ...nonSearchableCounts
      .filter(({ count }) => count > 0)
      .map(({ entity, count }) => ({
        kind: "nonSearchable" as const,
        entity,
        count,
      })),
    ...(usdaTotal > 0 ? [{ kind: "usda" as const, count: usdaTotal }] : []),
  ];

  const totalCount = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  const pageStart = pageIndex * pageSize;
  const pageEnd = pageStart + pageSize;
  let cursor = 0;
  const slices: Array<{
    bucket: SearchBucket;
    offset: number;
    take: number;
  }> = [];

  for (const bucket of buckets) {
    const bucketStart = cursor;
    const bucketEnd = cursor + bucket.count;
    cursor = bucketEnd;
    if (bucketEnd <= pageStart) continue;
    if (bucketStart >= pageEnd) break;
    const sliceStart = Math.max(0, pageStart - bucketStart);
    const sliceEnd = Math.min(bucket.count, pageEnd - bucketStart);
    slices.push({
      bucket,
      offset: sliceStart,
      take: sliceEnd - sliceStart,
    });
  }

  const hydratedSlices = await mapConcurrently(slices, 3, async (slice) => {
    if (slice.bucket.kind === "lexical") {
      const hits = await findLexicalSearchCandidates(
        context.db,
        {
          query,
          entityKinds: searchableListKinds,
          offset: slice.offset,
          limit: slice.take,
        },
        slice.take,
      );
      const refs = hits.flatMap((hit) => {
        const entity = listEntities.find(
          (candidate) => candidate === hit.entityKind,
        );
        return entity ? [{ entity, id: hit.id }] : [];
      });
      return hydrateByShortcodes(context, refs);
    }
    if (slice.bucket.kind === "usda") {
      try {
        return (
          await readLinkedUsdaSlice(context, slice.offset, slice.take, query)
        ).items;
      } catch (error) {
        log.warn("Linked USDA search slice failed", { error });
        partialWarnings.push(
          "Linked USDA foods could not be searched right now.",
        );
        return [];
      }
    }
    return (
      await readNonSearchableEntitySlice(
        context,
        slice.bucket.entity,
        query,
        slice.offset,
        slice.take,
        memberPartyId,
      )
    ).items;
  });

  const items = hydratedSlices.flat();
  return {
    observedAt: summary.observedAt,
    items,
    totalCount,
    pageIndex,
    pageSize,
    hasNextPage: pageEnd < totalCount,
    partialWarnings,
  };
}
