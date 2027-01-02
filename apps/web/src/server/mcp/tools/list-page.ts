import { createHash } from "node:crypto";

import { mcpRowSelectionFields } from "@cubby/schemas/mcp-detail";
import { MAX_PAGE_SIZE } from "@cubby/schemas/pagination";
import { z } from "zod";

import type { McpPageSpec } from "~/contracts/mcp-define";
import { decodeBase64UrlText, encodeBase64Url } from "~/lib/base64";
import { canonicalJson } from "~/server/lib/canonical-json";
import { jsonWire } from "~/server/lib/json-wire";
import {
  isSelectableRow,
  type ReadSelection,
  rowSelection,
  selectRow,
} from "~/server/mcp/entity-field-selection";

/**
 * One read contract for every paged MCP read: `cursor` (opaque) and
 * `pageSize` in; `pageSize`, `nextCursor`, `totalCount?` and `truncated?`
 * out. Member contracts keep their own paging (pageIndex/pageSize,
 * offset/limit, a keyset or numeric cursor, or a first-N limit); the adapter
 * reads it from the member's input fields and translates once. A cursor holds
 * an absolute row offset, or a member keyset cursor plus the rows of that
 * member page already returned, so a page the size cap cut resumes at its
 * next row.
 */

/** A page's serialized response stays under this; a longer page ends early with `truncated`. */
const MCP_PAGE_MAX_BYTES = 100_000;

const outputObject = z.looseObject({});
/** A member's arguments or result object, read only through schemas here. */
type Fields = z.output<typeof outputObject>;
/** A member result, before its page is cut. */
type MemberResult = z.output<z.ZodType>;

type MemberPaging =
  | { kind: "pages"; nested: boolean }
  | { kind: "offset"; key: "offset" | "cursor" }
  | { kind: "keyset" }
  | { kind: "first" };

/** Member paging inputs; none is published. */
const MEMBER_PAGE_KEYS = new Set([
  "pagination",
  "pageIndex",
  "pageSize",
  "offset",
  "limit",
  "cursor",
  "page",
]);
/** Member continuation outputs, replaced by the published page fields. */
const MEMBER_NEXT_KEYS = new Set([
  "nextCursor",
  "next",
  "nextOffset",
  "totalCount",
  "truncated",
]);
const MEMBER_META_KEYS = new Set([
  "pageIndex",
  "pageSize",
  "totalCount",
  "hasNextPage",
]);

const position = z.strictObject({
  o: z.number().int().nonnegative(),
  c: z.string().min(1).optional(),
  /** Fit window from a byte-truncated page so the next `pages` fetch avoids re-reading from offset 0. */
  w: z.number().int().positive().optional(),
  /** The issuing read's query, so a cursor cannot continue another read. */
  q: z.string().min(1).optional(),
});
type Position = z.output<typeof position>;

const encodeCursor = (at: Position) => encodeBase64Url(JSON.stringify(at));
function decodeCursor(cursor: string): Position | null {
  try {
    const parsed = position.safeParse(JSON.parse(decodeBase64UrlText(cursor)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Inputs a cursor does not pin: paging itself, row selection, and opt-in totals. */
const UNPINNED_KEYS = new Set([
  "cursor",
  "pageSize",
  "fields",
  "resultDetail",
  "includeTotals",
]);

/** A short digest of a read's filters, sort and scope, as parsed. */
function queryOf(input: unknown): string {
  const fields = outputObject.safeParse(input).data ?? {};
  const pinned = z
    .json()
    .parse(
      jsonWire(
        Object.fromEntries(
          Object.entries(fields).filter(([key]) => !UNPINNED_KEYS.has(key)),
        ),
      ),
    );
  return createHash("sha256")
    .update(canonicalJson(pinned))
    .digest("base64url")
    .slice(0, 16);
}

/** Always refuses: the cursor belongs to a read with other inputs. */
const foreignCursor = z.object({
  cursor: z.custom<never>(
    () => false,
    "This cursor continues a read with other filters, sort or scope; omit cursor to start this read at page 1",
  ),
});

const cursorField = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (cursor) => decodeCursor(cursor) !== null,
    "Not a cursor this server issued; pass the previous page's nextCursor unchanged",
  )
  .optional()
  .describe("The previous page's nextCursor; omit for page 1.");

const pageOutputFields = {
  pageSize: z.number().int().nonnegative(),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass as `cursor` for the next page; null on the last page."),
  totalCount: z.number().int().nonnegative().optional(),
  truncated: z
    .boolean()
    .optional()
    .describe(
      "The page is incomplete: it ended early under the response size cap (continue with nextCursor), or the read capped what it returns.",
    ),
};

/** Peel wrappers that leave a field's value shape unchanged. */
function peel(schema: z.core.$ZodType): z.core.$ZodType {
  return schema instanceof z.ZodOptional ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodNullable
    ? peel(schema.def.innerType)
    : schema;
}

/** How a member pages, read from its input fields, and its page-size field. */
function memberPaging(fields: Readonly<Record<string, z.core.$ZodType>>) {
  const nested = fields.pagination && peel(fields.pagination);
  if (
    nested instanceof z.ZodObject &&
    nested.shape.pageIndex &&
    nested.shape.pageSize
  )
    return {
      paging: { kind: "pages", nested: true } satisfies MemberPaging,
      size: nested.shape.pageSize,
    };
  if (fields.pageIndex && fields.pageSize)
    return {
      paging: { kind: "pages", nested: false } satisfies MemberPaging,
      size: fields.pageSize,
    };
  if (!fields.limit) return null;
  const cursor = fields.cursor && peel(fields.cursor);
  const paging: MemberPaging =
    cursor instanceof z.ZodString
      ? { kind: "keyset" }
      : fields.offset
        ? { kind: "offset", key: "offset" }
        : cursor instanceof z.ZodNumber
          ? { kind: "offset", key: "cursor" }
          : { kind: "first" };
  return { paging, size: fields.limit };
}

/** The member's page-size bounds and fallback. */
function pageSizeField(
  name: string,
  size: z.core.$ZodType,
  paging: MemberPaging,
) {
  const number = peel(size);
  if (!(number instanceof z.ZodNumber))
    throw new Error(`MCP action ${name}: its page size is not a number`);
  const lowest = Math.max(0, number.minValue ?? 0);
  const min = number.safeParse(lowest).success ? lowest : lowest + 1;
  const max = Math.min(number.maxValue ?? MAX_PAGE_SIZE, MAX_PAGE_SIZE);
  const fallback =
    size instanceof z.ZodDefault
      ? z.number().parse(size.def.defaultValue)
      : undefined;
  // Only an offset member needs no size to place its next page.
  if (fallback === undefined && paging.kind !== "offset")
    throw new Error(`MCP action ${name}: its page size needs a default`);
  const integer = z.number().int().min(min).max(max);
  const described =
    z.globalRegistry.get(number)?.description ??
    z.globalRegistry.get(size)?.description;
  const field = described ? integer.describe(described) : integer;
  return { field, max, fallback };
}

const objectOptions = (schema: z.core.$ZodType): z.ZodObject[] =>
  schema instanceof z.ZodObject
    ? [schema]
    : schema instanceof z.ZodUnion
      ? schema.options.flatMap(objectOptions)
      : [];

const union = (options: z.ZodType[]): z.ZodType =>
  options.length === 1
    ? options[0]!
    : z.union([options[0]!, options[1]!, ...options.slice(2)]);

/** The member input with its paging replaced by the published fields. */
function publishedInput(
  schema: z.core.$ZodType,
  fields: Readonly<Record<string, z.core.$ZodType>>,
): z.ZodType {
  if (schema instanceof z.ZodUnion)
    return union(
      schema.options.map((option) => publishedInput(option, fields)),
    );
  if (!(schema instanceof z.ZodObject)) throw new Error("Unpageable input");
  return z.object({
    ...Object.fromEntries(
      Object.entries(schema.shape).filter(
        ([key]) => !MEMBER_PAGE_KEYS.has(key),
      ),
    ),
    ...fields,
  });
}

const selectables = new WeakMap<z.core.$ZodType, z.ZodType>();
/**
 * A row schema with every object key optional, recursively: what a `fields`
 * or compact selection of a published row can still satisfy.
 */
function selectable(schema: z.core.$ZodType): z.ZodType {
  const cached = selectables.get(schema);
  if (cached) return cached;
  let result: z.ZodType;
  if (schema instanceof z.ZodObject)
    result = z.object(
      Object.fromEntries(
        Object.entries(schema.shape).map(([key, value]) => [
          key,
          selectable(value).optional(),
        ]),
      ),
    );
  else if (schema instanceof z.ZodArray)
    result = z.array(selectable(schema.def.element));
  else if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault)
    result = selectable(schema.def.innerType).optional();
  else if (schema instanceof z.ZodNullable)
    result = selectable(schema.def.innerType).nullable();
  else if (schema instanceof z.ZodUnion)
    result = union(schema.options.map(selectable));
  else if (schema instanceof z.ZodIntersection)
    result = z.intersection(
      selectable(schema.def.left),
      selectable(schema.def.right),
    );
  else if (schema instanceof z.ZodRecord)
    result = z.partialRecord(
      schema.def.keyType,
      selectable(schema.def.valueType),
    );
  else if (schema instanceof z.ZodLazy) {
    const lazy = schema;
    result = z.lazy(() => selectable(lazy.def.getter()));
  } else if (schema instanceof z.ZodType) result = schema;
  else throw new Error("Unsupported row schema");
  const description = z.globalRegistry.get(schema)?.description;
  if (description && result !== schema) result = result.describe(description);
  selectables.set(schema, result);
  return result;
}

const metas = new WeakMap<z.core.$ZodType, z.ZodType | null>();
/** A member's page meta without the fields the published page fields replace. */
function pagedMeta(schema: z.core.$ZodType): z.ZodType | null {
  const cached = metas.get(schema);
  if (cached !== undefined) return cached;
  const inner = peel(schema);
  let result: z.ZodType | null = null;
  if (inner instanceof z.ZodObject) {
    const rest = Object.entries(inner.shape).filter(
      ([key]) => !MEMBER_META_KEYS.has(key),
    );
    if (rest.length > 0) {
      const id = z.globalRegistry.get(inner)?.id;
      const rebuilt = z.object(Object.fromEntries(rest));
      const meta = id ? rebuilt.meta({ id: `Mcp${id}` }) : rebuilt;
      // A page whose remaining meta is all absent drops `meta` entirely.
      const omittable =
        schema instanceof z.ZodOptional ||
        rest.every(([, field]) => field instanceof z.ZodOptional);
      result = omittable ? meta.optional() : meta;
    }
  } else if (schema instanceof z.ZodType) result = schema;
  metas.set(schema, result);
  return result;
}

/** The row schemas an output publishes in its `items` array (or union of arrays). */
function rowsOf(schema: z.ZodObject, items: string): z.core.$ZodType[] {
  const field = schema.shape[items];
  const rows = field && peel(field);
  if (rows instanceof z.ZodArray) return [rows.def.element];
  if (
    rows instanceof z.ZodUnion &&
    rows.options.every((option) => option instanceof z.ZodArray)
  )
    return rows.options.map((option) => option.def.element);
  return [];
}

const rowUnion = (rows: z.core.$ZodType[]) =>
  union(rows.flatMap((row) => (row instanceof z.ZodType ? [row] : [])));

/** The member output with its continuation replaced by the published page fields. */
function publishedOutput(
  schema: z.core.$ZodType,
  items: string,
  projects: boolean,
): z.ZodType {
  if (schema instanceof z.ZodUnion)
    return union(
      schema.options.map((option) => publishedOutput(option, items, projects)),
    );
  if (!(schema instanceof z.ZodObject))
    return schema instanceof z.ZodType ? schema : z.unknown();
  const rows = rowsOf(schema, items);
  if (rows.length === 0) return schema;
  const published: Record<string, z.core.$ZodType> = {};
  for (const [key, value] of Object.entries(schema.shape)) {
    if (MEMBER_NEXT_KEYS.has(key)) continue;
    if (key === "meta") {
      const meta = pagedMeta(value);
      if (meta) published.meta = meta;
      continue;
    }
    published[key] =
      key === items && projects
        ? (() => {
            const array = z.array(selectable(rowUnion(rows)));
            return value instanceof z.ZodOptional ? array.optional() : array;
          })()
        : value;
  }
  const object = z.object({ ...published, ...pageOutputFields });
  const catchall = schema.def.catchall;
  return catchall ? object.catchall(catchall) : object;
}

const numberOf = (value: unknown) =>
  typeof value === "number" ? value : undefined;
const metaOf = (output: Fields) => outputObject.safeParse(output.meta).data;
const totalOf = (output: Fields) =>
  numberOf(output.totalCount) ?? numberOf(metaOf(output)?.totalCount);

/**
 * Choose a `pageSize` for `pages`-based members (`pageIndex`, `pageSize`) so
 * reaching `offset` minimizes discarded rows while supplying at least `target`
 * usable rows. Avoids O(N^2) re-fetches of page 0 after a byte-truncated page.
 */
function alignedPageWindow(offset: number, target: number, max: number) {
  if (target <= 0) return { pageIndex: 0, pageSize: 0, skip: 0 };
  const clampedTarget = Math.min(target, max);
  if (offset === 0 || offset % clampedTarget === 0) {
    return {
      pageIndex: Math.floor(offset / clampedTarget),
      pageSize: clampedTarget,
      skip: 0,
    };
  }
  const upper = Math.min(max, Math.max(clampedTarget * 2, clampedTarget + 16));
  let bestSize = clampedTarget;
  let bestSkip = offset % clampedTarget;
  let bestUsable = bestSize - bestSkip;
  for (let candidate = clampedTarget; candidate <= upper; candidate++) {
    const skip = offset % candidate;
    const usable = candidate - skip;
    if (usable < clampedTarget) continue;
    if (
      bestUsable < clampedTarget ||
      skip < bestSkip ||
      (skip === bestSkip && candidate < bestSize)
    ) {
      bestSize = candidate;
      bestSkip = skip;
      bestUsable = usable;
      if (skip === 0) break;
    }
  }
  return {
    pageIndex: Math.floor(offset / bestSize),
    pageSize: bestSize,
    skip: bestSkip,
  };
}

/** One member call for the page at `at`, and which of its rows the page starts at. */
function memberRequest(
  paging: MemberPaging,
  at: Position,
  size: number | undefined,
  max: number,
) {
  switch (paging.kind) {
    case "pages": {
      const requested = size ?? 0;
      const page = alignedPageWindow(at.o, requested, max);
      return {
        args: paging.nested
          ? {
              pagination: {
                pageIndex: page.pageIndex,
                pageSize: page.pageSize,
              },
            }
          : { pageIndex: page.pageIndex, pageSize: page.pageSize },
        skip: page.skip,
        limit: page.pageSize,
      };
    }
    case "offset":
      return {
        args: { [paging.key]: at.o, limit: size },
        skip: 0,
        limit: size,
      };
    case "keyset":
    case "first": {
      const limit = Math.min(at.o + (size ?? 0), max);
      return {
        args:
          paging.kind === "keyset" && at.c
            ? { cursor: at.c, limit }
            : { limit },
        skip: at.o,
        limit,
      };
    }
  }
}

/** Where the page after a complete member page starts; `capped` when paging cannot reach more. */
function memberNext(
  paging: MemberPaging,
  linked: boolean,
  output: Fields,
  at: Position,
  fetched: number,
  shown: number,
  limit: number | undefined,
  max: number,
): Position | "capped" | null {
  // A page without rows cannot advance an offset, so it ends the read.
  if (fetched === 0 && paging.kind !== "keyset") return null;
  switch (paging.kind) {
    case "pages": {
      if (!limit) return null;
      const total = totalOf(output);
      const more =
        metaOf(output)?.hasNextPage === true ||
        (total !== undefined && at.o + shown < total);
      return more ? { o: at.o + shown } : null;
    }
    case "offset": {
      // Linked rows (graph nodes) come from per-branch pages, so only the
      // branches' own nextOffset says whether more exists.
      if (linked) {
        const more = Object.values(output).some(
          (value) =>
            Array.isArray(value) &&
            value.some(
              (branch) =>
                typeof outputObject.safeParse(branch).data?.nextOffset ===
                "number",
            ),
        );
        return more && limit ? { o: at.o + limit } : null;
      }
      const next =
        output.nextOffset === undefined ? output.nextCursor : output.nextOffset;
      if (typeof next === "number") return { o: next };
      if (next === null) return null;
      const total = totalOf(output);
      if (total !== undefined)
        return at.o + fetched < total ? { o: at.o + fetched } : null;
      // One offset shared by several branches, each reporting its own next.
      const branched = Object.values(output).some(
        (value) =>
          Array.isArray(value) &&
          value.some(
            (branch) =>
              typeof outputObject.safeParse(branch).data?.nextOffset ===
              "number",
          ),
      );
      if (branched && limit) return { o: at.o + limit };
      return limit !== undefined && fetched >= limit
        ? { o: at.o + fetched }
        : null;
    }
    case "keyset": {
      const next = output.nextCursor ?? output.next;
      return typeof next === "string" && next.length > 0
        ? { c: next, o: 0 }
        : null;
    }
    case "first": {
      const more =
        output.truncated === true || (limit !== undefined && fetched >= limit);
      if (!more) return null;
      return limit !== undefined && limit < max
        ? { o: at.o + shown }
        : "capped";
    }
  }
}

const scalar = (schema: z.core.$ZodType): boolean => {
  const inner = peel(schema);
  return (
    inner instanceof z.ZodString ||
    inner instanceof z.ZodEnum ||
    inner instanceof z.ZodLiteral ||
    inner instanceof z.ZodNumber ||
    (inner instanceof z.ZodUnion && inner.options.every(scalar))
  );
};

/** A list of scalars that also takes one value, under the field's own wrappers. */
function oneOrMany(field: z.core.$ZodType): z.ZodType | null {
  const widened = oneOrManyUnder(field);
  const description = z.globalRegistry.get(field)?.description;
  return widened && description ? widened.describe(description) : widened;
}

function oneOrManyUnder(field: z.core.$ZodType): z.ZodType | null {
  if (field instanceof z.ZodOptional)
    return oneOrMany(field.def.innerType)?.optional() ?? null;
  if (field instanceof z.ZodNullable)
    return oneOrMany(field.def.innerType)?.nullable() ?? null;
  if (field instanceof z.ZodDefault)
    return (
      oneOrMany(field.def.innerType)?.default(field.def.defaultValue) ?? null
    );
  if (!(field instanceof z.ZodArray)) return null;
  const element = field.def.element;
  if (!(element instanceof z.ZodType) || !scalar(element)) return null;
  // The branch clones drop the field's description so it is published once.
  return z.union([element.clone(element.def), field.clone(field.def)]);
}

/**
 * Every read's top-level scalar lists (filters, `fields`) take one value or
 * several: published as `T | T[]`, and a single value is wrapped before any
 * schema parses it, so members keep their list inputs.
 */
export function oneOrManyLists(
  kind: "query" | "mutation",
  input: z.core.$ZodType,
) {
  type Branch = {
    original: z.ZodObject;
    widened: z.ZodObject;
    keys: ReadonlySet<string>;
  };
  const branches: Branch[] = [];
  const widen = (schema: z.core.$ZodType): z.core.$ZodType => {
    if (schema instanceof z.ZodUnion)
      return schema.clone(
        { ...schema.def, options: schema.def.options.map(widen) },
        { parent: true },
      );
    if (!(schema instanceof z.ZodObject)) return schema;
    const branchKeys = new Set<string>();
    const entries = Object.entries(schema.shape).map(([key, field]) => {
      const widened = oneOrMany(field);
      if (widened) branchKeys.add(key);
      return [key, widened ?? field] as const;
    });
    const widenedObject =
      branchKeys.size > 0
        ? schema.clone(
            { ...schema.def, shape: Object.fromEntries(entries) },
            { parent: true },
          )
        : schema;
    branches.push({
      original: schema,
      widened: widenedObject,
      keys: branchKeys,
    });
    return widenedObject;
  };
  const schema = kind === "query" ? widen(input) : input;
  const wrapKeys = (args: Fields, targetKeys: ReadonlySet<string>) =>
    targetKeys.size === 0
      ? args
      : Object.fromEntries(
          Object.entries(args).map(([key, value]) => [
            key,
            targetKeys.has(key) && value != null && !Array.isArray(value)
              ? [value]
              : value,
          ]),
        );
  return {
    schema,
    normalize: (args: Fields) => {
      if (branches.length === 0) return args;
      if (branches.length === 1) return wrapKeys(args, branches[0]!.keys);
      if (branches.some((branch) => branch.original.safeParse(args).success))
        return args;
      const matched = branches.find(
        (branch) => branch.widened.safeParse(args).success,
      );
      return matched ? wrapKeys(args, matched.keys) : args;
    },
  };
}

/**
 * Per-detail single-fetch cap for `pages`-backed reads so a caller passing
 * `pageSize: 500` with `resultDetail: "full"` or `"compact"` does not hydrate
 * hundreds of rows into Worker heap only to discard 95% under `MCP_PAGE_MAX_BYTES`.
 * When rows are small and fit under the byte budget, `read` fetches additional
 * bounded chunks up to the requested `pageSize`.
 */
const PAGES_CHUNK_CAP_FULL = 25;
const PAGES_CHUNK_CAP_COMPACT = 30;
const PAGES_CHUNK_CAP_SUMMARY = 200;
const MAX_ADAPTIVE_CHUNKS = 4;

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");
const bytes = (value: unknown) => utf8Bytes(JSON.stringify(value));

interface PagedRead {
  /** The published input: the member's, with `cursor`/`pageSize` for its paging. */
  readonly input: z.ZodType;
  readonly output: z.ZodType;
  /** Refuses, as invalid input, a cursor another read issued. */
  check(input: Fields): void;
  /**
   * Read one page: `input` is the published parse, `raw` the arguments it
   * came from. `fetch` runs the member on `raw` with the member's own paging
   * arguments in place of the published ones.
   */
  read(
    input: Fields,
    raw: Fields,
    fetch: (member: Fields) => Promise<MemberResult>,
  ): Promise<MemberResult>;
}

/**
 * The paged form of a read whose member input pages, or null. A member that
 * declares its own `fields` selection (the entity kernel) keeps it; every
 * other paged read gains the row selection of `mcpRowSelectionFields`.
 */
export function pagedRead(
  name: string,
  input: z.core.$ZodType,
  output: z.core.$ZodType,
  spec: McpPageSpec = {},
): PagedRead | null {
  const options = objectOptions(input);
  const detected = options
    .map((option) => memberPaging(option.shape))
    .find((paging) => paging !== null);
  if (!detected) return null;
  const { paging } = detected;
  const items = spec.items ?? "items";
  const size = pageSizeField(name, detected.size, paging);
  const defaultsToIdCount = name === "entity_read.list";
  const publishedSize = defaultsToIdCount
    ? size.field
        .optional()
        .describe(
          `${size.field.description ?? "Rows per page"}. Defaults to ${size.fallback}, or the number of requested filters.ids if larger. Follow nextCursor when page limits leave more matches.`,
        )
    : size.fallback === undefined
      ? size.field.optional()
      : size.field.default(size.fallback);
  const outputs = objectOptions(output);
  const rows = outputs.flatMap((option) => rowsOf(option, items));
  if (rows.length === 0)
    throw new Error(
      `MCP action ${name} pages its input, but its output has no \`${items}\` array; declare page.items`,
    );
  const row = rowUnion(rows);
  const selects = !options.some((option) => "fields" in option.shape);
  if (selects && options.some((option) => "resultDetail" in option.shape))
    throw new Error(`MCP action ${name} declares resultDetail without fields`);
  const detail = spec.fullRows ? "full" : "compact";
  const published = publishedInput(input, {
    cursor: cursorField,
    pageSize: publishedSize,
    ...(selects
      ? {
          ...mcpRowSelectionFields,
          resultDetail: mcpRowSelectionFields.resultDetail.def.innerType
            .default(detail)
            .describe(
              z.globalRegistry.get(mcpRowSelectionFields.resultDetail)
                ?.description ?? "",
            ),
        }
      : {}),
  });
  const request = z.looseObject({
    cursor: z.string().optional(),
    pageSize: z.number().optional(),
    fields: z.array(z.string()).optional(),
    resultDetail: z.string().optional(),
  });

  const selectOne = (value: unknown, selection: ReadSelection | null) =>
    selection && isSelectableRow(value)
      ? selectRow(value, row, selection)
      : value;

  /** Extract envelope fields outside `items` and pagination continuations. */
  const envelopeOf = (data: Fields): Fields => {
    const base: Fields = {};
    for (const [key, value] of Object.entries(data)) {
      if (MEMBER_NEXT_KEYS.has(key)) continue;
      if (key === "meta") {
        const meta = Object.fromEntries(
          Object.entries(outputObject.safeParse(value).data ?? {}).filter(
            ([field]) => !MEMBER_META_KEYS.has(field),
          ),
        );
        if (Object.keys(meta).length > 0) base.meta = meta;
        continue;
      }
      base[key] = value;
    }
    return base;
  };

  /**
   * Append projected rows into `target` until adding another row would exceed
   * `MCP_PAGE_MAX_BYTES` (keeping at least 1 row).
   */
  const appendWithinByteBudget = (
    target: unknown[],
    rows: readonly unknown[],
    selection: ReadSelection | null,
    emptyEnvelopeBytes: number,
    accBytes: number,
  ): { added: number; accBytes: number; byteCapped: boolean } => {
    let added = 0;
    let totalBytes = accBytes;
    for (const item of rows) {
      const projected = selectOne(item, selection);
      const rowBytes =
        utf8Bytes(JSON.stringify(projected)) + (target.length > 0 ? 1 : 0);
      if (
        target.length > 0 &&
        emptyEnvelopeBytes + totalBytes + rowBytes > MCP_PAGE_MAX_BYTES
      ) {
        return { added, accBytes: totalBytes, byteCapped: true };
      }
      target.push(projected);
      totalBytes += rowBytes;
      added += 1;
    }
    return { added, accBytes: totalBytes, byteCapped: false };
  };

  /** Shrink `rows` from the tail until the rendered truncated envelope fits. */
  const fitWithinByteBudget = <T>(
    rows: unknown[],
    renderTruncated: (count: number) => T,
  ): T => {
    let rendered = renderTruncated(rows.length);
    while (rows.length > 1 && bytes(rendered) > MCP_PAGE_MAX_BYTES) {
      rows.pop();
      rendered = renderTruncated(rows.length);
    }
    return rendered;
  };

  /** One page of a member result: rows, continuation, and whether it fits. */
  const pageOf = (
    result: MemberResult,
    at: Position,
    pageSize: number | undefined,
    call: ReturnType<typeof memberRequest>,
    selection: ReadSelection | null,
    query: string,
  ) => {
    const parsed = outputObject.safeParse(result);
    const all = parsed.data?.[items];
    if (!parsed.data || !Array.isArray(all))
      return {
        fits: true,
        incomplete: false,
        value: result,
      };
    const data = parsed.data;
    // Linked rows reference each other, so their page is the member's whole result.
    const available = spec.refetch
      ? all
      : all.slice(
          call.skip,
          pageSize === undefined ? undefined : call.skip + pageSize,
        );
    const next = memberNext(
      paging,
      spec.refetch === true,
      data,
      at,
      all.length,
      available.length,
      call.limit,
      size.max,
    );
    const total = totalOf(data);
    const incomplete = data.truncated === true || next === "capped";
    const base = envelopeOf(data);
    const render = (
      rowsOut: unknown[],
      cursor: Position | null,
      truncated: boolean,
    ) => ({
      ...base,
      [items]: rowsOut,
      pageSize: pageSize ?? available.length,
      nextCursor: cursor ? encodeCursor({ ...cursor, q: query }) : null,
      ...(total === undefined ? {} : { totalCount: total }),
      ...(truncated ? { truncated: true } : {}),
    });

    if (spec.refetch) {
      const selected = selection
        ? available.map((value) => selectOne(value, selection))
        : available;
      const complete = render(
        selected,
        next === "capped" ? null : next,
        incomplete,
      );
      const fits =
        bytes(complete) <= MCP_PAGE_MAX_BYTES || selected.length <= 1;
      return {
        fits,
        incomplete,
        value: complete,
      };
    }

    const after = (count: number): Position =>
      paging.kind === "keyset" && at.c
        ? { c: at.c, o: at.o + count }
        : paging.kind === "pages"
          ? { o: at.o + count, w: count }
          : { o: at.o + count };

    // Incrementally select and measure against the non-truncated complete
    // envelope first so pages that fit without a continuation cursor are never
    // cut prematurely; exact byte fit is verified below before returning.
    const emptyCompleteBytes = bytes(
      render([], next === "capped" ? null : next, incomplete),
    );
    const selected: unknown[] = [];
    const { byteCapped } = appendWithinByteBudget(
      selected,
      available,
      selection,
      emptyCompleteBytes,
      0,
    );

    if (!byteCapped) {
      const complete = render(
        selected,
        next === "capped" ? null : next,
        incomplete,
      );
      if (bytes(complete) <= MCP_PAGE_MAX_BYTES || selected.length <= 1) {
        return {
          fits: true,
          incomplete,
          value: complete,
        };
      }
    }

    // Confirm exact byte fit for the truncated envelope (cursor length can vary
    // by a few bytes from the placeholder estimate above); keep at least 1 row.
    return {
      fits: true,
      incomplete: true,
      value: fitWithinByteBudget(selected, (count) =>
        render(selected, after(count), true),
      ),
    };
  };

  /**
   * Adaptive chunked reader for `pages`-backed endpoints (`entity_read.list`)
   * when the caller asks for more rows than `detailCap` (e.g. `pageSize: 500`):
   * reads small chunks until either `requested` rows or the 100 KB byte cap is
   * reached, preventing 500-row hydration OOMs while keeping small-row pages full.
   */
  const readChunkedPages = async (
    at: Position,
    requested: number,
    initialWindow: number,
    detailCap: number,
    selection: ReadSelection | null,
    query: string | undefined,
    callMember: (
      call: ReturnType<typeof memberRequest>,
      chunk?: number,
    ) => Promise<unknown>,
  ) => {
    const chunkCap = Math.min(size.max, detailCap);
    const cursorWidth = (count: number) =>
      Math.min(chunkCap, Math.max(1, count));
    let offset = at.o;
    let remaining = requested;
    let windowSize = Math.min(initialWindow, chunkCap);
    let base: Fields | null = null;
    let total: number | undefined;
    let incomplete = false;
    let more = false;
    let emptyFinalBytes = 0;
    let accBytes = 0;
    const collected: unknown[] = [];
    let byteCapped = false;

    for (let chunk = 0; chunk < MAX_ADAPTIVE_CHUNKS && remaining > 0; chunk++) {
      const call = memberRequest(
        paging,
        { ...at, o: offset },
        Math.min(remaining, windowSize),
        chunkCap,
      );
      const result = await callMember(call, chunk);
      const parsed = outputObject.safeParse(result);
      const all = parsed.data?.[items];
      if (!parsed.data || !Array.isArray(all)) return result;
      const data = parsed.data;
      if (base === null) {
        base = envelopeOf(data);
        total = totalOf(data);
        emptyFinalBytes = bytes({
          ...base,
          [items]: [],
          pageSize: requested,
          nextCursor: null,
          ...(total === undefined ? {} : { totalCount: total }),
        });
      }
      const available = all.slice(
        call.skip,
        call.skip + Math.min(remaining, windowSize),
      );
      const chunkBudget = appendWithinByteBudget(
        collected,
        available,
        selection,
        emptyFinalBytes,
        accBytes,
      );
      const added = chunkBudget.added;
      accBytes = chunkBudget.accBytes;
      byteCapped = chunkBudget.byteCapped;
      offset += added;
      remaining -= added;
      const next = memberNext(
        paging,
        false,
        data,
        { o: offset - added },
        all.length,
        available.length,
        call.limit,
        size.max,
      );
      incomplete = incomplete || data.truncated === true || next === "capped";
      more =
        (next !== null && next !== "capped") ||
        call.skip + available.length < all.length;
      if (byteCapped || !more || added === 0) break;
      const remainingBytes = MCP_PAGE_MAX_BYTES - emptyFinalBytes - accBytes;
      if (remainingBytes <= 0) {
        byteCapped = true;
        break;
      }
      const avgRowBytes = Math.max(1, accBytes / collected.length);
      const estimatedFit = Math.floor(remainingBytes / avgRowBytes);
      // Never stop early on an average-row heuristic when budget remains: a
      // single large row can be followed by smaller rows that still fit.
      windowSize = Math.min(
        remaining,
        chunkCap,
        Math.max(Math.min(remaining, chunkCap, 8), estimatedFit),
      );
    }

    const renderCollected = (truncated: boolean, nextPos: Position | null) => ({
      ...base,
      [items]: collected,
      pageSize: requested,
      nextCursor: nextPos ? encodeCursor({ ...nextPos, q: query }) : null,
      ...(total === undefined ? {} : { totalCount: total }),
      ...(truncated ? { truncated: true } : {}),
    });
    const truncated = byteCapped || incomplete || (more && remaining > 0);
    const nextPos: Position | null =
      more || byteCapped
        ? { o: offset, w: cursorWidth(collected.length) }
        : null;
    const candidate = renderCollected(truncated, nextPos);
    if (bytes(candidate) <= MCP_PAGE_MAX_BYTES || collected.length <= 1) {
      return candidate;
    }
    return fitWithinByteBudget(collected, (count) =>
      renderCollected(true, {
        o: at.o + count,
        w: cursorWidth(count),
      }),
    );
  };

  return {
    input: published,
    output: publishedOutput(output, items, selects),
    check: (input) => {
      const { cursor } = input;
      const at = typeof cursor === "string" ? decodeCursor(cursor) : null;
      // Parsed, not constructed: only a thrown parse error is an Error.
      if (at?.q && at.q !== queryOf(input)) foreignCursor.parse({ cursor });
    },
    read: async (input, raw, fetch) => {
      const { cursor, pageSize, fields, resultDetail } = request.parse(input);
      const member: Fields = Object.fromEntries(
        Object.entries(raw).filter(
          ([key]) =>
            key !== "cursor" &&
            key !== "pageSize" &&
            !(selects && (key === "fields" || key === "resultDetail")),
        ),
      );
      const at = cursor === undefined ? { o: 0 } : decodeCursor(cursor);
      // The published schema refuses an undecodable cursor first.
      if (!at) throw new Error(`${name}: undecodable cursor`);
      const query = queryOf(input);
      const effectiveDetail =
        resultDetail === "full" ||
        resultDetail === "compact" ||
        resultDetail === "summary"
          ? resultDetail
          : detail;
      const selection = selects
        ? rowSelection(name, row, {
            fields,
            resultDetail:
              resultDetail === "full" || resultDetail === "compact"
                ? resultDetail
                : detail,
          })
        : null;
      const ids = defaultsToIdCount
        ? outputObject.safeParse(input.filters).data?.ids
        : undefined;
      const requested =
        pageSize ??
        (Array.isArray(ids)
          ? Math.min(size.max, Math.max(size.fallback ?? 0, ids.length))
          : size.fallback);
      const callMember = (call: ReturnType<typeof memberRequest>, chunk = 0) =>
        fetch(
          Object.fromEntries(
            Object.entries({
              ...member,
              ...call.args,
              // Chunked reads only capture envelope totals from chunk 0; skip on later chunks.
              ...(chunk > 0 && "includeTotals" in member
                ? { includeTotals: false }
                : {}),
            }).filter(([, value]) => value !== undefined),
          ),
        );

      const hasGroupBy =
        Array.isArray(input.groupBy) && input.groupBy.length > 0;
      const detailCap =
        effectiveDetail === "full"
          ? PAGES_CHUNK_CAP_FULL
          : effectiveDetail === "summary" && !fields
            ? PAGES_CHUNK_CAP_SUMMARY
            : PAGES_CHUNK_CAP_COMPACT;
      if (
        paging.kind === "pages" &&
        !spec.refetch &&
        !hasGroupBy &&
        requested !== undefined &&
        requested > 0
      ) {
        const initialWindow = Math.min(
          requested,
          size.max,
          at.w ?? detailCap,
          detailCap,
        );
        return readChunkedPages(
          at,
          requested,
          initialWindow,
          detailCap,
          selection,
          query,
          callMember,
        );
      }

      let current = requested;
      for (;;) {
        const call = memberRequest(paging, at, current, size.max);
        const page = pageOf(
          await callMember(call),
          at,
          current,
          call,
          selection,
          query,
        );
        // A refetching read halves an oversized or member-capped page.
        if (
          !spec.refetch ||
          (page.fits && !page.incomplete) ||
          current === undefined ||
          current <= 1
        )
          return page.value;
        current = Math.max(1, Math.floor(current / 2));
      }
    },
  };
}
