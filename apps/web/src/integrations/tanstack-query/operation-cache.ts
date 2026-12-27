import {
  entityReportInput,
  entityReportManyInput,
} from "@cubby/schemas/entity-report";
import { entityKeys } from "@cubby/schemas/entity-roster";
import { imagePolicyCatalog } from "@cubby/schemas/image-policy";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import type { Query, QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import type { DatabaseChanges } from "~/lib/doorbell";
import {
  isShellBadgeKey,
  isShellBadgeSnapshotKey,
} from "~/lib/read-consistency";

import {
  EMPTY_INVALIDATION_TAG_SET,
  combineRippleTags,
  entityRipple,
  type InvalidationTagSet,
} from "./cache-tags";
import type { OperationCacheTag } from "./operation-meta";

const tagMatches = (
  candidate: OperationCacheTag,
  invalidation: OperationCacheTag,
) =>
  invalidation.length <= candidate.length &&
  invalidation.every((part, index) => candidate[index] === part);

export const resolveInvalidationTags = (
  invalidates: InvalidationTagSet | undefined,
): InvalidationTagSet => invalidates ?? EMPTY_INVALIDATION_TAG_SET;

/**
 * The one predicate every tag-driven cache operation shares: a query matches
 * when any tag it declares is prefix-matched by any of the given tags.
 */
export const matchesTags =
  (invalidations: readonly OperationCacheTag[]) =>
  (query: Query): boolean =>
    (query.meta?.cacheTags ?? []).some((tag) =>
      invalidations.some((invalidation) => tagMatches(tag, invalidation)),
    );

export async function invalidateOperationTags(
  queryClient: QueryClient,
  invalidations: InvalidationTagSet,
  options?: { removeInactive?: boolean },
) {
  if (invalidations.length === 0) return;
  const predicate = matchesTags(invalidations);
  // Evict inactive baselines immediately; unrelated active refreshes cannot
  // hold navigation or a newly opened editor hostage.
  if (options?.removeInactive)
    queryClient.removeQueries({
      predicate: (query) =>
        predicate(query) &&
        !isShellBadgeKey(query.queryKey) &&
        !isShellBadgeSnapshotKey(query.queryKey),
      type: "inactive",
    });
  // oxlint-disable-next-line eslint/no-restricted-properties -- the operation cache implements invalidateOperationTags.
  await queryClient.invalidateQueries({ predicate });
}

/**
 * Cancel and evict all cached shell badge queries from a retained QueryClient
 * on auth sign-out or account switch so the next account never reads cached
 * counts or background work from the prior session.
 */
export function evictShellBadgeQueries(queryClient: QueryClient) {
  const predicate = (query: Query) =>
    isShellBadgeKey(query.queryKey) || isShellBadgeSnapshotKey(query.queryKey);
  void queryClient.cancelQueries({ predicate });
  queryClient.removeQueries({ predicate });
}

export const cancelQueriesByTags = (
  queryClient: QueryClient,
  tags: readonly OperationCacheTag[],
): Promise<void> =>
  tags.length === 0
    ? Promise.resolve()
    : queryClient.cancelQueries({ predicate: matchesTags(tags) });

/**
 * Retire loaded reads and refetch. A first load has nothing to fall back on, and
 * cancelling it restarts the read and re-suspends its section, so a slow read
 * under repeated rings might never land. It finishes, then rereads once.
 * Inactive queries can still own streamed markup awaiting hydration: invalidation
 * preserves that baseline, and mount and detail loaders refetch it before reuse.
 */
export async function rereadQueries(
  queryClient: QueryClient,
  predicate: (query: Query) => boolean,
) {
  const firstLoads = new Set(
    queryClient.getQueryCache().findAll({
      predicate: (query) =>
        predicate(query) &&
        query.state.data === undefined &&
        query.state.fetchStatus === "fetching",
    }),
  );
  const loaded = (query: Query) => predicate(query) && !firstLoads.has(query);
  await queryClient.cancelQueries({ predicate: loaded });
  // oxlint-disable-next-line eslint/no-restricted-properties -- the operation cache implements invalidateOperationTags.
  await queryClient.invalidateQueries({ predicate: loaded });
  if (!firstLoads.size) return;
  await Promise.allSettled(
    [...firstLoads].flatMap((query) => (query.promise ? [query.promise] : [])),
  );
  // oxlint-disable-next-line eslint/no-restricted-properties -- the operation cache implements invalidateOperationTags.
  await queryClient.invalidateQueries({
    predicate: (query) => firstLoads.has(query),
  });
}

/** Subscription establishment/resume cannot know which hints were missed. */
export const resyncOperationQueries = (queryClient: QueryClient) =>
  rereadQueries(queryClient, (query) => Boolean(query.meta?.cacheTags?.length));

/** Mark queries stale without triggering a refetch; explicit refreshes or quiet catch-up will reread them. */
export async function markQueriesStale(
  queryClient: QueryClient,
  predicate: (query: Query) => boolean,
) {
  // oxlint-disable-next-line eslint/no-restricted-properties -- the operation cache implements invalidateOperationTags.
  await queryClient.invalidateQueries({ predicate, refetchType: "none" });
}

const operationKeyPayload = z.object({ input: z.unknown() });
const detailRecordInput = z.object({ shortcode: z.string() });
const idRecordInput = z.object({ id: z.string() });
const entityInputSchema = z.object({ entity: z.string() });
const graphRelationInputSchema = z.object({
  entity: z.string().optional(),
  relation: z.string().optional(),
  viewKey: z.string().optional(),
  source: z
    .object({
      entityKind: z.string(),
      entityId: z.string(),
    })
    .optional(),
});

function operationQueryInput(query: Query): unknown {
  const payload =
    query.queryKey[2] === "infinite" ? query.queryKey[3] : query.queryKey[2];
  const parsed = operationKeyPayload.safeParse(payload);
  return parsed.success ? parsed.data.input : undefined;
}

/** Only these reads belong to a single record; list/selection reports stay broad. */
function queryRecord(query: Query) {
  const input = operationQueryInput(query);
  if (input === undefined) return null;
  let id: string | undefined;
  switch (query.meta?.operation) {
    case "entity.detail": {
      const parsed = detailRecordInput.safeParse(input);
      if (parsed.success) id = parsed.data.shortcode;
      break;
    }
    case "entityReport.get": {
      const parsed = entityReportInput.safeParse(input);
      if (parsed.success && parsed.data.scope.kind === "record")
        id = parsed.data.scope.id;
      break;
    }
    case "entityReport.getMany": {
      const parsed = entityReportManyInput.safeParse(input);
      if (parsed.success) id = parsed.data.id;
      break;
    }
    default:
      break;
  }
  return id ? parseShortcode(id) : null;
}

function canonicalImageShortcode(value: unknown): string | null {
  if (typeof value !== "string" || value.length < 5 || value.length > 24)
    return null;
  const first = value.charCodeAt(0);
  if (first !== 73 && first !== 105) return null;
  const parsed = parseShortcode(value);
  return parsed?.type === "image" ? parsed.shortcode : null;
}

function queryImageProcessingInputId(query: Query): string | null {
  const op = query.meta?.operation;
  if (op !== "imageProcessing.status" && op !== "imageProcessing.analyses")
    return null;
  const parsed = idRecordInput.safeParse(operationQueryInput(query));
  if (!parsed.success) return null;
  return canonicalImageShortcode(parsed.data.id);
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function normalizeShortcodeSet(
  ids: readonly string[] | null | undefined,
): ReadonlySet<string> | null {
  if (ids === null || ids === undefined) return null;
  if (ids.length === 0) return EMPTY_STRING_SET;
  const set = new Set<string>();
  for (const id of ids) {
    const parsed = parseShortcode(id);
    set.add(parsed ? parsed.shortcode : id.trim().toUpperCase());
  }
  return set;
}

function hasIntersection(
  haystack: ReadonlySet<string>,
  needles: ReadonlySet<string>,
): boolean {
  if (haystack.size === 0 || needles.size === 0) return false;
  const [smaller, larger] =
    haystack.size <= needles.size ? [haystack, needles] : [needles, haystack];
  for (const value of smaller) if (larger.has(value)) return true;
  return false;
}

/**
 * Memoized per-snapshot index of displayed `IMG-` shortcodes in loaded query
 * data. TanStack Query replaces `query.state.data` by reference on every fetch,
 * so each loaded snapshot is scanned at most once across any burst of
 * `imagePicture` rings and collected automatically when evicted.
 */
const displayedImageCache = new WeakMap<object, ReadonlySet<string>>();

const DIRECT_IMAGE_ARRAY_KEYS = [
  "displayImages",
  "displayFallbacks",
  "images",
  "itemImages",
  "labelImages",
  "ownPhotos",
  "attachments",
] as const;

const DIRECT_IMAGE_ARRAY_KEY_SET = new Set<string>(DIRECT_IMAGE_ARRAY_KEYS);

const SKIPPED_IMAGE_SCAN_KEYS = new Set<string>([
  "fields",
  "representations",
  "provenance",
  "evidence",
  "analysisSummary",
  "suggestionSnapshot",
  "embeddedMetadata",
  "filters",
  "facets",
  "sort",
  "pagination",
  "breadcrumb",
  "machinery",
  "actions",
  "permissions",
  "associations",
  "sightings",
]);

function addImageFromEntry(entry: unknown, out: Set<string>) {
  if (!entry || typeof entry !== "object") return;
  if ("id" in entry) {
    const code = canonicalImageShortcode(entry.id);
    if (code) out.add(code);
  }
}

function addImagesFromList(value: unknown, out: Set<string>) {
  if (!Array.isArray(value)) return;
  for (const entry of value) addImageFromEntry(entry, out);
}

function addImageFromCover(value: unknown, out: Set<string>) {
  if (!value || typeof value !== "object") return;
  if ("image" in value) addImageFromEntry(value.image, out);
}

function addImagesFromFields(fields: unknown, out: Set<string>) {
  if (!fields || typeof fields !== "object") return;
  const record = fields as Record<string, unknown>;
  const displayImages = record.displayImages;
  if (
    displayImages &&
    typeof displayImages === "object" &&
    "value" in displayImages
  )
    addImagesFromList(displayImages.value, out);
  const displayCover = record.displayCover;
  if (
    displayCover &&
    typeof displayCover === "object" &&
    "value" in displayCover
  )
    addImageFromCover(displayCover.value, out);
}

function collectDisplayedImageIds(
  value: unknown,
  out: Set<string>,
  visited: Set<object>,
  depth: number,
) {
  if (depth > 8 || !value || typeof value !== "object") return;
  if (value instanceof Date || visited.has(value)) return;
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value)
      collectDisplayedImageIds(item, out, visited, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  const selfCode = canonicalImageShortcode(record.id);
  if (selfCode) out.add(selfCode);
  if ("displayCover" in record) addImageFromCover(record.displayCover, out);
  for (const key of DIRECT_IMAGE_ARRAY_KEYS)
    if (key in record) addImagesFromList(record[key], out);
  if ("fields" in record) addImagesFromFields(record.fields, out);
  for (const [key, child] of Object.entries(record)) {
    if (
      !child ||
      typeof child !== "object" ||
      child instanceof Date ||
      SKIPPED_IMAGE_SCAN_KEYS.has(key) ||
      key === "displayCover" ||
      DIRECT_IMAGE_ARRAY_KEY_SET.has(key)
    )
      continue;
    collectDisplayedImageIds(child, out, visited, depth + 1);
  }
}

function displayedImageIds(data: unknown): ReadonlySet<string> {
  if (!data || typeof data !== "object") return EMPTY_STRING_SET;
  const cached = displayedImageCache.get(data);
  if (cached) return cached;
  const ids = new Set<string>();
  collectDisplayedImageIds(data, ids, new Set(), 0);
  displayedImageCache.set(data, ids);
  return ids;
}

const IMAGE_BEARING_TAGS = new Set<string>([
  "image",
  ...entityKeys.filter(
    (entity) => imagePolicyCatalog[entity].displaySources.length > 0,
  ),
  "relatedData",
  "calendar",
  "search",
  "problems",
  "workQueue",
]);

const NON_PICTURE_OPERATIONS = new Set<string>([
  "dashboard.counts",
  "entity.viewCounts",
  "entity.facetCounts",
  "entity.selectionIds",
  "entity.filterOptions",
  "imageProcessing.analyses",
  "machinery.backgroundWork",
  "machinery.healthDigest",
  "machinery.scheduledJobs",
  "workQueue.status",
  "workQueue.diagnostics",
]);

const GRAPH_RELATION_OPERATIONS = new Set<string>([
  "entity.connectedRecords",
  "entity.connectedRecordsPreview",
  "entity.relation",
  "entity.connections",
  "entity.graph",
  "entity.explore",
  "entity.records",
  "entityGraph.connectedRecords",
]);

function canShowImages(query: Query): boolean {
  const op = query.meta?.operation;
  if (op && NON_PICTURE_OPERATIONS.has(op)) return false;
  if (op === "photoImport.review" || op === "imageProcessing.status")
    return true;
  return (query.meta?.cacheTags ?? []).some((tag) =>
    IMAGE_BEARING_TAGS.has(tag[0]),
  );
}

/**
 * Match non-record `imageJob` queries (lists, counts, and imageJob-targeted
 * relation reads) without letting blanket `ENTITY_ROOT_TAGS` queries such as
 * `machinery.needsYou` or `entityMedia.displayImages` refetch on job churn.
 */
function matchesImageJobNonRecord(
  query: Query,
  ids: ReadonlySet<string> | null,
): boolean {
  const op = query.meta?.operation;
  const input = operationQueryInput(query);
  if (op && GRAPH_RELATION_OPERATIONS.has(op)) {
    const parsed = graphRelationInputSchema.safeParse(input);
    if (!parsed.success) return false;
    if (parsed.data.source?.entityKind === "imageJob") {
      if (ids === null) return true;
      const code = parseShortcode(parsed.data.source.entityId);
      return code?.type === "imageJob" && ids.has(code.shortcode);
    }
    return (
      parsed.data.entity === "imageJob" ||
      parsed.data.relation === "imageJobs" ||
      parsed.data.viewKey === "relation:imageJobs"
    );
  }
  if (query.meta?.entity === "imageJob") return true;
  const entityInput = entityInputSchema.safeParse(input);
  if (entityInput.success && entityInput.data.entity === "imageJob")
    return true;
  const tags = query.meta?.cacheTags ?? [];
  // Blanket all-entity queries carry every manifest entity tag; exclude them.
  if (tags.length > 4) return false;
  return tags.some((tag) => tag.length === 1 && tag[0] === "imageJob");
}

function matchesImageStatusNonRecord(
  query: Query,
  ids: ReadonlySet<string> | null,
): boolean {
  const op = query.meta?.operation;
  if (op === "imageProcessing.status" || op === "imageProcessing.analyses") {
    if (ids === null) return true;
    const target = queryImageProcessingInputId(query);
    return target !== null && ids.has(target);
  }
  if (op === "photoImport.review") {
    if (ids === null) return true;
    if (query.state.data === undefined)
      return query.state.fetchStatus === "fetching";
    return hasIntersection(displayedImageIds(query.state.data), ids);
  }
  return false;
}

function matchesImagePicture(
  query: Query,
  ids: ReadonlySet<string> | null,
): boolean {
  if (query.meta?.operation === "imageProcessing.status") {
    if (ids === null) return true;
    const target = queryImageProcessingInputId(query);
    return target !== null && ids.has(target);
  }
  if (!canShowImages(query)) return false;
  if (ids === null) return true;
  if (query.state.data === undefined)
    return query.state.fetchStatus === "fetching";
  return hasIntersection(displayedImageIds(query.state.data), ids);
}

/**
 * Busy aggregate views (dashboard counts, job lists, job counts, shell work
 * summaries) are marked stale immediately and reread once rings go quiet rather
 * than rereading continuously while a queue drains.
 */
export function isBusyAggregateQuery(query: Query): boolean {
  const op = query.meta?.operation;
  if (
    op === "dashboard.counts" ||
    op === "workQueue.status" ||
    op === "machinery.backgroundWork"
  )
    return true;
  if ((query.meta?.cacheTags ?? []).some((tag) => tag[0] === "dashboard"))
    return true;
  return queryRecord(query) === null && matchesImageJobNonRecord(query, null);
}

/**
 * Narrow only the changed record's category. On an id miss, a whole-category
 * change (`null`) elsewhere in the same coalesced ring still ripples to the
 * record; id-scoped categories do not, because their ripples reach every
 * record that displays them (an `image` ring would refetch every Image job).
 *
 * `imageStatus`, `imagePicture`, and `imageJob` bypass the broad `image` and
 * `ENTITY_ROOT_TAGS` fan-outs so image processing rereads only affected image
 * status/analyses/detail views, job views, and queries showing changed pixels.
 */
export function matchesDatabaseChanges(changes: DatabaseChanges) {
  const hasImageJob = Object.hasOwn(changes, "imageJob");
  const hasImageStatus = Object.hasOwn(changes, "imageStatus");
  const hasImagePicture = Object.hasOwn(changes, "imagePicture");
  const imageJobIds = hasImageJob
    ? normalizeShortcodeSet(changes.imageJob)
    : null;
  const imageStatusIds = hasImageStatus
    ? normalizeShortcodeSet(changes.imageStatus)
    : null;
  const imagePictureIds = hasImagePicture
    ? normalizeShortcodeSet(changes.imagePicture)
    : null;

  const ordinaryCategories = Object.keys(changes).filter(
    (category) =>
      category !== "imageJob" &&
      category !== "imageStatus" &&
      category !== "imagePicture",
  );
  const matchesOrdinary =
    ordinaryCategories.length > 0
      ? matchesTags(combineRippleTags(...ordinaryCategories.map(entityRipple)))
      : () => false;
  const ordinaryWholeCategories = ordinaryCategories.filter(
    (category) => changes[category] === null,
  );
  const matchesOrdinaryWholeCategory =
    ordinaryWholeCategories.length > 0
      ? matchesTags(
          combineRippleTags(...ordinaryWholeCategories.map(entityRipple)),
        )
      : () => false;

  return (query: Query): boolean => {
    const record = queryRecord(query);
    if (record) {
      if (record.type === "imageJob") {
        if (hasImageJob)
          return (
            imageJobIds === null ||
            imageJobIds.has(record.shortcode) ||
            matchesOrdinaryWholeCategory(query)
          );
        return matchesOrdinary(query);
      }
      if (record.type === "image") {
        if (
          hasImageStatus &&
          (imageStatusIds === null || imageStatusIds.has(record.shortcode))
        )
          return true;
        if (
          hasImagePicture &&
          (imagePictureIds === null || imagePictureIds.has(record.shortcode))
        )
          return true;
        if (Object.hasOwn(changes, "image")) {
          const ids = changes.image;
          return (
            ids === null ||
            (ids !== undefined && ids.includes(record.shortcode)) ||
            matchesOrdinaryWholeCategory(query)
          );
        }
        return matchesOrdinary(query);
      }
      if (hasImagePicture && matchesImagePicture(query, imagePictureIds))
        return true;
      const ids = changes[record.type];
      // Record reads share broad dependency tags; their own identity is authoritative.
      if (ids !== undefined)
        return (
          ids === null ||
          ids.includes(record.shortcode) ||
          matchesOrdinaryWholeCategory(query)
        );
      return matchesOrdinary(query);
    }

    if (matchesOrdinary(query)) return true;
    if (hasImageJob && matchesImageJobNonRecord(query, imageJobIds))
      return true;
    if (hasImageStatus && matchesImageStatusNonRecord(query, imageStatusIds))
      return true;
    if (hasImagePicture && matchesImagePicture(query, imagePictureIds))
      return true;
    return false;
  };
}

export const invalidateDatabaseChanges = (
  client: QueryClient,
  changes: DatabaseChanges,
) => rereadQueries(client, matchesDatabaseChanges(changes));
