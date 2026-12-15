import {
  type DataQuality,
  type ScoredEntity,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { dateRangeFromDates } from "@cubby/schemas/date-range";
import type { DisplayImageSummary } from "@cubby/schemas/display-images";
import { entityRefKey } from "@cubby/schemas/entity";
import {
  entityFieldModels,
  type EntityFieldModel,
} from "@cubby/schemas/entity-fields";
import {
  entityManifest,
  entityMembership,
  type ShortcodeEntity,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import type { ShortcodeFor } from "@cubby/shared";
import { and, getTableColumns, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import type { ListReadRow } from "~/entity/model/list-read-fields";
import type { Database, DrizzleTransaction } from "~/server/db";
import { inheritedFieldOfColumn } from "~/server/db/computed/effective-field";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { loadImageReadHooks } from "~/server/entity-kernel/plugins";
import { repositoryReadBinding } from "~/server/entity-kernel/read.boundary";
import {
  resolveEntityDisplayMedia,
  resolveEntityDisplayCovers,
  type EntityDisplayCovers,
  type EntityDisplayMedia,
  withDisplayImages,
} from "~/server/entity-kernel/repo/entity-display-image";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import {
  loadDataQualities,
  loadPageDataQualities,
} from "~/server/generic/data-quality/repo/hydrate";
import {
  loadStoredDerived,
  loadStoredFieldProjections,
} from "~/server/generic/derived/repo/read";
import type { PageStoredMeta } from "~/server/generic/derived/repo/read-context";
import type { ListProjection } from "~/server/generic/list/repo/list-contracts";
import { type RepositoryReadSchema } from "~/server/generic/list/repo/list-read-schema";
import type { ShortcodeTable } from "~/server/generic/shortcode/repo/shortcode-tables";

import { ListContext, derivedFieldsOf } from "./field-compiler";
import { loadRelationProjection } from "./relation-projection";

/** Validate explicit field demand before reading even an empty page. */
export function selectedListProjection(
  read: RepositoryReadSchema,
  requested: readonly string[],
): ListProjection {
  const { entity, schema } = read;
  for (const field of requested)
    if (!(field in schema.shape))
      throw new Error(`Unknown list field: ${entity}.${field}`);
  return [...new Set(requested)];
}

const scored = entityMembership(scoredEntities);
const isScored = (entity: string): entity is ScoredEntity => scored.has(entity);

type ListIdPage = {
  db: Database | DrizzleTransaction;
  ids: readonly string[];
  projection: ListProjection;
  /** The request's context: its reader (actor, clients) and prepares. */
  context: ListContext;
  /** Covers admitted bindings' declared storedKeys, including loaded absences. */
  stored: Promise<PageStoredMeta>;
};

type PageLimiter = {
  run: <V>(fn: () => Promise<V>) => Promise<V>;
  /** Cancel queued tasks before they touch `db` and wait for any in-flight tasks. */
  abandon: () => Promise<void>;
};

/**
 * Concurrency cap matching the two-socket Worker request DB pool, starting the
 * first `max` tasks synchronously so `prefetch` begins work before returning.
 */
function createPageLimiter(max: number): PageLimiter {
  let active = 0;
  let cancelled = false;
  const inFlight = new Set<Promise<unknown>>();
  const waiters: Array<() => void> = [];
  const release = () => {
    if (cancelled) {
      active -= 1;
      return;
    }
    // Transfer the slot directly to the next waiter so active stays reserved
    // across the microtask hop and a new submission cannot exceed `max`.
    const next = waiters.shift();
    if (next) next();
    else active -= 1;
  };
  const invoke = <V>(fn: () => Promise<V>): Promise<V> => {
    if (cancelled)
      return Promise.reject(new Error("List page prefetch abandoned"));
    let promise: Promise<V>;
    try {
      promise = fn();
    } catch (error) {
      release();
      return Promise.reject(error);
    }
    const tracked = promise.finally(() => {
      inFlight.delete(tracked);
      release();
    });
    inFlight.add(tracked);
    return tracked;
  };
  return {
    run: <V>(fn: () => Promise<V>): Promise<V> => {
      if (cancelled)
        return Promise.reject(new Error("List page prefetch abandoned"));
      if (active < max) {
        active += 1;
        return invoke(fn);
      }
      return new Promise<void>((resolve) => {
        waiters.push(resolve);
      }).then(() => invoke(fn));
    },
    abandon: async () => {
      cancelled = true;
      while (waiters.length) waiters.shift()?.();
      if (inFlight.size) await Promise.allSettled(inFlight);
    },
  };
}

/** Id-only page loads started before the rows arrive; see `prefetch`. */
export type ListPagePrefetch = {
  page: ListIdPage;
  media?: Promise<EntityDisplayMedia | EntityDisplayCovers>;
  /** Shared concurrency-2 limiter matching the two-socket Worker request DB pool. */
  limiter: PageLimiter;
  /** Prefetched binding promises so `read` awaits them instead of re-launching. */
  prefetchedBindings: Map<unknown, Promise<void>>;
  /** Cancel queued prefetch tasks and drain any in-flight DB reads before scope exit. */
  abandon: () => Promise<void>;
};

export type ListReadValueContext = {
  projection: ListProjection;
  context: ListContext;
  quality: DataQuality | undefined;
  displayImages: DisplayImageSummary[] | undefined;
};
type ListReadPage<Row> = {
  idPage: ListIdPage;
  db: Database | DrizzleTransaction;
  rows: Row[];
  projection: ListProjection;
  context: ListContext;
};
type ListReadBinding<Row> = {
  schema: z.ZodObject;
  scope?: "detail" | "explicit";
  storedKeys?: readonly string[];
  /** False when a binding only uses page ids/constants and never reads row columns. */
  readsRow?: boolean;
  prefetch?: (page: ListIdPage) => Promise<void>;
  prepare?: (page: ListReadPage<Row>) => Promise<void>;
  value: (
    row: Row,
    page: ListReadPage<Row>,
    context: ListReadValueContext,
  ) => Promise<object> | object;
};
type ListBatch<Row, Page, Loaded> = {
  load: (page: Page) => Promise<Loaded>;
  fields: <Fields extends z.ZodRawShape>(
    schema: z.ZodObject<Fields>,
    value: (
      row: Row,
      loaded: Loaded,
      context: ListReadValueContext,
    ) => z.output<z.ZodObject<Fields>>,
    options?: BindingOptions,
  ) => ListReadBinding<Row>;
};
/** Detail fields default only on record reads; explicit fields require a named projection everywhere. */
type BindingOptions = {
  scope?: "detail" | "explicit";
  /** Stored inputs needed by this binding, loaded in the page's shared statement. */
  storedKeys?: readonly string[];
};
type BindListFields<Row> = {
  <Fields extends z.ZodRawShape>(
    schema: z.ZodObject<Fields>,
    value: (
      row: Row,
      context: ListReadValueContext,
    ) => z.output<z.ZodObject<Fields>>,
    options?: BindingOptions,
  ): ListReadBinding<Row>;
  batch: <Loaded>(
    load: (page: ListReadPage<Row>) => Promise<Loaded>,
  ) => ListBatch<Row, ListReadPage<Row>, Loaded>;
  ids: <Loaded>(
    load: (page: ListIdPage) => Promise<Loaded>,
  ) => ListBatch<Row, ListIdPage, Loaded>;
};
export type ListReadOptions<Row> = {
  media?: boolean;
  references?: Record<
    string,
    | { kind: "public" }
    | {
        kind: "lookup";
        name?: string;
        emoji?: string;
        missing: "null" | "error";
        includeDeleted?: boolean;
      }
  >;
  bindings?: (bind: BindListFields<Row>) => readonly ListReadBinding<Row>[];
};

const sourceRecord = z.record(z.string(), z.unknown());
const nullableString = z.string().nullable();
const referenceNameSchema = z.string();
const referenceEmojiSchema = z.string().nullable();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    "then" in value &&
    typeof value.then === "function"
  );
}

type ReferenceLookupValue = {
  id: ShortcodeFor<ShortcodeEntity>;
  name: string | null;
  emoji: string | null;
};

type ReferenceLookupBucket = {
  target: ShortcodeEntity;
  includeDeleted: boolean;
  ids: string[];
  needsName: boolean;
  needsEmoji: boolean;
  map: Map<string, ReferenceLookupValue>;
};

/**
 * Resolve every demanded FK lookup bucket in one UNION ALL round trip,
 * skipping target title/emoji expressions when only shortcodes are projected.
 */
async function lookupReferenceBuckets(
  db: Database | DrizzleTransaction,
  buckets: readonly ReferenceLookupBucket[],
): Promise<void> {
  const active = buckets.filter((bucket) => bucket.ids.length > 0);
  if (active.length === 0) return;
  const branches = await Promise.all(
    active.map(async (bucket, index) => {
      const table: ShortcodeTable = SHORTCODE_TABLE[bucket.target];
      let nameExpr = sql`NULL::text`;
      if (bucket.needsName) {
        const title = await (
          await repositoryReadBinding(bucket.target)
        ).title();
        if (!title) throw new Error(`No repository title for ${bucket.target}`);
        nameExpr = sql`(${title})::text`;
      }
      const emojiColumn = bucket.needsEmoji
        ? getTableColumns(table).emoji
        : undefined;
      const emojiExpr = emojiColumn
        ? sql`(${emojiColumn})::text`
        : sql`NULL::text`;
      const where = and(
        inArray(table.id, bucket.ids),
        bucket.includeDeleted ? undefined : notDeleted(table),
      );
      return sql`SELECT ${index}::int AS bucket, ${table.id}::text AS id, ${table.shortcode}::text AS shortcode, ${nameExpr} AS name, ${emojiExpr} AS emoji FROM ${table} WHERE ${where}`;
    }),
  );
  const result = await unwrapDb(db).execute<{
    bucket: number | string;
    id: string;
    shortcode: string;
    name: unknown;
    emoji: unknown;
  }>(sql.join(branches, sql` UNION ALL `));
  for (const row of result.rows) {
    const bucket = active[Number(row.bucket)];
    if (!bucket) continue;
    const name = referenceNameSchema.safeParse(row.name);
    bucket.map.set(String(row.id), {
      id: parseShortcodeFor(bucket.target, String(row.shortcode)),
      name: name.success ? name.data : null,
      emoji: referenceEmojiSchema.parse(row.emoji ?? null),
    });
  }
}

/** The read keys the plan resolves through the canonical display-media query. */
const displayMediaFields = ["displayImages", "images", "labelImages"];

type DateRangeProjection = NonNullable<
  EntityFieldModel["fields"][number]["dateRange"]
> &
  Pick<EntityFieldModel["fields"][number], "key">;

function projectDateRanges(
  source: Record<string, unknown>,
  fields: readonly DateRangeProjection[],
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const { key, start, end } of fields) {
    if (!Object.hasOwn(source, start) || !Object.hasOwn(source, end))
      throw new Error(`Requested date columns were not loaded: ${key}`);
    output[key] = dateRangeFromDates(
      nullableString.parse(source[start]),
      nullableString.parse(source[end]),
    );
  }
  return output;
}

const sourceIdentity = z.object({ id: z.string(), shortcode: z.string() });

function parseRowIdentity(row: unknown): { id: string; shortcode: string } {
  if (
    isPlainRecord(row) &&
    typeof row.id === "string" &&
    typeof row.shortcode === "string"
  ) {
    return { id: row.id, shortcode: row.shortcode };
  }
  return sourceIdentity.parse(row);
}

/** Canonical fields own admission; batches retain their inferred result in a page-local closure. */
export function listReadPlan<Row>(
  read: RepositoryReadSchema,
  options: ListReadOptions<Row> = {},
) {
  const { entity, schema } = read;
  const batch = <Page extends object, Loaded>(
    load: (page: Page) => Promise<Loaded>,
    pageOf: (page: ListReadPage<Row>) => Page,
    prefetchPage?: (page: ListIdPage) => Page,
  ): ListBatch<Row, Page, Loaded> => {
    const memo = new WeakMap<Page, Promise<Loaded>>();
    const resolved = new WeakMap<Page, Loaded>();
    const get = (page: Page): Promise<Loaded> => {
      let loaded = memo.get(page);
      if (loaded === undefined) {
        loaded = load(page).then((value) => {
          resolved.set(page, value);
          return value;
        });
        memo.set(page, loaded);
      }
      return loaded;
    };
    return {
      load: get,
      fields: (picked, value, bindingOptions) => ({
        schema: picked,
        scope: bindingOptions?.scope,
        storedKeys: bindingOptions?.storedKeys,
        prefetch: prefetchPage
          ? async (page) => {
              await get(prefetchPage(page));
            }
          : undefined,
        prepare: async (page) => {
          await get(pageOf(page));
        },
        value: (row, page, context) => {
          const target = pageOf(page);
          if (resolved.has(target)) {
            // SAFETY: `resolved.has(target)` guarantees the entry holds `Loaded`.
            return value(row, resolved.get(target) as Loaded, context);
          }
          return get(target).then((loaded) => value(row, loaded, context));
        },
      }),
    };
  };
  const bind: BindListFields<Row> = Object.assign(
    <Fields extends z.ZodRawShape>(
      picked: z.ZodObject<Fields>,
      value: (
        row: Row,
        context: ListReadValueContext,
      ) => z.output<z.ZodObject<Fields>>,
      bindingOptions?: BindingOptions,
    ): ListReadBinding<Row> => ({
      schema: picked,
      scope: bindingOptions?.scope,
      storedKeys: bindingOptions?.storedKeys,
      value: (row, _page, context) => value(row, context),
    }),
    {
      batch: <Loaded>(load: (page: ListReadPage<Row>) => Promise<Loaded>) =>
        batch(load, (page) => page),
      ids: <Loaded>(load: (page: ListIdPage) => Promise<Loaded>) =>
        batch(
          load,
          (page) => page.idPage,
          (page) => page,
        ),
    },
  );
  const modelFields: EntityFieldModel["fields"] =
    entityFieldModels[entity].fields;
  const storedProjectionReadKeys = modelFields
    .filter((field) => field.storedProjection)
    .map((field) => field.readKey ?? field.key);
  const buildWantedSet = (projection: ListProjection): ReadonlySet<string> => {
    const set = new Set(projection);
    if (
      !set.has("storedProjectionVersions") &&
      storedProjectionReadKeys.some((key) => set.has(key))
    ) {
      set.add("storedProjectionVersions");
    }
    return set;
  };
  // Kernel scope state is retired (ADR 0036): no record carries machinery.
  const declaredBindings: ListReadBinding<Row>[] = [
    ...(Object.hasOwn(schema.shape, "machinery")
      ? [
          {
            schema: z.object({ machinery: z.null() }),
            readsRow: false,
            value: () => ({ machinery: null }),
          },
        ]
      : []),
    ...(options.bindings?.(bind) ?? []),
  ];
  const projections = modelFields.filter(
    (field) =>
      field.storedPath &&
      !field.storedProjection &&
      // Explicit readers may supply a raw placeholder or contextual projection;
      // the public constructor still owns publication availability and staleness.
      !declaredBindings.some((binding) =>
        Object.hasOwn(binding.schema.shape, field.readKey ?? field.key),
      ) &&
      Object.hasOwn(schema.shape, field.readKey ?? field.key),
  );
  const projectionReadKeys = projections.map(
    (field) => field.readKey ?? field.key,
  );
  const storedProjections = bind.ids((page) => {
    const wantedSet = buildWantedSet(page.projection);
    return loadStoredFieldProjections(
      entity,
      page.ids,
      page.stored,
      projectionReadKeys.filter((key) => wantedSet.has(key)),
    );
  });
  const resultBindings: ListReadBinding<Row>[] = projections.map((field) => {
    const key = field.readKey ?? field.key;
    return {
      ...storedProjections.fields(
        z.object({ [key]: schema.shape[key] }),
        (row, loaded) => ({
          [key]: loaded.get(parseRowIdentity(row).id)?.[key] ?? null,
        }),
        { storedKeys: field.storedKey ? [field.storedKey] : [] },
      ),
      readsRow: false,
    };
  });
  // Directly supplied bindings retain the same strict validation as builder outputs.
  const bindings = [...resultBindings, ...declaredBindings].map((binding) => {
    const strictSchema = binding.schema.strict();
    const keys = Object.keys(strictSchema.shape);
    const requiredKeys = keys.filter(
      (key) => !(strictSchema.shape[key] instanceof z.ZodOptional),
    );
    return {
      ...binding,
      schema: strictSchema,
      keys,
      requiredKeys,
    };
  });
  const written = new Set<string>([
    "id",
    "dataQuality",
    "displayImages",
    "displayCover",
  ]);
  // A key may have one page writer and one detail-scoped writer: the record
  // read takes the richer detail value, a page keeps its own.
  const overridden = new Set<string>();
  const claim = (key: string, scope?: "detail" | "explicit") => {
    if (!Object.hasOwn(schema.shape, key))
      throw new Error(`Unknown list binding field: ${entity}.${key}`);
    if (written.has(key)) {
      const writers = bindings.filter((binding) =>
        Object.hasOwn(binding.schema.shape, key),
      );
      if (
        scope === "detail" &&
        !overridden.has(key) &&
        writers.length === 2 &&
        writers.filter((binding) => binding.scope === "detail").length === 1
      ) {
        overridden.add(key);
        return;
      }
      throw new Error(`Multiple list binding writers: ${entity}.${key}`);
    }
    written.add(key);
  };
  // Page writers claim and run first, so a detail writer of the same key
  // overrides.
  const ordered = [...bindings].sort(
    (left, right) =>
      Number(left.scope === "detail") - Number(right.scope === "detail"),
  );
  for (const binding of ordered)
    for (const key of Object.keys(binding.schema.shape))
      claim(key, binding.scope);
  const model = Object.entries(entityFieldModels).find(
    ([key]) => key === entity,
  )?.[1];
  const storage = model?.storage ?? [];
  const privateKeys = new Set<string>(
    storage
      .filter(
        (field) => field.reference !== null && field.kind === "identifier",
      )
      .flatMap((field) => [field.key, field.column]),
  );
  const inferred: NonNullable<ListReadOptions<Row>["references"]> = {};
  const derived = derivedFieldsOf(entity);
  for (const field of model?.fields ?? []) {
    const key = field.readKey ?? field.key;
    const stored = storage.find((candidate) => candidate.key === field.key);
    const via = derived[field.key];
    // Inherited references require explicit admission, then share label defaults.
    if (
      !field.reference ||
      field.reference.multiple ||
      written.has(key) ||
      (stored &&
        inheritedFieldOfColumn(entity, stored.column) !== null &&
        options.references?.[key]?.kind !== "lookup") ||
      !Object.hasOwn(schema.shape, key) ||
      !(
        stored?.reference ||
        (via?.shape === "via" && !via.many && via.terminal.kind === "record")
      )
    )
      continue;
    const label = field.display.labelPath;
    inferred[key] = {
      kind: "lookup",
      missing: field.nullable ? "null" : "error",
      ...(label && Object.hasOwn(schema.shape, label) && !written.has(label)
        ? { name: label }
        : {}),
    };
  }
  for (const [key, instruction] of Object.entries(options.references ?? {}))
    inferred[key] =
      instruction.kind === "public"
        ? instruction
        : { ...inferred[key], ...instruction };
  const references = Object.entries(inferred).map(([key, instruction]) => {
    claim(key);
    if (instruction.kind === "public")
      return { key, instruction, target: null };
    const declared = model?.fields.find(
      (field) => field.key === key || field.readKey === key,
    );
    const stored = storage.find(
      (field) => field.key === (declared?.key ?? key) || field.column === key,
    );
    const target = shortcodeEntities.find(
      (candidate) =>
        candidate === (stored?.reference ?? declared?.reference?.entity),
    );
    if (!target)
      throw new Error(
        `List reference has no declared target: ${entity}.${key}`,
      );
    if (instruction.name) claim(instruction.name);
    if (instruction.emoji) claim(instruction.emoji);
    return {
      key,
      instruction,
      target,
      column: stored?.column ?? key,
      via: derived[declared?.key ?? key],
    };
  });
  const validate = (projection: ListProjection) => {
    selectedListProjection(read, projection);
  };
  // A detail-scoped binding is expensive per row: a single-record read loads
  // it, a page loads it only when a projection names its keys.
  const detailOnly = new Set(
    bindings.flatMap((binding) =>
      binding.scope === "detail"
        ? binding.keys.filter((key) => !overridden.has(key))
        : [],
    ),
  );
  const scopedList = ordered.filter(
    (binding) =>
      binding.scope !== "detail" ||
      !binding.keys.some((key) => overridden.has(key)),
  );
  /** The bindings a read runs: a page skips detail overrides of its keys. */
  const scoped = (scope: "list" | "detail") =>
    scope === "detail" ? ordered : scopedList;
  const directSchemaEntries = Object.entries(schema.shape)
    .filter(([key]) => !written.has(key) && !privateKeys.has(key))
    .map(
      ([key, validator]) =>
        [key, validator, validator instanceof z.ZodOptional] as const,
    );
  const optionalSchemaKeys = new Set(
    Object.entries(schema.shape)
      .filter(([, validator]) => validator instanceof z.ZodOptional)
      .map(([key]) => key),
  );
  const allDateRanges: DateRangeProjection[] = (model?.fields ?? []).flatMap(
    (field) =>
      "dateRange" in field &&
      field.dateRange &&
      Object.hasOwn(schema.shape, field.key) &&
      !written.has(field.key)
        ? [{ key: field.key, ...field.dateRange }]
        : [],
  );
  const displayMediaSchemaKeys = displayMediaFields.filter((key) =>
    Object.hasOwn(schema.shape, key),
  );
  const attachmentMediaSchemaKeys = ["images", "labelImages"].filter((key) =>
    Object.hasOwn(schema.shape, key),
  );
  // Covers are an explicit list demand; complete reads retain only full media.
  // Verification bundles must not run as part of ordinary reads or write-response hydration.
  const explicitOnly = new Set([
    "displayCover",
    ...bindings.flatMap((binding) =>
      binding.scope === "explicit" ? binding.keys : [],
    ),
  ]);
  const defaultFields = Object.keys(schema.shape).filter(
    (key) => !explicitOnly.has(key),
  );
  const fields = {
    detail: defaultFields,
    list: defaultFields.filter((key) => !detailOnly.has(key)),
  } as const;
  /**
   * The page loads that need only row ids. The scaffold starts them as soon
   * as the page's ids are known, so they share a round trip with the row
   * load instead of waiting for it.
   */
  // Entities without bespoke media still publish `displayImages`; resolving
  // them here from internal ids spares the kernel's shortcode-then-images
  // pass two sequential round trips per page.
  const resolvesDisplayImages = (wantedSet: ReadonlySet<string>) =>
    displayMediaSchemaKeys.some((key) => wantedSet.has(key));
  /** Non-media entities take the plan-resolved images; media bindings own theirs. */
  const attachDisplayImages = (
    result: ListReadRow,
    images: ReadonlyMap<string, DisplayImageSummary[]> | undefined,
    id: string,
    wantedSet: ReadonlySet<string>,
  ) => {
    if (
      options.media ||
      !images ||
      !wantedSet.has("displayImages") ||
      result.displayImages !== undefined
    )
      return;
    result.displayImages = schema.shape.displayImages.parse(
      images.get(entityRefKey(entity, id)) ?? [],
    );
  };
  const attachDisplayCover = (
    result: ListReadRow,
    media: EntityDisplayMedia | EntityDisplayCovers | undefined,
    id: string,
    wantedSet: ReadonlySet<string>,
  ) => {
    if (!wantedSet.has("displayCover")) return;
    const key = entityRefKey(entity, id);
    const full =
      media && "displayImages" in media
        ? (media.displayImages.get(key) ?? [])
        : [];
    const cover =
      media && "displayCovers" in media
        ? (media.displayCovers.get(key) ?? { image: null, count: 0 })
        : { image: full[0] ?? null, count: full.length };
    result.displayCover = schema.shape.displayCover.parse(cover);
  };
  const storedKeys = (
    projection: ListProjection,
    scope: "list" | "detail" = "list",
  ) => {
    const wantedSet = buildWantedSet(projection);
    return [
      ...new Set(
        scoped(scope).flatMap((binding) =>
          binding.keys.some((key) => wantedSet.has(key))
            ? (binding.storedKeys ?? [])
            : [],
        ),
      ),
    ];
  };
  const prefetch = (
    db: Database | DrizzleTransaction,
    ids: readonly string[],
    projection: ListProjection,
    scope: "list" | "detail" = "list",
    context = ListContext.empty,
    stored?: Promise<PageStoredMeta>,
  ): ListPagePrefetch => {
    const wantedSet = buildWantedSet(projection);
    const page = {
      db,
      ids,
      projection,
      context,
      stored:
        stored ??
        loadStoredDerived(db, entity, ids, storedKeys(projection, scope)),
    };
    const settled = <V>(promise: Promise<V>) => {
      promise.catch(() => {
        // SILENT: `read` awaits and surfaces this rejection; only a page
        // abandoned before hydration (its row load failed) drops it.
      });
      return promise;
    };
    const limiter = createPageLimiter(2);
    const prefetchedBindings = new Map<unknown, Promise<void>>();
    void settled(page.stored);
    if (ids.length)
      for (const binding of scoped(scope))
        if (
          binding.prefetch &&
          binding.keys.some((key) => wantedSet.has(key))
        ) {
          const runPrefetch = binding.prefetch;
          prefetchedBindings.set(
            binding,
            settled(limiter.run(() => runPrefetch(page))),
          );
        }
    return {
      page,
      limiter,
      prefetchedBindings,
      abandon: async () => {
        await Promise.allSettled([limiter.abandon(), page.stored]);
      },
      media:
        resolvesDisplayImages(wantedSet) && ids.length
          ? settled(
              limiter.run(() =>
                resolveEntityDisplayMedia(
                  db,
                  ids.map((id) => ({ entityKind: entity, entityId: id })),
                  {
                    attachments:
                      entityManifest[entity].imageStorage !== false &&
                      attachmentMediaSchemaKeys.some((key) =>
                        wantedSet.has(key),
                      ),
                  },
                ),
              ),
            )
          : wantedSet.has("displayCover") && ids.length
            ? settled(
                limiter.run(() =>
                  resolveEntityDisplayCovers(
                    db,
                    ids.map((id) => ({ entityKind: entity, entityId: id })),
                  ),
                ),
              )
            : undefined,
    };
  };
  /**
   * Read-schema keys that nothing in this plan, nor a row key in `rowKeys`,
   * loads. `rowKeys` is undefined when the rows come from a custom `load`
   * whose keys the plan cannot see; then the check is skipped.
   */
  const unloaded = (rowKeys: ReadonlySet<string> | undefined): string[] => {
    if (rowKeys === undefined) return [];
    const loaded = new Set<string>([
      ...written,
      // The page envelope and the tree scope attach these after the plan;
      // stored-projection versions are optional metadata the envelope reads
      // only when an entity's binding supplies them.
      "fieldResolutions",
      "childCount",
      "storedProjectionVersions",
      ...references.flatMap(({ key, column }) => [key, column ?? key]),
      ...(model?.fields ?? []).flatMap((field) =>
        "dateRange" in field && field.dateRange ? [field.key] : [],
      ),
    ]);
    return Object.keys(schema.shape).filter(
      (key) => !loaded.has(key) && !rowKeys.has(key),
    );
  };
  const hasRowBindings = (
    projection: ListProjection,
    scope: "list" | "detail" = "list",
  ): boolean => {
    const wantedSet = buildWantedSet(projection);
    return scoped(scope).some(
      (binding) =>
        binding.readsRow !== false &&
        binding.keys.some((key) => wantedSet.has(key)),
    );
  };
  type IndexedReference = (typeof references)[number] & {
    index: number;
    wantKey: boolean;
    wantName: boolean;
    wantEmoji: boolean;
  };
  type ActiveLookupReference = IndexedReference & {
    instruction: Extract<
      NonNullable<ListReadOptions<Row>["references"]>[string],
      { kind: "lookup" }
    >;
    target: ShortcodeEntity;
  };
  type ViaLookupReference = ActiveLookupReference & {
    via: Extract<
      NonNullable<(typeof references)[number]["via"]>,
      { shape: "via" }
    >;
  };
  type PreparedSource = {
    row: Row;
    source: Record<string, unknown>;
    identity: { id: string; shortcode: string };
  };

  const selectActiveReferences = (
    wantedSet: ReadonlySet<string>,
    sources: readonly PreparedSource[],
  ) => {
    const active: IndexedReference[] = [];
    const nonViaLookups: ActiveLookupReference[] = [];
    const viaLookups: ViaLookupReference[] = [];
    for (const [index, reference] of references.entries()) {
      if (reference.instruction.kind === "public") {
        if (wantedSet.has(reference.key))
          active.push({
            ...reference,
            index,
            wantKey: true,
            wantName: false,
            wantEmoji: false,
          });
        continue;
      }
      const wantKey = wantedSet.has(reference.key);
      const wantName =
        reference.instruction.name !== undefined &&
        wantedSet.has(reference.instruction.name);
      const wantEmoji =
        reference.instruction.emoji !== undefined &&
        wantedSet.has(reference.instruction.emoji);
      if (!wantKey && !wantName && !wantEmoji) continue;
      const entry: IndexedReference = {
        ...reference,
        index,
        wantKey,
        wantName,
        wantEmoji,
      };
      active.push(entry);
      if (reference.target === null) continue;
      if (
        "via" in reference &&
        reference.via?.shape === "via" &&
        !reference.via.many &&
        reference.via.terminal.kind === "record"
      ) {
        // SAFETY: narrowed by `instruction.kind === "lookup"`, `target !== null`, and `via.shape === "via"`.
        viaLookups.push(entry as ViaLookupReference);
        continue;
      }
      if ("column" in reference && reference.column !== undefined) {
        const { key, column } = reference;
        for (const { source } of sources)
          if (!Object.hasOwn(source, key)) source[key] = source[column];
      }
      // SAFETY: narrowed by `instruction.kind === "lookup"` and `target !== null`.
      nonViaLookups.push(entry as ActiveLookupReference);
    }
    return { active, nonViaLookups, viaLookups };
  };

  const collectLookupBuckets = (
    entries: readonly ActiveLookupReference[],
    sources: readonly PreparedSource[],
    links: Array<Map<string, ReferenceLookupValue> | undefined>,
  ): ReferenceLookupBucket[] => {
    const byKey = new Map<
      string,
      ReferenceLookupBucket & { idSet: Set<string> }
    >();
    for (const entry of entries) {
      const includeDeleted = entry.instruction.includeDeleted === true;
      const bucketKey = `${entry.target}:${includeDeleted}`;
      let bucket = byKey.get(bucketKey);
      if (!bucket) {
        bucket = {
          target: entry.target,
          includeDeleted,
          ids: [],
          idSet: new Set<string>(),
          needsName: false,
          needsEmoji: false,
          map: new Map<string, ReferenceLookupValue>(),
        };
        byKey.set(bucketKey, bucket);
      }
      if (entry.wantName) bucket.needsName = true;
      if (entry.wantEmoji) bucket.needsEmoji = true;
      links[entry.index] = bucket.map;
      for (const { source } of sources) {
        const raw = nullableString.parse(source[entry.key]);
        if (raw !== null) bucket.idSet.add(raw);
      }
    }
    return [...byKey.values()].map((bucket) => ({
      target: bucket.target,
      includeDeleted: bucket.includeDeleted,
      ids: [...bucket.idSet],
      needsName: bucket.needsName,
      needsEmoji: bucket.needsEmoji,
      map: bucket.map,
    }));
  };

  const applyActiveReferences = (
    result: ListReadRow,
    source: Record<string, unknown>,
    activeReferences: readonly IndexedReference[],
    links: readonly (Map<string, ReferenceLookupValue> | undefined)[],
  ) => {
    for (const reference of activeReferences) {
      const { key, instruction, index } = reference;
      if (instruction.kind === "public") {
        if (Object.hasOwn(source, key))
          result[key] = schema.shape[key].parse(source[key]);
        continue;
      }
      const raw = nullableString.parse(source[key]);
      const linked = raw === null ? undefined : links[index]?.get(raw);
      if (!linked && raw !== null && instruction.missing === "error")
        throw new Error(`Missing required list reference: ${entity}.${key}`);
      if (reference.wantKey)
        result[key] = schema.shape[key].parse(linked?.id ?? null);
      if (reference.wantName && instruction.name !== undefined)
        result[instruction.name] = schema.shape[instruction.name].parse(
          linked?.name ?? null,
        );
      if (reference.wantEmoji && instruction.emoji !== undefined)
        result[instruction.emoji] = schema.shape[instruction.emoji].parse(
          linked?.emoji ?? null,
        );
    }
  };

  const finalizeMediaRows = async (
    db: Database | DrizzleTransaction,
    mapped: readonly { id: string; value: ListReadRow }[],
    projection: ListProjection,
    wantedSet: ReadonlySet<string>,
    media: EntityDisplayMedia | EntityDisplayCovers | undefined,
  ): Promise<ListReadRow[]> => {
    if (!media) {
      // Every requested non-omittable field was already validated once against
      // `schema.shape[field]`; only check any field skipped above (`displayImages`).
      if (
        wantedSet.has("displayImages") &&
        !read.omittable.has("displayImages")
      ) {
        for (const { value } of mapped) {
          if (!Object.hasOwn(value, "displayImages"))
            throw new Error(
              "Requested record field was not loaded: displayImages",
            );
        }
      }
      return mapped.map((row) => row.value);
    }
    const completed =
      "displayImages" in media
        ? await withDisplayImages(db, entity, mapped, (row) => row.value, media)
        : await (
            await loadImageReadHooks()
          ).hydrateImageReadProjection(
            db,
            mapped.map((row) => row.value),
            media.representations,
          );
    // Only re-validate fields introduced or mutated by media hydration;
    // untouched fields already passed the identical `schema.shape[field]` parse.
    return completed.map((row, rowIndex) => {
      const before = mapped[rowIndex]?.value;
      let validated: ListReadRow | undefined;
      for (const field of projection) {
        if (!Object.hasOwn(row, field)) {
          if (read.omittable.has(field)) continue;
          throw new Error(`Requested record field was not loaded: ${field}`);
        }
        if (
          before &&
          Object.hasOwn(before, field) &&
          Object.is(row[field], before[field])
        )
          continue;
        validated ??= { ...row };
        validated[field] = schema.shape[field].parse(row[field]);
      }
      return validated ?? row;
    });
  };

  return {
    fields,
    unloaded,
    storedKeys,
    validate,
    /** A binding receives the repository row and may read unprojected columns. */
    hasBindings: (
      projection: ListProjection,
      scope: "list" | "detail" = "list",
    ): boolean => {
      const wantedSet = buildWantedSet(projection);
      return scoped(scope).some((binding) =>
        binding.keys.some((key) => wantedSet.has(key)),
      );
    },
    hasRowBindings,
    prefetch,
    async read(
      db: Database | DrizzleTransaction,
      rows: readonly Row[],
      projection: ListProjection,
      context = ListContext.empty,
      qualitySource: "stored" | "live" = "stored",
      prefetched?: ListPagePrefetch,
      scope: "list" | "detail" = "list",
    ): Promise<ListReadRow[]> {
      validate(projection);
      if (!rows.length) return [];
      const wantedSet = buildWantedSet(projection);
      const sources: PreparedSource[] = rows.map((row) => ({
        row,
        source: isPlainRecord(row) ? { ...row } : sourceRecord.parse(row),
        identity: parseRowIdentity(row),
      }));
      const sourceIds = sources.map(({ identity }) => identity.id);
      const early =
        prefetched ?? prefetch(db, sourceIds, projection, scope, context);
      const page: ListReadPage<Row> = {
        idPage: early.page,
        db,
        rows: [...rows],
        projection,
        context,
      };
      // Detail overrides run after page writers, so their value wins.
      const admitted = scoped(scope).filter((binding) =>
        binding.keys.some((key) => wantedSet.has(key)),
      );
      const admittedMeta = admitted.map((binding) => ({
        binding,
        requiredSet: new Set(binding.requiredKeys),
        wantedKeys: binding.keys
          .filter((key) => wantedSet.has(key))
          .map((key) => ({
            key,
            sameValidator: binding.schema.shape[key] === schema.shape[key],
            validator: schema.shape[key],
          })),
      }));
      const {
        active: activeReferences,
        nonViaLookups,
        viaLookups,
      } = selectActiveReferences(wantedSet, sources);
      const links: Array<Map<string, ReferenceLookupValue> | undefined> =
        Array.from({ length: references.length });
      const nonViaBuckets = collectLookupBuckets(nonViaLookups, sources, links);
      const hasNonViaIds = nonViaBuckets.some(
        (bucket) => bucket.ids.length > 0,
      );
      const readQualities =
        qualitySource === "stored" ? loadPageDataQualities : loadDataQualities;
      const runBounded = <V>(fn: () => Promise<V>) => early.limiter.run(fn);
      let qualities: Awaited<ReturnType<typeof readQualities>> | undefined;
      let media: EntityDisplayMedia | EntityDisplayCovers | undefined;
      try {
        [qualities, media] = await Promise.all([
          isScored(entity) && wantedSet.has("dataQuality")
            ? runBounded(() =>
                readQualities(
                  db,
                  entity,
                  sources.map(({ identity }) =>
                    parseEntityId(entity, identity.id),
                  ),
                ),
              )
            : undefined,
          early.media,
          hasNonViaIds
            ? runBounded(() => lookupReferenceBuckets(db, nonViaBuckets))
            : undefined,
          viaLookups.length > 0
            ? (async () => {
                // Materialize only demanded to-one relation UUIDs; public values
                // still go through the same canonical resolver as stored FKs.
                await Promise.all(
                  viaLookups.map(async (reference) => {
                    const related = await runBounded(() =>
                      loadRelationProjection(
                        db,
                        entity,
                        reference.via,
                        reference.target,
                        sourceIds,
                      ),
                    );
                    for (const { source, identity } of sources)
                      source[reference.key] = related.get(identity.id) ?? null;
                  }),
                );
                const viaBuckets = collectLookupBuckets(
                  viaLookups,
                  sources,
                  links,
                );
                if (viaBuckets.some((bucket) => bucket.ids.length > 0))
                  await runBounded(() =>
                    lookupReferenceBuckets(db, viaBuckets),
                  );
              })()
            : undefined,
          Promise.all(
            admitted.map(async (binding) => {
              const prefetchedBinding = early.prefetchedBindings.get(binding);
              if (prefetchedBinding) return prefetchedBinding;
              if (!binding.prepare) return undefined;
              const prepare = binding.prepare;
              return runBounded(() => prepare(page));
            }),
          ),
        ]);
      } finally {
        if (!prefetched) await early.abandon();
      }
      const images =
        media && "displayImages" in media ? media.displayImages : undefined;
      const activeDateRanges = allDateRanges.filter(({ key }) =>
        wantedSet.has(key),
      );
      const activeDirectEntries = directSchemaEntries.filter(([key]) =>
        wantedSet.has(key),
      );
      const requiredProjectionKeys = projection.filter(
        (key) => key !== "displayImages" && !optionalSchemaKeys.has(key),
      );
      const scoredEntity = isScored(entity);
      const wantId = wantedSet.has("id");
      const mapped: Array<{ id: string; value: ListReadRow }> = [];
      for (const { row, source, identity } of sources) {
        const parsedId = parseShortcodeFor(entity, identity.shortcode);
        const result: ListReadRow = {
          id: wantId ? schema.shape.id.parse(parsedId) : parsedId,
        };
        if (activeDateRanges.length > 0) {
          const ranges = projectDateRanges(source, activeDateRanges);
          for (const { key } of activeDateRanges)
            result[key] = schema.shape[key].parse(ranges[key]);
        }
        for (const [key, validator, isOptional] of activeDirectEntries) {
          if (!Object.hasOwn(source, key)) continue;
          const rawValue = source[key];
          if (rawValue === undefined && !isOptional)
            throw new Error(`Requested record field was not loaded: ${key}`);
          result[key] = validator.parse(rawValue);
        }
        applyActiveReferences(result, source, activeReferences, links);
        const quality = scoredEntity
          ? qualities?.get(parseEntityId(entity, identity.id))
          : undefined;
        if (qualities)
          result.dataQuality = schema.shape.dataQuality.parse(quality);
        const valueContext: ListReadValueContext = {
          projection,
          context,
          quality,
          displayImages: images
            ? (images.get(entityRefKey(entity, identity.id)) ?? [])
            : undefined,
        };
        for (const { binding, requiredSet, wantedKeys } of admittedMeta) {
          const rawOut = binding.value(row, page, valueContext);
          const resolvedOut = isPromiseLike(rawOut) ? await rawOut : rawOut;
          const value = isPlainRecord(resolvedOut)
            ? resolvedOut
            : sourceRecord.parse(resolvedOut);
          for (const key of binding.keys) {
            if (
              !Object.hasOwn(value, key) ||
              (value[key] === undefined && requiredSet.has(key))
            )
              throw new Error(`Requested record field was not loaded: ${key}`);
          }
          const parsed = binding.schema.parse(value);
          for (const { key, sameValidator, validator } of wantedKeys)
            result[key] = sameValidator
              ? parsed[key]
              : validator.parse(parsed[key]);
        }
        attachDisplayImages(result, images, identity.id, wantedSet);
        attachDisplayCover(result, media, identity.id, wantedSet);
        // Required requested outputs must exist before any schema defaults run.
        for (const key of requiredProjectionKeys)
          if (!Object.hasOwn(result, key) || result[key] === undefined)
            throw new Error(`Requested record field was not loaded: ${key}`);
        mapped.push({ id: identity.id, value: result });
      }
      return finalizeMediaRows(db, mapped, projection, wantedSet, media);
    },
  };
}
