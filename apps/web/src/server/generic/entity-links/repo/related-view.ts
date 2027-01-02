import { type Entity, entityRefKey } from "@cubby/schemas/entity";
import { entityManifest } from "@cubby/schemas/entity-manifest";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type {
  FilterOptionsInput,
  FilterOptionsOut,
} from "@cubby/schemas/filter-options";
import type {
  RelatedBranchInput,
  RelatedBranchOutput,
  RelatedPreviewGroup,
  RelatedPreviewInput,
  RelatedSummaryInput,
  RelatedSummaryOutput,
  RelatedSummaryRelationKey,
  RelatedViewKey,
  RelatedViewDefinition,
} from "@cubby/schemas/related-view";
import {
  relatedFilterPrefix,
  relatedViewKeySchema,
} from "@cubby/schemas/related-view";
import {
  relatedViewPaths,
  relatedViewRegistry,
} from "@cubby/schemas/related-view-registry";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { and, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";
import { z } from "zod";

import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database } from "~/server/db";
import { expensePackCount } from "~/server/db/computed/expense-aggregate-sql";
import { getDb } from "~/server/db/helpers/core";
import {
  ilikeContains,
  notDeleted,
  actualExpenseSql,
} from "~/server/db/helpers/predicates";
import { householdDaySqlText, textArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { loadRelatedViewDomainHooks } from "~/server/entity-kernel/plugins";
import { resolveEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";
import { displayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { createAppError } from "~/server/errors/app-error";
import {
  entitySubtreeToggle,
  isHierarchyEntity,
  requestedIdsSql,
} from "~/server/generic/list/repo/declared-filters";
import { compileTraversal } from "~/server/generic/relatedness/repo/traversal";
import { liveAliasSqlText } from "~/server/lib/live-row";

const costComponent = z.enum(["item", "shared"]);
const itemCost = sqlEnumConstant(costComponent, costComponent.enum.item);
const principalLine = sqlEnumConstant(
  expenseLineKindSchema,
  expenseLineKindSchema.enum.principal,
);
const sharedCost = sqlEnumConstant(costComponent, costComponent.enum.shared);

interface RelatedViewSqlPresentation {
  label: string;
  sort: string;
  sortDirection: "ASC" | "DESC";
}

const named = (sort = `lower(t."name")`) => ({
  label: `t."name"`,
  sort,
  sortDirection: "ASC" as const,
});
const dated = (label = `t."name"`, sort = `t."createdAt"`) => ({
  label,
  sort,
  sortDirection: "DESC" as const,
});

/**
 * Server-owned SQL realization of the curated schema registry. All identifiers
 * below are constants; caller data is parameterized separately.
 */
const SQL_RELATED_VIEWS = {
  "product.vendors": named(),
  "product.projects": named(),
  "product.usedOnProjects": named(),
  "product.purchases": {
    ...dated(
      `COALESCE(NULLIF(t."orderId", ''), t."shortcode")`,
      `COALESCE(t."date"::timestamp, t."createdAt")`,
    ),
  },
  "product.expenses": dated(
    `t."name"`,
    `COALESCE(t."date"::timestamp, t."createdAt")`,
  ),
  // includes-installed: this is a related-records view keyed off product
  // identity — a fixture must stay listed among "this product's inventory".
  "product.inventory": dated(`t."shortcode"`, `t."createdAt"`),
  "product.tasks": named(
    `format('%s|%s|%s', CASE WHEN t."status" = 'done' THEN 1 ELSE 0 END, COALESCE(t."dueDate"::text, '9999-12-31'), lower(t."name"))`,
  ),
  "product.meals": dated(
    `COALESCE(NULLIF(t."name", ''), t."date"::text, t."shortcode")`,
    `t."date"`,
  ),
  "product.eaters": named(),
  "ingredient.meals": dated(
    `COALESCE(NULLIF(t."name", ''), t."date"::text, t."shortcode")`,
    `t."date"`,
  ),
  "ingredient.eaters": named(),
  "recipe.ingredients": named(),
  "recipe.meals": dated(
    `COALESCE(NULLIF(t."name", ''), t."date"::text, t."shortcode")`,
    `t."date"`,
  ),
  "meal.recipes": named(),
  "meal.foodProducts": named(),
  "meal.foodIngredients": named(),
  "meal.eaters": named(),
  // includes-installed: identity/relation views, not a browse/count surface
  // — a fixture's related ingredient must stay reachable either direction.
  "location.ingredients": named(),
  "inventory.ingredient": named(),
  "project.blockedBy": named(),
  "project.tasks": named(
    `format('%s|%s|%s', CASE WHEN t."status" = 'done' THEN 1 ELSE 0 END, COALESCE(t."dueDate"::text, '9999-12-31'), lower(t."name"))`,
  ),
  "project.expenses": dated(
    `t."name"`,
    `COALESCE(t."date"::timestamp, t."createdAt")`,
  ),
  "project.taskProducts": named(),
  "project.purchasedProducts": named(),
  // KNOWN ASYMMETRY, deliberately left: the project's "Reusable resources" card
  // (`repo/project/tools.ts` `listProjectResources`) additionally restricts to
  // Products whose inherited category feature is tools or software; this column does not. Zero live
  // edges differ today, and that card's own comment explains why it filters —
  // `projectTool` is durable history that may predate a legitimate
  // category correction. It will diverge the first time a product with
  // tool-usage history is recategorized; that is the accepted trade, not an
  // oversight.
  "project.usedTools": named(),
  "project.vendors": named(),
  "task.blockedBy": named(
    `format('%s|%s|%s', CASE WHEN t."status" = 'done' THEN 1 ELSE 0 END, COALESCE(t."dueDate"::text, '9999-12-31'), lower(t."name"))`,
  ),
  "task.parent": named(
    `format('%s|%s|%s', CASE WHEN t."status" = 'done' THEN 1 ELSE 0 END, COALESCE(t."dueDate"::text, '9999-12-31'), lower(t."name"))`,
  ),
  "vendor.expenses": dated(
    `t."name"`,
    `COALESCE(t."date"::timestamp, t."createdAt")`,
  ),
  "vendor.purchases": dated(
    `COALESCE(NULLIF(t."orderId", ''), NULLIF(t."displayLabel", ''), t."shortcode")`,
    `COALESCE(t."date"::timestamp, t."createdAt")`,
  ),
  "vendorAccount.purchases": dated(
    `COALESCE(NULLIF(t."orderId", ''), NULLIF(t."displayLabel", ''), t."shortcode")`,
    `COALESCE(t."date"::timestamp, t."createdAt")`,
  ),
  "vendor.products": named(),
  "vendor.brandedProducts": named(),
  "vendor.projects": named(),
  "vendor.transactions": dated(
    `COALESCE(NULLIF(t."merchant", ''), NULLIF(t."rawDescription", ''), t."shortcode")`,
    `COALESCE(t."postedDate", t."transactionDate", ${householdDaySqlText('t."createdAt"')})`,
  ),
  "vendor.merchant-transactions": dated(
    `COALESCE(NULLIF(t."merchant", ''), NULLIF(t."rawDescription", ''), t."shortcode")`,
    `COALESCE(t."postedDate", t."transactionDate", ${householdDaySqlText('t."createdAt"')})`,
  ),
  "purchase.expenses": dated(
    `t."name"`,
    `COALESCE(t."date"::timestamp, t."createdAt")`,
  ),
  "purchase.transactions": dated(
    `COALESCE(NULLIF(t."merchant", ''), NULLIF(t."rawDescription", ''), t."shortcode")`,
    `COALESCE(t."postedDate", t."transactionDate", ${householdDaySqlText('t."createdAt"')})`,
  ),
  "purchase.products": {
    ...named(),
  },
  "purchase.projects": named(),
  "expense.transactions": dated(
    `COALESCE(NULLIF(t."merchant", ''), NULLIF(t."rawDescription", ''), t."shortcode")`,
    `COALESCE(t."postedDate", t."transactionDate", ${householdDaySqlText('t."createdAt"')})`,
  ),
  "financialAccount.transactions": dated(
    `COALESCE(NULLIF(t."merchant", ''), NULLIF(t."rawDescription", ''), t."shortcode")`,
    `COALESCE(t."postedDate", t."transactionDate", ${householdDaySqlText('t."createdAt"')})`,
  ),
  "financialAccount.purchases": dated(
    `COALESCE(NULLIF(t."orderId", ''), t."shortcode")`,
    `COALESCE(t."date"::timestamp, t."createdAt")`,
  ),
  "financialAccount.points-purchases": dated(
    `COALESCE(NULLIF(t."orderId", ''), t."shortcode")`,
    `COALESCE(t."date"::timestamp, t."createdAt")`,
  ),
  "financialAccount.vendors": named(),
  "financialTransaction.vendor": named(),
  "financialTransaction.expenses": dated(
    `t."name"`,
    `COALESCE(t."date"::timestamp, t."createdAt")`,
  ),
  "financialTransaction.products": named(),
  "ledgerParty.meals": dated(
    `COALESCE(NULLIF(t."name", ''), t."date"::text, t."shortcode")`,
    `t."date"`,
  ),
  "ledgerParty.recipesEaten": named(),
  "productCategory.products": named(),
  "spendingCategory.transactions": dated(
    `COALESCE(NULLIF(t."merchant", ''), NULLIF(t."rawDescription", ''), t."shortcode")`,
    `COALESCE(t."postedDate", t."transactionDate", ${householdDaySqlText('t."createdAt"')})`,
  ),
  "spendingCategory.purchases": dated(
    `COALESCE(NULLIF(t."orderId", ''), t."shortcode")`,
    `COALESCE(t."date"::timestamp, t."createdAt")`,
  ),
} as const satisfies Record<RelatedViewKey, RelatedViewSqlPresentation>;

const relatedViewsByKey = new Map(
  relatedViewRegistry.map((view) => [view.key, view]),
);

/**
 * Presentation SQL belongs here; endpoint identity and table ownership remain
 * in the manifest-backed related-view registry.
 */
const sqlRelatedView = (key: RelatedViewKey) => {
  const definition = relatedViewsByKey.get(key);
  if (!definition) throw new Error(`Unknown related view: ${key}`);
  return {
    ...SQL_RELATED_VIEWS[key],
    sourceTable: entityManifest[definition.source].dbTable,
    targetEntity: definition.target,
  };
};

interface RelatedBranch {
  root: string;
  leaf: string;
  joins: SQL;
}

/** One traversal per relationship path, from the source alias `s` to `t` when there is only one. */
const compileRelatedBranches = (
  view: RelatedViewDefinition,
  materializePrincipalProjects: boolean,
  scopedRoots = false,
): RelatedBranch[] => {
  const paths = relatedViewPaths(view);
  const primary = paths[0];
  if (!primary) throw new Error(`No relationship paths for ${view.key}`);
  if (paths.length === 1)
    return [
      {
        root: "s",
        leaf: "t",
        joins: compileTraversal(view.source, primary, "related", {
          root: "s",
          leaf: "t",
          to: view.target,
          materializePrincipalProjects,
          scopedRoots,
        }).joins,
      },
    ];
  return paths.map((path, index) => {
    const root = `related_source_${index}`;
    const leaf = `related_target_${index}`;
    const traversal = compileTraversal(view.source, path, `related_${index}`, {
      root,
      leaf,
      to: view.target,
      materializePrincipalProjects,
      scopedRoots,
    });
    return { root, leaf, joins: traversal.joins };
  });
};

const targetTableSql = (view: RelatedViewDefinition): SQL =>
  sql.raw(`"${entityManifest[view.target].dbTable}"`);

/** Union named evidence sources once per source row so parallel paths do not multiply records. */
const compileRelatedJoins = (
  view: RelatedViewDefinition,
  scopedRoots = false,
): SQL => {
  const branches = compileRelatedBranches(view, false, scopedRoots);
  if (branches.length === 1 && branches[0]) return branches[0].joins;
  return sql`INNER JOIN LATERAL (
      SELECT DISTINCT candidates.id FROM (${sql.join(
        branches.map(
          ({ root, leaf, joins }) => sql`SELECT ${sql.raw(`${leaf}."id"`)} AS id
      FROM ${sql.raw(`"${entityManifest[view.source].dbTable}" ${root}`)}
      ${joins}
      WHERE ${sql.raw(`${root}."id"`)} = s."id"`,
        ),
        sql` UNION ALL `,
      )}) candidates
    ) related_pairs ON true
    INNER JOIN ${targetTableSql(view)} t
      ON t."id" = related_pairs.id`;
};
// Cache SQL templates only; assignments are resolved afresh in each statement.
const COMPILED_RELATED_JOINS = new Map<RelatedViewKey, SQL>();
const SCOPED_RELATED_JOINS = new Map<RelatedViewKey, SQL>();
const COMPILED_FILTER_BRANCHES = new Map<RelatedViewKey, RelatedBranch[]>();

const relatedViewDefinition = (key: RelatedViewKey): RelatedViewDefinition => {
  const definition = relatedViewsByKey.get(key);
  if (!definition) throw new Error(`Unknown related view: ${key}`);
  return definition;
};

/** Per-row joins for previews, branches, options and sorts over one source row. */
const compiledRelatedJoins = (
  key: RelatedViewKey,
  scopedRoots = false,
): SQL => {
  const cache = scopedRoots ? SCOPED_RELATED_JOINS : COMPILED_RELATED_JOINS;
  const cached = cache.get(key);
  if (cached) return cached;
  const joins = compileRelatedJoins(relatedViewDefinition(key), scopedRoots);
  cache.set(key, joins);
  return joins;
};

/**
 * Set-wide joins from source `s` to target `t` for list filters and
 * memberships. Paths are not correlated on one source row, so the planner can
 * start from a selective target instead of expanding every path for every
 * candidate source. `targets` selects target ids over alias `t` and
 * restricts each path at its leaf; a planned semi-join keeps its estimate
 * honest when a row-wise `FILTER` re-evaluates the predicate per source. A
 * single path already joins `t` directly, where the caller's predicate
 * restricts it.
 */
const compiledFilterJoins = (key: RelatedViewKey, targets?: SQL): SQL => {
  const view = relatedViewDefinition(key);
  const branches =
    COMPILED_FILTER_BRANCHES.get(key) ?? compileRelatedBranches(view, true);
  COMPILED_FILTER_BRANCHES.set(key, branches);
  if (branches.length === 1 && branches[0]) return branches[0].joins;
  const leafTargets = (leaf: string) =>
    targets
      ? sql`WHERE ${sql.raw(`${leaf}."id"`)} IN (SELECT t."id" FROM ${targetTableSql(view)} t WHERE ${targets})`
      : sql``;
  return sql`INNER JOIN (${sql.join(
    branches.map(
      ({
        root,
        leaf,
        joins,
      }) => sql`SELECT ${sql.raw(`${root}."id"`)} AS source_id, ${sql.raw(`${leaf}."id"`)} AS id
      FROM ${sql.raw(`"${entityManifest[view.source].dbTable}" ${root}`)}
      ${joins}
      ${leafTargets(leaf)}`,
    ),
    sql` UNION ALL `,
  )}) related_pairs ON related_pairs.source_id = s."id"
    INNER JOIN ${targetTableSql(view)} t
      ON t."id" = related_pairs.id`;
};

const previewRowSchema = z.object({
  sourceId: z.string(),
  targetEntityId: z.string(),
  id: z.string(),
  label: z.string(),
  totalCount: z.coerce.number().int().nonnegative(),
});

const branchRowSchema = z.object({
  totalCount: previewRowSchema.shape.totalCount,
  items: previewRowSchema.omit({ sourceId: true, totalCount: true }).array(),
});

const optionRowSchema = z.object({
  id: z.string(),
  label: z.string(),
  count: z.coerce.number().int().nonnegative(),
});

const relatedIdsFilterSchema = z.union([z.string(), z.array(z.string())]);
const relatedSearchFilterSchema = z.string().trim().min(1);

const summaryTotalsRowSchema = z.object({
  count: z.coerce.number().int().nonnegative(),
  totalExpenseCount: z.coerce.number().int().nonnegative(),
  totalPurchaseCount: z.coerce.number().int().nonnegative(),
  totalUnpricedExpenseCount: z.coerce.number().int().nonnegative(),
  totalItemSpend: z.coerce.number(),
  totalSharedChargeSpend: z.coerce.number(),
  totalNetSpend: z.coerce.number(),
  totalIncomplete: z.coerce.boolean(),
  totalKnownAcquiredUnits: z.coerce.number().nonnegative(),
  totalUnknownAcquisitionQuantityCount: z.coerce.number().int().nonnegative(),
});

const summaryPageFields = {
  targetId: z.string().nullable(),
  targetLabel: z.string().nullable(),
  imageId: z.string().nullable(),
  imageKey: z.string().nullable(),
  imageFilename: z.string().nullable(),
  imageContentType: z.string().nullable(),
  expenseCount: z.coerce.number().int().nonnegative(),
  purchaseCount: z.coerce.number().int().nonnegative(),
  unpricedExpenseCount: z.coerce.number().int().nonnegative(),
  itemSpend: z.coerce.number(),
  sharedChargeSpend: z.coerce.number(),
  netSpend: z.coerce.number(),
  incomplete: z.coerce.boolean(),
  latestActivity: z.string().nullable(),
  knownAcquiredUnits: z.coerce.number().nonnegative(),
  unknownAcquisitionQuantityCount: z.coerce.number().int().nonnegative(),
};

const summaryPageRowSchema = summaryTotalsRowSchema.extend({
  ...summaryPageFields,
  isPageRow: z.literal(true),
});

const summaryEmptyRowSchema = summaryTotalsRowSchema.extend({
  targetId: z.null(),
  targetLabel: z.null(),
  imageId: z.null(),
  imageKey: z.null(),
  imageFilename: z.null(),
  imageContentType: z.null(),
  expenseCount: z.null(),
  purchaseCount: z.null(),
  unpricedExpenseCount: z.null(),
  itemSpend: z.null(),
  sharedChargeSpend: z.null(),
  netSpend: z.null(),
  incomplete: z.null(),
  latestActivity: z.null(),
  knownAcquiredUnits: z.null(),
  unknownAcquisitionQuantityCount: z.null(),
  isPageRow: z.null(),
});

const summaryRowSchema = z.discriminatedUnion("isPageRow", [
  summaryPageRowSchema,
  summaryEmptyRowSchema,
]);

type PreviewRow = z.infer<typeof previewRowSchema>;

const previewArmRowSchema = previewRowSchema.extend({
  relationKey: z.string(),
});

/** One relation's top three targets per source, as one arm of the preview UNION ALL. */
function previewArmSql(relationKey: RelatedViewKey, sourceIds: string[]): SQL {
  const view = sqlRelatedView(relationKey);
  return sql`SELECT ${relationKey}::text AS "relationKey", "sourceId", "targetEntityId", "id", "label", "totalCount", rn
    FROM (
      WITH related AS (
        SELECT DISTINCT
          s."shortcode" AS "sourceId",
          t."id"::text AS "targetEntityId",
          t."shortcode" AS "id",
          ${sql.raw(view.label)}::text AS "label",
          ${sql.raw(view.sort)} AS "sortValue"
        FROM ${sql.raw(`"${view.sourceTable}"`)} s
        ${compiledRelatedJoins(relationKey, true)}
        WHERE s."shortcode" = ANY(${textArrayParam(sourceIds)}) AND ${notDeleted("s")}
      ), ranked AS (
        SELECT *,
          count(*) OVER (PARTITION BY "sourceId")::int AS "totalCount",
          row_number() OVER (
            PARTITION BY "sourceId"
            ORDER BY "sortValue" ${sql.raw(view.sortDirection)}, "label", "id"
          ) AS rn
        FROM related
      )
      SELECT * FROM ranked WHERE rn <= 3
    ) arm`;
}

/** Every requested relation's previews in one round trip. */
async function loadPreviewRows(
  db: Database,
  relationKeys: readonly RelatedViewKey[],
  sourceIds: string[],
): Promise<Map<string, PreviewRow[]>> {
  const query = sql`${sql.join(
    relationKeys.map((relationKey) => previewArmSql(relationKey, sourceIds)),
    sql` UNION ALL `,
  )}
    ORDER BY "relationKey", "sourceId", rn`;
  const result = await getDb(db).execute(query, "objects");
  const byRelation = new Map<string, PreviewRow[]>(
    relationKeys.map((relationKey) => [relationKey, []]),
  );
  for (const { relationKey, ...row } of previewArmRowSchema
    .array()
    .parse(result))
    byRelation.get(relationKey)?.push(row);
  return byRelation;
}

export async function loadRelatedPreviews(
  db: Database,
  input: RelatedPreviewInput,
): Promise<RelatedPreviewGroup[]> {
  const allowed = new Set(
    relatedViewRegistry
      .filter((view) => view.source === input.source)
      .map((view) => view.key),
  );
  const relationKeys = uniq(input.relationKeys).filter((key) =>
    allowed.has(key),
  );
  const sourceIds = uniq(input.sourceIds);
  if (sourceIds.length === 0 || relationKeys.length === 0) return [];
  const rowsByRelation = await loadPreviewRows(db, relationKeys, sourceIds);
  const loaded = relationKeys.map((relationKey) => ({
    relationKey,
    targetEntity: sqlRelatedView(relationKey).targetEntity,
    rows: rowsByRelation.get(relationKey) ?? [],
  }));
  const refs = new Map<string, { entityKind: Entity; entityId: string }>();
  for (const { targetEntity, rows } of loaded) {
    for (const { targetEntityId } of rows) {
      refs.set(entityRefKey(targetEntity, targetEntityId), {
        entityKind: targetEntity,
        entityId: targetEntityId,
      });
    }
  }
  const displayImages = await resolveEntityDisplayImages(db, [
    ...refs.values(),
  ]);
  return loaded.flatMap(({ relationKey, targetEntity, rows }) => {
    const grouped = new Map<string, RelatedPreviewGroup>();
    for (const row of rows) {
      const group = grouped.get(row.sourceId) ?? {
        sourceId: row.sourceId,
        relationKey,
        totalCount: Number(row.totalCount),
        items: [],
      };
      group.items.push({
        entity: targetEntity,
        id: row.id,
        label: row.label,
        displayImage:
          displayImages.get(entityRefKey(targetEntity, row.targetEntityId)) ??
          null,
      });
      grouped.set(row.sourceId, group);
    }
    return [...grouped.values()];
  });
}

/**
 * Load a single, paginated branch for the relationship outline. This shares
 * the exact SQL realization used by table previews and predicates, so there
 * is no parallel interpretation of a relationship in the UI layer.
 */
export async function loadRelatedBranch(
  db: Database,
  input: RelatedBranchInput,
): Promise<RelatedBranchOutput> {
  const view = sqlRelatedView(input.relationKey);
  const query = sql`
    WITH related AS (
      SELECT DISTINCT
        t."id"::text AS "targetEntityId",
        t."shortcode" AS "id",
        ${sql.raw(view.label)}::text AS "label",
        ${sql.raw(view.sort)} AS "sortValue"
      FROM ${sql.raw(`"${view.sourceTable}"`)} s
      ${compiledRelatedJoins(input.relationKey, true)}
      WHERE s."shortcode" = ${input.sourceId} AND ${notDeleted("s")}
    ), page AS (
      SELECT "targetEntityId", "id", "label", "sortValue"
      FROM related
      ORDER BY "sortValue" ${sql.raw(view.sortDirection)}, "label", "id"
      LIMIT ${input.limit} OFFSET ${input.offset}
    )
    SELECT (SELECT count(*)::int FROM related) AS "totalCount",
      coalesce(jsonb_agg(
        jsonb_build_object('targetEntityId', "targetEntityId", 'id', "id", 'label', "label")
        ORDER BY "sortValue" ${sql.raw(view.sortDirection)}, "label", "id"
      ), '[]'::jsonb) AS items
    FROM page
  `;
  const result = await getDb(db).execute(query, "objects");
  const { totalCount, items: rows } = branchRowSchema.parse(result[0]);
  const displayImages = await resolveEntityDisplayImages(
    db,
    rows.map((row) => ({
      entityKind: view.targetEntity,
      entityId: row.targetEntityId,
    })),
  );
  const consumed = input.offset + rows.length;
  return {
    sourceId: input.sourceId,
    relationKey: input.relationKey,
    totalCount,
    items: rows.map((row) => ({
      entity: view.targetEntity,
      id: row.id,
      label: row.label,
      displayImage:
        displayImages.get(
          entityRefKey(view.targetEntity, row.targetEntityId),
        ) ?? null,
    })),
    nextOffset: consumed < totalCount ? consumed : null,
  };
}

/** The same complete live identities the related-view filter can match. */
export const relatedRecordMembershipsSql = (
  entity: Entity,
  relationKey: string,
): SQL => {
  const parsed = relatedViewKeySchema.safeParse(relationKey);
  const definition = parsed.success
    ? relatedViewsByKey.get(parsed.data)
    : undefined;
  if (!parsed.success || definition?.source !== entity)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Unknown ${entity} related view ${relationKey}`,
    );
  const view = sqlRelatedView(parsed.data);
  if (view.sourceTable === null)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${relationKey} has no stored source`,
    );
  return sql`SELECT DISTINCT s."id" AS owner, t."id"
    FROM ${sql.identifier(view.sourceTable)} s
    ${compiledFilterJoins(parsed.data)}
    WHERE ${notDeleted("s")} AND t."id" IS NOT NULL`;
};

/**
 * The ORDER BY expression of a `related:<key>` sort-roster column, built from
 * the SAME joins, sort expression, and `where` the cell reads — so a change to
 * the view moves the sort with it. The list field compiler calls it for every
 * entity whose roster names a related view.
 *
 * The aggregate follows the view's own `sortDirection`, which makes it "rank by
 * the FIRST chip the cell shows": a DESC view (purchases, by date) previews its
 * newest row, so `max`; an ASC view (vendors, by name) previews its
 * alphabetically first, so `min`. `direction` then orders those keys. This is
 * why a descending vendor sort reverses by each product's first vendor rather
 * than ranking by its last — deliberate, and now derived rather than restated.
 *
 * `rootIdRef` is the enclosing query's id reference, hand-qualified by the
 * caller (`"Product"."id"`). `renderJoins` emits `sql.raw` exclusively, so the
 * whole clause survives both `buildSelection`'s prefix stripping and the RQB's
 * alias rewriting.
 */
export const relatedSortExpression = (
  entity: Entity,
  relationKey: string,
  rootIdRef: string,
): SQL => {
  const parsed = relatedViewKeySchema.safeParse(relationKey);
  const definition = parsed.success
    ? relatedViewsByKey.get(parsed.data)
    : undefined;
  if (!parsed.success || definition?.source !== entity)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Unknown ${entity} related-view sort ${relationKey}`,
    );
  const view = sqlRelatedView(parsed.data);
  const aggregate = view.sortDirection === "DESC" ? "max" : "min";
  return sql`(SELECT ${sql.raw(aggregate)}(${sql.raw(view.sort)})
    FROM ${sql.raw(`"${view.sourceTable}"`)} s
    ${compiledRelatedJoins(parsed.data)}
    WHERE s."id" = ${sql.raw(rootIdRef)} AND ${notDeleted("s")})`;
};

/** Search targets for a relation, including the number of distinct sources. */
export async function loadRelatedOptions(
  db: Database,
  input: Extract<FilterOptionsInput, { source: "relation" }>,
): Promise<FilterOptionsOut> {
  const view = sqlRelatedView(input.relationKey);
  const search = input.search.trim();
  const load = async (selectedOnly: boolean) => {
    const result = await getDb(db).execute(
      sql`
      SELECT t."shortcode" AS "id", ${sql.raw(view.label)}::text AS "label",
        count(DISTINCT s."id")::int AS "count"
      FROM ${sql.raw(`"${view.sourceTable}"`)} s
      ${compiledRelatedJoins(input.relationKey)}
      WHERE ${notDeleted("s")}
        ${
          selectedOnly
            ? sql`AND t."shortcode" = ANY(${textArrayParam(input.selectedIds)})`
            : search
              ? sql`AND (${sql.raw(view.label)} ILIKE ${ilikeContains(search)} OR t."shortcode" ILIKE ${ilikeContains(search)})`
              : sql``
        }
      GROUP BY t."shortcode", ${sql.raw(view.label)}
      ORDER BY "label", "id"
      LIMIT ${selectedOnly ? input.selectedIds.length : input.limit + 1}
      OFFSET ${selectedOnly ? 0 : Number(input.cursor ?? "0")}
    `,
      "objects",
    );
    return optionRowSchema.array().parse(result);
  };
  // Selected records use the same eligibility predicate, independently of search/page.
  const [rows, selected] = await Promise.all([
    load(false),
    input.selectedIds.length ? load(true) : [],
  ]);
  const items = new Map(rows.slice(0, input.limit).map((row) => [row.id, row]));
  for (const row of selected) items.set(row.id, row);
  return {
    items: [...items.values()].map((row) => ({
      ...row,
      count: Number(row.count),
    })),
    nextCursor:
      rows.length > input.limit
        ? String(Number(input.cursor ?? "0") + input.limit)
        : null,
  };
}

type SummaryDefinition = {
  targetEntity: "product" | "project" | "vendor";
  targetJoin: string;
  /**
   * Null targets are meaningful only for incomplete purchase/project
   * provenance: the scoped-expense column whose null admits a row without a
   * live target, or null when every row needs a live target.
   */
  nullTargetSource: "projectId" | "purchaseId" | null;
  imageTarget: "product" | "project" | "vendor" | null;
};

const SUMMARY_DEFINITIONS = {
  "vendor.products": {
    targetEntity: "product",
    targetJoin: `JOIN "Product" t ON t."id" = se."productId" AND ${liveAliasSqlText("t")}`,
    nullTargetSource: null,
    imageTarget: "product",
  },
  "vendor.projects": {
    targetEntity: "project",
    targetJoin: `LEFT JOIN "Project" t ON t."id" = se."projectId" AND ${liveAliasSqlText("t")}`,
    nullTargetSource: "projectId",
    imageTarget: "project",
  },
  "purchase.projects": {
    targetEntity: "project",
    targetJoin: `LEFT JOIN "Project" t ON t."id" = se."projectId" AND ${liveAliasSqlText("t")}`,
    nullTargetSource: "projectId",
    imageTarget: "project",
  },
  "project.vendors": {
    targetEntity: "vendor",
    targetJoin: `LEFT JOIN "Vendor" t ON t."id" = se."vendorId" AND ${liveAliasSqlText("t")}`,
    nullTargetSource: "purchaseId",
    imageTarget: "vendor",
  },
  "project.purchasedProducts": {
    targetEntity: "product",
    targetJoin: `JOIN "Product" t ON t."id" = se."productId" AND ${liveAliasSqlText("t")}`,
    nullTargetSource: null,
    imageTarget: "product",
  },
  "product.vendors": {
    targetEntity: "vendor",
    targetJoin: `LEFT JOIN "Vendor" t ON t."id" = se."vendorId" AND ${liveAliasSqlText("t")}`,
    nullTargetSource: "purchaseId",
    imageTarget: "vendor",
  },
} satisfies Record<RelatedSummaryRelationKey, SummaryDefinition>;

/**
 * Expense-backed relationship rollups. The scope is deliberately expressed per
 * supported relation rather than trying to compile arbitrary graph paths into
 * SQL: these tables have money and liveness semantics that a generic join
 * builder cannot safely infer.
 */
export async function loadRelatedSummary(
  db: Database,
  input: RelatedSummaryInput,
): Promise<RelatedSummaryOutput> {
  const definition = SUMMARY_DEFINITIONS[input.relationKey];
  const scope = await (async () => {
    if (
      input.relationKey === "vendor.projects" ||
      input.relationKey === "purchase.projects"
    ) {
      const { expenseDerivedReadSql } = await loadRelatedViewDomainHooks();
      const purchases =
        input.relationKey === "vendor.projects"
          ? sql`"Vendor" s JOIN "Purchase" p ON p."vendorId" = s.id AND ${notDeleted("p")}`
          : sql`"Purchase" p`;
      const source = input.relationKey === "vendor.projects" ? "s" : "p";
      const allocation = expenseDerivedReadSql("projects", {
        expenseIds: { select: sql`SELECT id FROM expense_scope` },
      });
      return sql`expense_scope AS MATERIALIZED (
        SELECT e.id FROM ${purchases}
        JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
        WHERE ${sql.identifier(source)}.shortcode = ${input.sourceId} AND ${notDeleted(source)}
          ${
            // The groups add up to the purchase's total, which leaves out planned lines.
            input.relationKey === "purchase.projects"
              ? sql`AND ${sql.raw(actualExpenseSql("e"))}`
              : sql.empty()
          }
      ), scoped_expenses AS (
        SELECT e.id AS "expenseId",
          (allocation."attributedCents"::bigint / 100.0) AS "cost",
          CASE WHEN allocation.basis = ${principalLine} THEN ${itemCost} ELSE ${sharedCost} END AS "costComponent",
          allocation.incomplete AS "allocationIncomplete",
          ${expensePackCount("e")} AS "packCount", e."future", e."date" AS "expenseDate",
          e."purchaseId", allocation."projectId", e."productId",
          p."date" AS "purchaseDate", p."vendorId"
        FROM (${allocation}) allocation
        JOIN "Expense" e ON e.id = allocation."expenseId" AND ${notDeleted("e")}
        JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
      )`;
    }
    if (input.relationKey.startsWith("vendor.")) {
      return sql`scoped_expenses AS (
        SELECT e."id" AS "expenseId", (e."costMinor" / 100.0) AS "cost",
          CASE WHEN e."lineKind" = ${principalLine} THEN ${itemCost} ELSE ${sharedCost} END AS "costComponent",
          false AS "allocationIncomplete", ${expensePackCount("e")} AS "packCount", e."future",
          e."date" AS "expenseDate", e."purchaseId", e."projectId", e."productId",
          p."date" AS "purchaseDate", p."vendorId"
        FROM "Vendor" s
        JOIN "Purchase" p ON p."vendorId" = s."id" AND ${notDeleted("p")}
        JOIN "Expense" e ON e."purchaseId" = p."id" AND ${notDeleted("e")}
        WHERE s."shortcode" = ${input.sourceId} AND ${notDeleted("s")}
      )`;
    }
    if (input.relationKey.startsWith("purchase.")) {
      return sql`scoped_expenses AS (
        SELECT e."id" AS "expenseId", (e."costMinor" / 100.0) AS "cost",
          CASE WHEN e."lineKind" = ${principalLine} THEN ${itemCost} ELSE ${sharedCost} END AS "costComponent",
          false AS "allocationIncomplete", ${expensePackCount("e")} AS "packCount", e."future",
          e."date" AS "expenseDate", e."purchaseId", e."projectId", e."productId",
          p."date" AS "purchaseDate", p."vendorId"
        FROM "Purchase" p
        JOIN "Expense" e ON e."purchaseId" = p."id" AND ${notDeleted("e")}
        WHERE p."shortcode" = ${input.sourceId} AND ${notDeleted("p")}
      )`;
    }
    if (input.relationKey.startsWith("product.")) {
      return sql`scoped_expenses AS (
        SELECT e."id" AS "expenseId", (e."costMinor" / 100.0) AS "cost",
          CASE WHEN e."lineKind" = ${principalLine} THEN ${itemCost} ELSE ${sharedCost} END AS "costComponent",
          false AS "allocationIncomplete", ${expensePackCount("e")} AS "packCount", e."future",
          e."date" AS "expenseDate", e."purchaseId", e."projectId", e."productId",
          p."date" AS "purchaseDate", p."vendorId"
        FROM "Product" s
        JOIN "Expense" e ON e."productId" = s."id" AND ${notDeleted("e")}
        LEFT JOIN "Purchase" p ON p."id" = e."purchaseId" AND ${notDeleted("p")}
        WHERE s."shortcode" = ${input.sourceId} AND ${notDeleted("s")}
          AND (e."purchaseId" IS NULL OR p."id" IS NOT NULL)
      )`;
    }
    const projects = sql`SELECT id FROM "Project"
      WHERE shortcode = ${input.sourceId} AND ${notDeleted("Project")}`;
    const descendants = input.includeSubProjects
      ? sql`UNION ALL SELECT child.id FROM "Project" child
        JOIN project_scope parent ON child."parentProjectId" = parent.id
        WHERE ${notDeleted("child")}`
      : sql``;
    const { expenseDerivedReadSql, expenseProjectCandidateIdsSql } =
      await loadRelatedViewDomainHooks();
    const allocation = expenseDerivedReadSql("projects", {
      expenseIds: {
        select: expenseProjectCandidateIdsSql(
          sql`SELECT id FROM project_scope`,
        ),
      },
    });
    return sql`project_scope AS (${projects} ${descendants}), scoped_expenses AS (
      SELECT e."id" AS "expenseId",
        (allocation."attributedCents"::bigint / 100.0) AS "cost",
        CASE WHEN allocation.basis = ${principalLine} THEN ${itemCost} ELSE ${sharedCost} END AS "costComponent",
        allocation.incomplete AS "allocationIncomplete",
        ${expensePackCount("e")} AS "packCount", e."future",
        e."date" AS "expenseDate", e."purchaseId", allocation."projectId", e."productId",
        p."date" AS "purchaseDate", p."vendorId"
      FROM project_scope scope
      JOIN (${allocation}) allocation ON allocation."projectId" = scope.id
      JOIN "Expense" e ON e."id" = allocation."expenseId" AND ${notDeleted("e")}
      LEFT JOIN "Purchase" p ON p."id" = e."purchaseId" AND ${notDeleted("p")}
      WHERE e."purchaseId" IS NULL OR p."id" IS NOT NULL
    )`;
  })();
  // Gallery photos and a vendor logo are all attachments (ADR 0006).
  const imageJoin = definition.imageTarget
    ? sql`LEFT JOIN LATERAL (
        SELECT i."id", i."key", i."filename", i."contentType"
        FROM "EntityAttachment" ti
        JOIN "Image" i ON i."id" = ti."imageId" AND ${notDeleted("i")}
        WHERE ti."entityId" = t."id"
          AND ${notDeleted("ti")}
          AND ${displayableImageSql("i")}
        ORDER BY ti."sortOrder", ti."createdAt", ti."id"
        LIMIT 1
      ) img ON TRUE`
    : sql``;
  const targetValid = definition.nullTargetSource
    ? sql`(se.${sql.identifier(definition.nullTargetSource)} IS NULL OR t."id" IS NOT NULL)`
    : sql`true`;
  const search = input.search?.trim();
  const sort = input.sort ?? {
    field: "latestActivity" as const,
    direction: "desc" as const,
  };
  const sortColumn = {
    target: `COALESCE("targetLabel", '')`,
    latestActivity: `"latestActivity"`,
    netSpend: `"netSpend"`,
    purchaseCount: `"purchaseCount"`,
    expenseCount: `"expenseCount"`,
    knownAcquiredUnits: `"knownAcquiredUnits"`,
  }[sort.field];
  const imageColumns = definition.imageTarget
    ? sql`img."id"::text AS "imageId", img."key" AS "imageKey", img."filename" AS "imageFilename", img."contentType" AS "imageContentType"`
    : sql`NULL::text AS "imageId", NULL::text AS "imageKey", NULL::text AS "imageFilename", NULL::text AS "imageContentType"`;
  const query = sql`
    WITH RECURSIVE ${scope}, targeted AS (
      SELECT se.*, t."shortcode" AS "targetId", t."name" AS "targetLabel", ${imageColumns}
      FROM scoped_expenses se
      ${sql.raw(definition.targetJoin)}
      ${imageJoin}
      WHERE ${targetValid}
        ${search ? sql`AND t."name" ILIKE ${ilikeContains(search)}` : sql``}
    ), grouped AS (
      SELECT
        "targetId", "targetLabel", "imageId", "imageKey", "imageFilename", "imageContentType",
        count(DISTINCT "expenseId")::int AS "expenseCount",
        count(DISTINCT "purchaseId")::int AS "purchaseCount",
        count(DISTINCT "expenseId") FILTER (WHERE "cost" IS NULL)::int AS "unpricedExpenseCount",
        COALESCE(sum("cost") FILTER (WHERE "costComponent" = ${itemCost}), 0)::float8 AS "itemSpend",
        COALESCE(sum("cost") FILTER (WHERE "costComponent" = ${sharedCost}), 0)::float8 AS "sharedChargeSpend",
        COALESCE(sum("cost"), 0)::float8 AS "netSpend",
        COALESCE(bool_or("allocationIncomplete"), false) AS "incomplete",
        max(COALESCE("purchaseDate", "expenseDate"))::text AS "latestActivity",
        COALESCE(sum(abs("packCount")) FILTER (WHERE "cost" > 0 AND ${sql.raw(actualExpenseSql("targeted"))} AND "packCount" IS NOT NULL), 0)::double precision AS "knownAcquiredUnits",
        count(DISTINCT "expenseId") FILTER (WHERE "cost" > 0 AND ${sql.raw(actualExpenseSql("targeted"))} AND "packCount" IS NULL)::int AS "unknownAcquisitionQuantityCount"
      FROM targeted
      GROUP BY "targetId", "targetLabel", "imageId", "imageKey", "imageFilename", "imageContentType"
    ), totals AS (
      SELECT
        count(DISTINCT "expenseId")::int AS "totalExpenseCount",
        count(DISTINCT "purchaseId")::int AS "totalPurchaseCount",
        count(DISTINCT "expenseId") FILTER (WHERE "cost" IS NULL)::int AS "totalUnpricedExpenseCount",
        COALESCE(sum("cost") FILTER (WHERE "costComponent" = ${itemCost}), 0)::float8 AS "totalItemSpend",
        COALESCE(sum("cost") FILTER (WHERE "costComponent" = ${sharedCost}), 0)::float8 AS "totalSharedChargeSpend",
        COALESCE(sum("cost"), 0)::float8 AS "totalNetSpend",
        COALESCE(bool_or("allocationIncomplete"), false) AS "totalIncomplete",
        COALESCE(sum(abs("packCount")) FILTER (WHERE "cost" > 0 AND ${sql.raw(actualExpenseSql("targeted"))} AND "packCount" IS NOT NULL), 0)::double precision AS "totalKnownAcquiredUnits",
        count(DISTINCT "expenseId") FILTER (WHERE "cost" > 0 AND ${sql.raw(actualExpenseSql("targeted"))} AND "packCount" IS NULL)::int AS "totalUnknownAcquisitionQuantityCount"
      FROM targeted
    ), paged AS (
      SELECT grouped.*, true AS "isPageRow"
      FROM grouped
      ORDER BY ${sql.raw(sortColumn)} ${sql.raw(sort.direction.toUpperCase())} NULLS LAST, "targetLabel", "targetId"
      LIMIT ${input.limit} OFFSET ${input.offset}
    )
    SELECT paged.*, totals.*, (SELECT count(*)::int FROM grouped) AS "count"
    FROM totals LEFT JOIN paged ON TRUE
  `;
  const result = await getDb(db).execute(query, "objects");
  const rows = summaryRowSchema.array().parse(result);
  const first = rows[0];
  const zeroTotals = {
    expenseCount: 0,
    purchaseCount: 0,
    unpricedExpenseCount: 0,
    itemSpend: 0,
    sharedChargeSpend: 0,
    netSpend: 0,
    incomplete: false,
    knownAcquiredUnits: 0,
    unknownAcquisitionQuantityCount: 0,
  };
  const totals = first
    ? {
        expenseCount: Number(first.totalExpenseCount),
        purchaseCount: Number(first.totalPurchaseCount),
        unpricedExpenseCount: Number(first.totalUnpricedExpenseCount),
        itemSpend: Number(first.totalItemSpend),
        sharedChargeSpend: Number(first.totalSharedChargeSpend),
        netSpend: Number(first.totalNetSpend),
        incomplete: first.totalIncomplete ?? false,
        knownAcquiredUnits: Number(first.totalKnownAcquiredUnits),
        unknownAcquisitionQuantityCount: Number(
          first.totalUnknownAcquisitionQuantityCount,
        ),
      }
    : zeroTotals;
  const count = first ? Number(first.count) : 0;
  const pageRows = rows.filter((row) => row.isPageRow);
  return {
    data: pageRows.map((row) => ({
      target:
        row.targetId && row.targetLabel
          ? {
              entity: definition.targetEntity,
              id: row.targetId,
              label: row.targetLabel,
              image:
                row.imageId &&
                row.imageKey &&
                row.imageFilename &&
                row.imageContentType
                  ? {
                      id: row.imageId,
                      url: getR2PublicUrl(row.imageKey),
                      filename: row.imageFilename,
                      contentType: row.imageContentType,
                    }
                  : null,
            }
          : null,
      expenseCount: Number(row.expenseCount),
      purchaseCount: Number(row.purchaseCount),
      unpricedExpenseCount: Number(row.unpricedExpenseCount),
      itemSpend: Number(row.itemSpend),
      sharedChargeSpend: Number(row.sharedChargeSpend),
      netSpend: Number(row.netSpend),
      incomplete: row.incomplete ?? false,
      latestActivity: row.latestActivity,
      knownAcquiredUnits: Number(row.knownAcquiredUnits),
      unknownAcquisitionQuantityCount: Number(
        row.unknownAcquisitionQuantityCount,
      ),
    })),
    count,
    totals,
    nextOffset:
      input.offset + pageRows.length < count
        ? input.offset + pageRows.length
        : null,
  };
}

/**
 * Server-side predicates for the structured relation trio on an entity list.
 * Repositories append these to their normal where-clause conditions, keeping
 * pagination/counts honest while sharing the exact same curated joins as the
 * preview endpoint.
 */
export function relatedWhereConditions<TFilters extends object>(
  source: Entity,
  filters: TFilters,
  sourceId: SQLWrapper,
): SQL[] {
  const filterValues = new Map(Object.entries(filters));
  return relatedViewRegistry
    .filter((view) => view.source === source)
    .flatMap((definition) => {
      const view = sqlRelatedView(definition.key);
      const prefix = relatedFilterPrefix(definition);
      const rawIds = filterValues.get(`${prefix}Id`);
      const parsedIds = relatedIdsFilterSchema.safeParse(rawIds);
      const ids = parsedIds.success
        ? Array.isArray(parsedIds.data)
          ? parsedIds.data
          : [parsedIds.data]
        : undefined;
      const presence = filterValues.get(`${prefix}PresenceFilter`);
      const rawSearch = filterValues.get(`${prefix}Search`);
      const parsedSearch = relatedSearchFilterSchema.safeParse(rawSearch);
      const search = parsedSearch.success ? parsedSearch.data : undefined;
      if (!ids && presence !== "has" && presence !== "none" && !search) {
        return [];
      }
      const exists = (extra?: SQL) => sql`EXISTS (
        SELECT 1
        FROM ${sql.raw(`"${view.sourceTable}"`)} s
        ${compiledFilterJoins(definition.key, extra)}
        WHERE s."id" = ${sourceId}
          AND ${notDeleted("s")}
          ${extra ? sql`AND ${extra}` : sql``}
      )`;
      // Compare against the CANONICAL code. Shortcodes are accepted in any
      // casing and with legacy prefixes (`parseShortcode` uppercases and
      // remaps), but the stored column only ever holds the canonical form — so
      // a raw `IN (...)` silently misses `?parentTaskId=tsk-abcd`. A code that
      // doesn't parse at all is kept as-is: it matches nothing, which is the
      // right answer for an unresolvable filter and keeps this predicate's
      // failure direction safe (it ANDs, so it can never widen the query).
      const canonicalIds = ids?.map(
        (id) => parseShortcode(id)?.shortcode ?? id,
      );
      const toggle = entitySubtreeToggle(source)(`${prefix}Id`);
      const includeDescendants =
        toggle !== undefined &&
        (filterValues.get(toggle.key) === true ||
          (filterValues.get(toggle.key) === undefined && toggle.default));
      const exact = canonicalIds
        ? canonicalIds.length === 0
          ? sql`false`
          : exists(
              includeDescendants && isHierarchyEntity(definition.target)
                ? sql`t."id" IN ${requestedIdsSql(definition.target, canonicalIds, true)}`
                : sql`t."shortcode" = ANY(${textArrayParam(canonicalIds)})`,
            )
        : undefined;
      const presencePredicate =
        presence === "has"
          ? exists()
          : presence === "none"
            ? sql`NOT ${exists()}`
            : undefined;
      const identity =
        exact && presencePredicate
          ? or(exact, presencePredicate)
          : (exact ?? presencePredicate);
      const name = search
        ? exists(sql`${sql.raw(view.label)} ILIKE ${ilikeContains(search)}`)
        : undefined;
      const condition = and(identity, name);
      return condition ? [condition] : [];
    });
}
