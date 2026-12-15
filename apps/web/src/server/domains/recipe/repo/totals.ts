import type { RecipeId } from "@cubby/schemas/identifiers";
/**
 * Persistence + invalidation for precomputed recipe cost and nutrition totals.
 * Totals live in the `Recipe.totals` jsonb. Recipe and product writes clear
 * `totalsComputedAt`. The recipes Job also refreshes older calculation versions.
 */
import {
  NUTRITION_TOTALS_CALCULATION_VERSION,
  toStoredTotals,
} from "@cubby/schemas/nutrition";
import type { StoredRecipeTotals } from "@cubby/schemas/recipe-shared";
import { retryWithBackoff } from "@cubby/shared/retry";
import { and, asc, count, eq, gt, inArray, sql } from "drizzle-orm";

import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import {
  repositoryQueries as unwrapDb,
  repositoryTransaction as withTransaction,
  repositoryTransactionOn as withTransactionOn,
} from "~/server/db/repository-access.boundary";
import { recipe } from "~/server/db/retained-tables";
import { isPgDeadlock } from "~/server/errors/db-errors";
import { recordChange } from "~/server/generic/changes/repo/change";
import { TraceNames, withTrace } from "~/server/observability/tracing";

/**
 * Mark stored decision totals stale for planned occurrences of `recipeIds`
 * without touching `MealRecipe.updatedAt`. Kept inline so `totals.ts` stays
 * inside the repository-only typecheck boundary.
 */
const markDecisionTotalsStaleForRecipes = async (
  db: Database | DrizzleTransaction,
  recipeIds: readonly RecipeId[],
): Promise<number> => {
  if (recipeIds.length === 0) return 0;
  const result = await unwrapDb(db).execute<{ id: string }>(sql`
    UPDATE "MealRecipe" mr
    SET "decisionTotalsComputedAt" = NULL
    WHERE mr."recipeId" = ANY(${uuidArrayParam(recipeIds)})
      AND mr."decisionTotals" IS NOT NULL
      AND mr."decisionTotalsComputedAt" IS NOT NULL
      AND ${notDeleted("mr")}
    RETURNING mr.id`);
  return result.rows.length;
};

const retryTopLevelDeadlock = <T>(
  db: Database | DrizzleTransaction,
  run: () => Promise<T>,
): Promise<T> => {
  if ("rollback" in unwrapDb(db)) return run();
  return retryWithBackoff(run, {
    delayFor: (result, attempt) =>
      !result.ok && isPgDeadlock(result.error) && attempt < 3
        ? 25 + attempt * 50
        : null,
  });
};

const recipeTotalsUseCurrentVersion = sql`(${recipe.totals} ->> 'calculationVersion') IS NOT DISTINCT FROM ${String(NUTRITION_TOTALS_CALCULATION_VERSION)}`;
const recipeTotalsAreStale = sql`(${recipe.totalsComputedAt} IS NULL OR NOT (${recipeTotalsUseCurrentVersion}))`;

/**
 * Persist computed totals for one or many recipes in one raw `UPDATE ... FROM
 * (VALUES ...)`, stamping them fresh without touching `Recipe.updatedAt`.
 *
 * Avoid the Drizzle update builder here: the schema's `$onUpdate` hook adds
 * `updatedAt = now()` to every update, but recomputing derived totals is not a
 * user-visible recipe edit. The `VALUES` shape also binds each id once instead
 * of duplicating ids across a `CASE ... WHERE id IN (...)` statement.
 */
const updateRecipeTotalsBatch = async (
  db: Database | DrizzleTransaction,
  entries: ReadonlyArray<{ id: RecipeId; totals: StoredRecipeTotals }>,
): Promise<RecipeId[]> => {
  if (entries.length === 0) return [];
  const computedAt = new Date();
  const values = sql.join(
    entries.map(
      (e) =>
        sql`(${e.id}::uuid, ${JSON.stringify(toStoredTotals(e.totals))}::jsonb)`,
    ),
    sql`, `,
  );
  // Compare the full stored JSON, including evidence, before notifying readers.
  const changed = await unwrapDb(db).execute<{
    id: RecipeId;
    changed: boolean;
  }>(sql`
    WITH input(id, totals) AS (VALUES ${values}), previous AS MATERIALIZED (
      SELECT ${recipe.id} AS id, ${recipe.totals} AS totals,
        ${recipe.totalsComputedAt} IS NULL AS stale
      FROM ${recipe} JOIN input ON ${recipe.id} = input.id
      ORDER BY ${recipe.id} ASC
      FOR NO KEY UPDATE OF ${recipe}
    )
    UPDATE ${recipe}
    SET
      ${sql.identifier("totals")} = v.totals,
      ${sql.identifier("totalsComputedAt")} = ${computedAt},
      ${sql.identifier("totalsPublishedAt")} = ${computedAt}
    FROM input v, previous
    WHERE ${recipe.id} = v.id AND previous.id = v.id
    RETURNING "Recipe".id, (previous.totals IS DISTINCT FROM v.totals OR previous.stale) AS changed
  `);
  const changedIds = changed.rows
    .filter((row) => row.changed)
    .map((row) => row.id);
  if (changedIds.length > 0) {
    await recordChange(db, {
      kind: "projection",
      categories: ["recipe"],
    });
  }
  // Decisions can pick an option the recipe's own totals never read, so a
  // recomputed recipe owes its planned occurrences a refresh even when its
  // totals came out equal.
  await markDecisionTotalsStaleForRecipes(
    db,
    entries.map((entry) => entry.id),
  );
  return changedIds;
};

/**
 * Stamp recipes fresh without rewriting the `totals` jsonb payload. Used when a
 * recompute proves the persisted totals are already correct.
 */
const markRecipeTotalsFresh = async (
  db: Database | DrizzleTransaction,
  ids: RecipeId[],
): Promise<RecipeId[]> => {
  if (ids.length === 0) return [];
  const computedAt = new Date();
  const changed = await unwrapDb(db).execute<{
    id: RecipeId;
    changed: boolean;
  }>(sql`
    WITH previous AS MATERIALIZED (
      SELECT ${recipe.id} AS id, ${recipe.totalsComputedAt} IS NULL AS stale
      FROM ${recipe}
      WHERE ${recipe.id} = ANY(${uuidArrayParam(ids)})
        AND ${recipeTotalsUseCurrentVersion}
      ORDER BY ${recipe.id} ASC
      FOR NO KEY UPDATE OF ${recipe}
    )
    UPDATE ${recipe}
    SET ${sql.identifier("totalsComputedAt")} = ${computedAt},
      ${sql.identifier("totalsPublishedAt")} = ${computedAt}
    FROM previous
    WHERE ${recipe.id} = previous.id
    RETURNING "Recipe".id, previous.stale AS changed
  `);
  if (changed.rows.some((row) => row.changed))
    await recordChange(db, { kind: "projection", categories: ["recipe"] });
  return changed.rows.filter((row) => row.changed).map((row) => row.id);
};

/** Persist stale totals; the next catch-up or snapshot pass rebuilds them from current sources. */
export const markRecipesStale = async (
  db: Database | DrizzleTransaction,
  ids: RecipeId[],
): Promise<void> => {
  if (!ids.length) return;
  await retryTopLevelDeadlock(db, () =>
    withTransactionOn(db, async (tx) => {
      await unwrapDb(tx).execute(sql`
        WITH locked AS MATERIALIZED (
          SELECT ${recipe.id} AS id
          FROM ${recipe}
          WHERE ${recipe.id} = ANY(${uuidArrayParam(ids)}) AND ${notDeleted(recipe)}
          ORDER BY ${recipe.id} ASC
          FOR NO KEY UPDATE OF ${recipe}
        )
        UPDATE ${recipe}
        SET "totalsComputedAt" = NULL
        FROM locked
        WHERE ${recipe.id} = locked.id
      `);
      await markDecisionTotalsStaleForRecipes(tx, ids);
      await recordChange(tx, { kind: "source", categories: ["recipe"] });
    }),
  );
};

/** Count active recipes whose derived totals are missing or stale. */
export const countStaleRecipeTotals = async (
  db: Database | DrizzleTransaction,
): Promise<number> => {
  const [row] = await unwrapDb(db)
    .select({ n: count() })
    .from(recipe)
    .where(and(recipeTotalsAreStale, notDeleted(recipe)));
  return row?.n ?? 0;
};

/** Read stored staleness without scheduling or recomputing a recipe. */
export const selectStaleRecipeIds = async (
  db: Database | DrizzleTransaction,
  ids: RecipeId[],
): Promise<RecipeId[]> => {
  if (ids.length === 0) return [];
  const rows = await unwrapDb(db)
    .select({ id: recipe.id })
    .from(recipe)
    .where(
      and(inArray(recipe.id, ids), recipeTotalsAreStale, notDeleted(recipe)),
    );
  return rows.map((r) => r.id);
};

/** Persisted totals state for one recipe (explain endpoint). Null = not found. */
export const getRecipeTotalsState = async (
  db: Database | DrizzleTransaction,
  id: RecipeId,
): Promise<{
  totals: StoredRecipeTotals | null;
  totalsComputedAt: Date | null;
} | null> =>
  withTrace(TraceNames.db("recipe.getRecipeTotalsState"), async (span) => {
    span.setAttribute("db.table", "recipe");
    const [row] = await unwrapDb(db)
      .select({
        totals: recipe.totals,
        totalsComputedAt: recipe.totalsComputedAt,
      })
      .from(recipe)
      .where(and(eq(recipe.id, id), notDeleted(recipe)))
      .limit(1);
    return row ?? null;
  });

/** All active recipe ids — for a full backfill/recompute. */
export const selectAllActiveRecipeIds = async (
  db: Database | DrizzleTransaction,
): Promise<RecipeId[]> =>
  withTrace(TraceNames.db("recipe.selectAllActiveRecipeIds"), async (span) => {
    span.setAttribute("db.table", "recipe");
    const rows = await unwrapDb(db)
      .select({ id: recipe.id })
      .from(recipe)
      .where(notDeleted(recipe));
    span.setAttribute("db.result_count", rows.length);
    return rows.map((r) => r.id);
  });

/** One keyset-ordered page of active recipe ids plus the live catalog count. */
export const selectActiveRecipeIdPage = async (
  db: Database | DrizzleTransaction,
  { afterId, limit }: { afterId?: RecipeId; limit: number },
): Promise<{ ids: RecipeId[]; total: number; hasMore: boolean }> =>
  withTrace(TraceNames.db("recipe.selectActiveRecipeIdPage"), async (span) => {
    span.setAttribute("db.table", "recipe");
    const [rows, totalRows] = await Promise.all([
      unwrapDb(db)
        .select({ id: recipe.id })
        .from(recipe)
        .where(
          afterId
            ? and(notDeleted(recipe), gt(recipe.id, afterId))
            : notDeleted(recipe),
        )
        .orderBy(asc(recipe.id))
        .limit(limit + 1),
      unwrapDb(db)
        .select({ n: count() })
        .from(recipe)
        .where(notDeleted(recipe)),
    ]);
    const hasMore = rows.length > limit;
    const ids = rows.slice(0, limit).map((r) => r.id);
    const total = totalRows[0]?.n ?? 0;
    span.setAttributes({
      "db.result_count": ids.length,
      "recipe.total": total,
      "page.has_more": hasMore,
    });
    return { ids, total, hasMore };
  });

/**
 * All active recipe ids whose totals are missing or stale — the id-returning
 * sibling of {@link countStaleRecipeTotals}. Used to seed a stale-only
 * recompute pass; timestamp-stale rows use the partial index.
 */
export const selectAllStaleRecipeIds = async (
  db: Database | DrizzleTransaction,
): Promise<RecipeId[]> => {
  const rows = await unwrapDb(db)
    .select({ id: recipe.id })
    .from(recipe)
    .where(and(recipeTotalsAreStale, notDeleted(recipe)));
  return rows.map((r) => r.id);
};

/** Publish prepared totals; the derived drain's publication fences the transaction. */
export const commitRecipeTotals = async (
  db: Database,
  input: {
    updates: ReadonlyArray<{ id: RecipeId; totals: StoredRecipeTotals }>;
    freshOnlyIds: RecipeId[];
    validateInputs?: (tx: DrizzleTransaction) => Promise<void>;
  },
): Promise<RecipeId[]> => {
  return retryTopLevelDeadlock(db, () =>
    withTransaction(db, async (tx) => {
      await input.validateInputs?.(tx);
      if (input.updates.length > 0 && input.freshOnlyIds.length > 0) {
        const allIds = [
          ...new Set([
            ...input.updates.map((entry) => entry.id),
            ...input.freshOnlyIds,
          ]),
        ];
        await unwrapDb(tx).execute(sql`
          SELECT ${recipe.id}
          FROM ${recipe}
          WHERE ${recipe.id} = ANY(${uuidArrayParam(allIds)})
          ORDER BY ${recipe.id} ASC
          FOR NO KEY UPDATE OF ${recipe}
        `);
      }
      const updated = await updateRecipeTotalsBatch(tx, input.updates);
      const fresh = await markRecipeTotalsFresh(tx, input.freshOnlyIds);
      // Timestamp-only recalculations must not keep cyclic dependencies dirty.
      return [...new Set([...updated, ...fresh])];
    }),
  );
};
