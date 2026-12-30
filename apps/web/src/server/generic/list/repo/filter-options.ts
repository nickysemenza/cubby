import { entityRefKey } from "@cubby/schemas/entity";
import { type ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type {
  FilterOptionKind,
  FilterOptionsInput,
  FilterOptionsOut,
} from "@cubby/schemas/filter-options";
import { encodeFilterLiteral } from "@cubby/schemas/filter-sentinel-fields";
import { type LocationId, parseEntityId } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import {
  getTableColumns,
  type AnyColumn,
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database } from "~/server/db";
import { stockOnly } from "~/server/db/computed/inventory-placement";
import { nonEmptyTextValuesSql } from "~/server/db/computed/text-whitespace";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { formatSearchTerm } from "~/server/db/helpers/query";
import {
  ingredient,
  inventoryEntry,
  location,
  product,
} from "~/server/db/schema";
import { loadLocationTreeHooks } from "~/server/entity-kernel/plugins";
import { resolveEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";
import type { loadKernelScaffold as loadKernelScaffoldType } from "~/server/entity-kernel/scaffolds";
import { loadKernelScaffold } from "~/server/entity-kernel/scaffolds";
import { loadRelatedOptions } from "~/server/generic/entity-links/repo/related-view";
import type { EntityListScaffold } from "~/server/generic/list/repo/list";
import {
  SHORTCODE_TABLE,
  type ShortcodeTable,
} from "~/server/generic/shortcode/repo/shortcode-utils";

type DbClient = ReturnType<typeof getDb>;

type OptionRow = {
  id: string;
  label: string;
  detail?: string | null;
};

/**
 * What a `decorate` post-pass gets: the option plus the internal row id its
 * spec asked for. Only `locationWithInventory` decorates, so the id is a
 * `LocationId` — the same brand `spec.internalId` (`location.id`) carries.
 */
type DecorableRow = OptionRow & { internalId: LocationId };

type OptionDetailParts = NonNullable<
  EntityListScaffold["optionDetail"]
>["entity"];

/** The declared detail parts as one text array, in declaration order. */
const detailSql = (parts: OptionDetailParts): SQL =>
  parts?.length
    ? sql`ARRAY[${sql.join(
        parts.map((part) => sql`(${part.value})::text`),
        sql`, `,
      )}]`
    : sql`NULL::text[]`;

const detailValues = z.array(z.string().nullable()).nullable();

/** One row's detail parts, non-empty values joined with " · ". */
const detailOf = (parts: OptionDetailParts, selected: unknown): string | null =>
  (detailValues.parse(selected) ?? [])
    .map((value, index) => {
      const format = parts?.[index]?.format;
      return value && format ? format(value) : value;
    })
    .filter(Boolean)
    .join(" · ") || null;

/**
 * How one dropdown roster is read. Every kind is the same query — scan a table,
 * project a shortcode/name pair, filter by search or by the already-selected
 * ids, order by name — so a kind only declares what actually differs.
 */
type FilterOptionSpec = {
  /** Scanned table; its soft-delete guard is always applied. */
  from: PgTable & { deletedAt?: AnyColumn };
  /** Public shortcode: the option id, and the column `selectedIds` matches. */
  id: PgColumn;
  /** Searched, and the primary ordering column. */
  label: SQL;
  detail?: OptionDetailParts;
  /** Set when a join can multiply rows, so the roster stays one row per option. */
  distinct?: boolean;
  joins?: readonly { table: PgTable; on: SQL | undefined }[];
  /** Extra narrowing that needs a query builder (an EXISTS subquery). */
  where?: (dbClient: DbClient) => SQL;
  /** Selected alongside the option purely so `decorate` can key on it. */
  internalId?: PgColumn;
  /** Post-pass for detail that a single query cannot produce. */
  decorate?: (db: Database, rows: DecorableRow[]) => Promise<OptionRow[]>;
};

const optionSpec = async (
  kind: FilterOptionKind,
  loadScaffold: typeof loadKernelScaffoldType,
): Promise<FilterOptionSpec> => {
  const entity =
    kind === "ingredientWithProduct"
      ? "ingredient"
      : kind === "locationIdentityProduct"
        ? "product"
        : kind === "locationWithInventory"
          ? "location"
          : kind;
  const table: ShortcodeTable = SHORTCODE_TABLE[entity];
  const scaffold = await loadScaffold(entity);
  const label = scaffold?.title() ?? sql`${table.shortcode}`;
  const base = {
    from: table,
    id: table.shortcode,
    label,
    // Only the entity's own roster shows its declared detail; derived kinds
    // (`locationIdentityProduct`, ...) keep their own shape.
    ...(kind === entity ? { detail: scaffold?.optionDetail?.kind } : {}),
  };
  if (kind === "ingredientWithProduct")
    return {
      ...base,
      where: (dbClient) =>
        exists(
          dbClient
            .select({ id: product.id })
            .from(product)
            .where(
              and(eq(product.ingredientId, ingredient.id), notDeleted(product)),
            ),
        ),
    };
  if (kind === "locationIdentityProduct")
    return {
      ...base,
      from: location,
      distinct: true,
      joins: [
        {
          table: product,
          on: and(eq(product.id, location.productId), notDeleted(product)),
        },
      ],
    };
  if (kind === "locationWithInventory")
    return {
      ...base,
      distinct: true,
      internalId: location.id,
      joins: [
        {
          table: inventoryEntry,
          on: and(
            eq(inventoryEntry.locationId, location.id),
            notDeleted(inventoryEntry),
            stockOnly(),
          ),
        },
        {
          table: product,
          on: and(
            eq(product.id, inventoryEntry.productId),
            notDeleted(product),
          ),
        },
      ],
      decorate: async (db, rows) => {
        const { loadLocationAncestors } = await loadLocationTreeHooks();
        const ancestors = await loadLocationAncestors(
          db,
          rows.map((row) => row.internalId),
        );
        return rows.map((row) => ({
          ...row,
          detail:
            ancestors
              .get(row.internalId)
              ?.map((ancestor) => ancestor.name)
              .join(" › ") || undefined,
        }));
      },
    };
  return base;
};

const optionQueryRowSchema = z.object({
  id: z.string(),
  label: z.string(),
  detail: z.string().nullable().optional(),
  internalId: z.string().optional(),
});
type OptionQueryRow = z.output<typeof optionQueryRowSchema>;

const parseOptionQueryRow = <Row>(row: Row): OptionQueryRow =>
  optionQueryRowSchema.parse(row);

const toOptionRow = (row: OptionQueryRow): OptionRow => ({
  id: row.id,
  label: row.label,
  detail: row.detail ?? null,
});

/**
 * Minimal option rows for high-cardinality list filters. This deliberately
 * bypasses entity mappers: a dropdown never needs images, relation hydration,
 * pricing, counts, or data-quality enrichment.
 */
/** A pasted shortcode finds its record even when the label never contains it. */
const matchesLabelOrCode = (
  label: AnyColumn | SQL,
  code: AnyColumn,
  search: string,
): SQL | undefined => {
  const byLabel = formatSearchTerm(label, search);
  return byLabel && or(byLabel, formatSearchTerm(code, search.trim()));
};

async function loadRows(
  db: Database,
  input: Extract<FilterOptionsInput, { kind: FilterOptionKind }>,
  selectedOnly: boolean,
): Promise<{ rows: OptionRow[]; hasNextPage: boolean }> {
  const dbClient = getDb(db);
  const spec = await optionSpec(input.kind, loadKernelScaffold);
  const offset = selectedOnly ? 0 : Number(input.cursor ?? "0");
  const limit = selectedOnly ? undefined : input.limit + 1;
  const selected = selectedOnly ? input.selectedIds : [];

  const selection = {
    id: spec.id,
    label: spec.label,
    details: detailSql(spec.detail),
    ...(spec.internalId ? { internalId: spec.internalId } : {}),
  };

  let query = (
    spec.distinct
      ? dbClient.selectDistinct(selection)
      : dbClient.select(selection)
  )
    .from(spec.from)
    .$dynamic();
  for (const join of spec.joins ?? []) {
    query = query.innerJoin(join.table, join.on);
  }

  // Parse this dynamic projection once at the raw-query seam. `internalId`
  // exists only for the location decorator.
  const fetched = await query
    .where(
      and(
        notDeleted(spec.from),
        spec.where?.(dbClient),
        selectedOnly
          ? selected.length > 0
            ? inArray(spec.id, selected)
            : undefined
          : matchesLabelOrCode(spec.label, spec.id, input.search),
      ),
    )
    .orderBy(asc(spec.label), asc(spec.id))
    .limit(limit ?? 50)
    .offset(offset);

  const hasNextPage = !selectedOnly && fetched.length > input.limit;
  // Drop the lookahead row before parsing or decorating.
  const rows = selectedOnly ? fetched : fetched.slice(0, input.limit);
  const parsedRows = rows.map((row) => ({
    ...parseOptionQueryRow(row),
    detail: detailOf(spec.detail, row.details),
  }));
  if (!spec.decorate || parsedRows.length === 0)
    return { rows: parsedRows.map(toOptionRow), hasNextPage };
  const decorated = await spec.decorate(
    db,
    parsedRows.map((row) => {
      if (row.internalId === undefined) {
        throw new Error("Decorated filter option row omitted its internal id");
      }
      return {
        ...toOptionRow(row),
        internalId: parseEntityId("location", row.internalId),
      };
    }),
  );
  return { rows: decorated, hasNextPage };
}

async function loadEntityRows(
  db: Database,
  input: Extract<FilterOptionsInput, { source: "entity" }>,
  selectedOnly: boolean,
): Promise<{ rows: EntityOptionRow[]; hasNextPage: boolean }> {
  const entity: ShortcodeEntity = input.entity;
  const table: ShortcodeTable = SHORTCODE_TABLE[entity];
  const scaffold = await loadKernelScaffold(entity);
  const labelColumn = scaffold?.title() ?? sql`${table.shortcode}`;
  const label =
    scaffold?.optionSearch ??
    sql<string>`coalesce(${labelColumn}, ${table.shortcode})`;
  const detail = scaffold?.optionDetail?.entity;
  const count = input.include.includes("count")
    ? scaffold?.optionCount()
    : undefined;
  if (input.include.includes("count") && !count)
    throw new Error(`Filter option counts are not defined for ${entity}`);
  const withLogo = input.include.includes("logo");
  const kindColumn = input.include.includes("kind")
    ? scaffold?.optionKind
    : undefined;
  if (input.include.includes("kind") && !kindColumn)
    throw new Error(`Filter option kind is not defined for ${entity}`);
  const emojiColumn = getTableColumns(table).emoji;
  const withDates = input.include.includes("dates");
  if (withDates && !scaffold?.optionDates)
    throw new Error(`Filter option dates are not defined for ${entity}`);
  const selected = selectedOnly ? input.selectedIds : [];
  const fetched = await getDb(db)
    .select({
      details: detailSql(detail),
      entityId: table.id,
      id: table.shortcode,
      label: sql`coalesce(${labelColumn}, ${table.shortcode})`,
      count: count ?? sql<null>`NULL::int`,
      kind: kindColumn ?? sql<null>`NULL::text`,
      emoji: emojiColumn ?? sql<null>`NULL::text`,
    })
    .from(table)
    .where(
      and(
        notDeleted(table),
        selectedOnly
          ? selected.length > 0
            ? inArray(table.shortcode, selected)
            : undefined
          : matchesLabelOrCode(label, table.shortcode, input.search),
      ),
    )
    .orderBy(...(count ? [desc(count)] : []), asc(label), asc(table.shortcode))
    .limit(selectedOnly ? 50 : input.limit + 1)
    .offset(selectedOnly ? 0 : Number(input.cursor ?? "0"));
  const hasNextPage = !selectedOnly && fetched.length > input.limit;
  // Drop the lookahead row before image resolution and row decoration.
  const rows = selectedOnly ? fetched : fetched.slice(0, input.limit);
  const imageRows = rows.map((row) => ({
    ...row,
    entityId: z.string().parse(row.entityId),
  }));
  const images =
    withLogo && imageRows.length > 0
      ? await resolveEntityDisplayImages(
          db,
          imageRows.map((row) => ({
            entityKind: entity,
            entityId: row.entityId,
          })),
        )
      : new Map();
  return {
    hasNextPage,
    rows: imageRows.map((row) => {
      const option: EntityOptionRow = toOptionRow(
        parseOptionQueryRow({ id: row.id, label: row.label }),
      );
      if (detail) option.detail = detailOf(detail, row.details);
      if (count) option.count = Number(row.count);
      if (withLogo)
        option.logo = images.get(entityRefKey(entity, row.entityId)) ?? null;
      if (kindColumn) option.kind = ledgerPartyKind.parse(row.kind);
      if (emojiColumn) option.emoji = z.string().nullable().parse(row.emoji);
      return option;
    }),
  };
}

type EntityOptionRow = OptionRow &
  Pick<
    FilterOptionsOut["items"][number],
    "count" | "logo" | "kind" | "emoji" | "dateWindow"
  >;

/** Merges the entity's declared option date window onto rows already read. */
async function withOptionDates(
  db: Database,
  input: Extract<FilterOptionsInput, { source: "entity" }>,
  rows: EntityOptionRow[],
): Promise<EntityOptionRow[]> {
  const optionDates = (await loadKernelScaffold(input.entity))?.optionDates;
  if (!optionDates)
    throw new Error(`Filter option dates are not defined for ${input.entity}`);
  const byShortcode = await optionDates(db, {
    excludeExpenseId: input.excludeExpenseId,
  });
  return rows.map((row) => ({
    ...row,
    dateWindow: byShortcode.get(row.id) ?? {
      effectiveStart: null,
      effectiveEnd: null,
    },
  }));
}

/**
 * Tag rosters share no shortcode with the `entity` source: they're a distinct
 * list folded from a free-text array column, not a scanned reference table,
 * each tag carrying its live-record usage count. Loaded whole (these are
 * small, personal-household vocabularies) and paginated/filtered in memory,
 * same cursor contract as every other source.
 */
type TagOptionRow = OptionRow & { count: number };

async function loadTagRows(
  db: Database,
  input: Extract<FilterOptionsInput, { source: "tags" }>,
): Promise<TagOptionRow[]> {
  const table = SHORTCODE_TABLE[input.entity];
  const tagsColumn = getTableColumns(table).tags;
  if (!tagsColumn) throw new Error(`${input.entity} has no stored tags column`);
  const tags = await getDb(db)
    .select({
      tag: sql<string>`tag`,
      count: sql<number>`count(DISTINCT ${table.id})::int`,
    })
    .from(sql`${table}, unnest(${nonEmptyTextValuesSql(tagsColumn)}) AS tag`)
    .where(notDeleted(table))
    .groupBy(sql`tag`)
    .orderBy(sql`count(DISTINCT ${table.id}) DESC, tag ASC`);
  return tags.map(({ tag, count }) => ({
    id: encodeFilterLiteral(tag),
    label: tag,
    count,
  }));
}

async function getTagFilterOptions(
  db: Database,
  input: Extract<FilterOptionsInput, { source: "tags" }>,
): Promise<FilterOptionsOut> {
  const allRows = await loadTagRows(db, input);
  const search = input.search.trim().toLowerCase();
  const matching = search
    ? allRows.filter((row) => row.label.toLowerCase().includes(search))
    : allRows;
  const offset = Number(input.cursor ?? "0");
  const page = matching.slice(offset, offset + input.limit);
  const hasNextPage = matching.length > offset + input.limit;
  const byId = new Map(page.map((row) => [row.id, row]));
  for (const id of input.selectedIds) {
    if (byId.has(id)) continue;
    const selected = allRows.find((row) => row.id === id);
    if (selected) byId.set(id, selected);
  }
  return {
    items: [...byId.values()].map(({ id, label, count }) => ({
      id,
      label,
      count,
    })),
    nextCursor: hasNextPage ? String(offset + input.limit) : null,
  };
}

export async function getFilterOptions(
  db: Database,
  input: FilterOptionsInput,
): Promise<FilterOptionsOut> {
  if (input.source === "relation") return loadRelatedOptions(db, input);
  if (input.source === "tags") return getTagFilterOptions(db, input);
  if (input.source === "entity") {
    const withDates = input.include.includes("dates");
    const [pageResult, selectedResult] = await Promise.all([
      loadEntityRows(db, input, false),
      input.selectedIds.length > 0
        ? loadEntityRows(db, input, true)
        : { rows: [], hasNextPage: false },
    ]);
    const pageRowsRaw = pageResult.rows;
    const selectedRowsRaw = selectedResult.rows;
    const combinedRaw = [...pageRowsRaw, ...selectedRowsRaw];
    const datedRows =
      withDates && combinedRaw.length > 0
        ? await withOptionDates(db, input, combinedRaw)
        : null;
    const pageRows = datedRows
      ? datedRows.slice(0, pageRowsRaw.length)
      : pageRowsRaw;
    const selectedRows = datedRows
      ? datedRows.slice(pageRowsRaw.length)
      : selectedRowsRaw;
    const byId = new Map(pageRows.map((row) => [row.id, row]));
    for (const row of selectedRows) byId.set(row.id, row);
    return {
      items: [...byId.values()].map(({ detail, ...row }) =>
        detail ? { ...row, detail } : row,
      ),
      nextCursor: pageResult.hasNextPage
        ? String(Number(input.cursor ?? "0") + input.limit)
        : null,
    };
  }
  const [pageResult, selectedResult] = await Promise.all([
    loadRows(db, input, false),
    input.selectedIds.length > 0
      ? loadRows(db, input, true)
      : { rows: [], hasNextPage: false },
  ]);
  const byId = new Map(pageResult.rows.map((row) => [row.id, row]));
  for (const row of selectedResult.rows) byId.set(row.id, row);

  const items = [...byId.values()].map(({ id, label, detail }) => {
    const item: FilterOptionsOut["items"][number] = { id, label };
    if (detail) item.detail = detail;
    return item;
  });
  return {
    items,
    nextCursor: pageResult.hasNextPage
      ? String(Number(input.cursor ?? "0") + input.limit)
      : null,
  };
}
