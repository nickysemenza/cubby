import { createHash } from "node:crypto";

import { entitySchema } from "@cubby/schemas/entity-core";
import {
  parseShortcodeFor,
  type ExpenseId,
  expenseShortcode,
  spendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import { impliedProductFeature } from "@cubby/schemas/product";
import { purchaseSpendingCategoryOrigin } from "@cubby/schemas/purchase-fields";
import { SUGGESTED_CATEGORY_LABEL } from "@cubby/schemas/spending-classification";
import {
  spendingClassificationReviewApplyInput,
  spendingClassificationReviewInput,
  spendingClassificationReviewPreview,
  type SpendingClassificationReviewApplyInput,
  type SpendingClassificationReviewInput,
} from "@cubby/schemas/spending-classification-review";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import {
  expensesSuggestedIntoSql,
  spendingClassificationRevision,
  type ExpenseSpendingCategoryResolutionDraft,
} from "~/domains/expense/server/repo/expense-category-resolution";
import {
  expenseDerivedReadSql,
  loadExpenseJointAllocations,
} from "~/domains/expense/server/repo/expense-derived-read";
import {
  parseExpenseJointAllocationRows,
  type ExpenseJointAllocationRawRow,
  type ExpenseJointAllocationRow,
} from "~/domains/expense/server/repo/expense-project-allocation";
import { validateProductPolicy } from "~/domains/expense/server/repo/inheritance-validation";
import {
  assertAssignableProductCategory,
  assertValidParent,
  getCategoryFeature,
  updateProductCategory,
} from "~/domains/product-category/server/repo/product-category";
import { externalIdsContainIsbn } from "~/domains/product/server/repo/update-helpers";
import { purchaseDigestJsonSql } from "~/domains/purchase/server/repo/purchase-digest-sql";
import {
  assertAssignableSpendingCategory,
  countDirectSpendingCategoryAssignments,
} from "~/domains/spending-category/server/repo/assignable";
import {
  assertReviewedSpendingClassification,
  withReviewedSpendingClassification,
} from "~/domains/spending-category/server/repo/spending-classification-review-authorization";
import { updateVendor } from "~/domains/vendor/server/repo/vendor";
import type { Database } from "~/server/db";
import { chainReachSql } from "~/server/db/computed/declared-chain";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { unwrapDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  expense,
  product,
  productCategory,
  entityExternalId,
  spendingCategory,
} from "~/server/db/schema";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { preloadEntityRuntime } from "~/server/entity-kernel/plugins";
import { constraintViolation } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import { assertClassificationPolicies } from "./classification-field-policy";
import { lockLiveSpendingCategories } from "./spending-category";
import { assertSuggestionsUnchanged } from "./unconfirmed-categories";

const digest = (serialized: string) =>
  createHash("sha256").update(serialized).digest("hex");

type ExpenseReview = Extract<
  SpendingClassificationReviewInput,
  { action: "expenses" | "expenseAssignments" }
>;

function assignmentsFor(request: ExpenseReview) {
  return request.action === "expenses"
    ? request.expenseIds.map((expenseId) => ({
        expenseId,
        spendingCategoryId: request.spendingCategoryId,
      }))
    : request.assignments;
}

async function draftFor(
  db: Database,
  request: SpendingClassificationReviewInput,
): Promise<ExpenseSpendingCategoryResolutionDraft> {
  if (request.action === "products") {
    const categoryId = await resolveOrThrow(
      db,
      "productCategory",
      request.productCategoryId,
    );
    await assertAssignableProductCategory(db, categoryId);
    const targetFeature = await getCategoryFeature(db, categoryId);
    const ids = await resolveAllOrThrow(db, "product", request.productIds);
    const currentRows = await unwrapDb(db)
      .select({
        product,
        feature: effectiveFieldSql<string | null>(
          "productCategory",
          "feature",
          { id: sql`${product.categoryId}` },
        ),
      })
      .from(product)
      .where(
        and(
          sql`${product.id} = ANY(${uuidArrayParam(ids)})`,
          notDeleted(product),
        ),
      );
    const externalIds = await unwrapDb(db)
      .select()
      .from(entityExternalId)
      .where(
        and(
          sql`${entityExternalId.entityId} = ANY(${uuidArrayParam(ids)})`,
          eq(entityExternalId.entityKind, "product"),
          notDeleted(entityExternalId),
        ),
      );
    const byId = new Map(currentRows.map((row) => [row.product.id, row]));
    const products = ids.map((id) => {
      const current = byId.get(id);
      if (!current) return constraintViolation("Product is no longer live.");
      if ((current.feature === "food") !== (targetFeature === "food"))
        constraintViolation(
          "A reviewed spending reassignment cannot change the Food feature; Project and Trade impact require a separate review.",
        );
      const requiredFeature = impliedProductFeature({
        fdc_id: current.product.fdc_id,
        ingredientId: current.product.ingredientId,
        hasIsbn: externalIdsContainIsbn(
          externalIds.filter((entry) => entry.entityId === id),
        ),
      });
      if (requiredFeature !== null && targetFeature !== requiredFeature)
        constraintViolation(
          "The reviewed category conflicts with the Product identity feature.",
        );
      return { id, categoryId };
    });
    return { products };
  }
  if (request.action === "productCategory") {
    const id = await resolveOrThrow(
      db,
      "productCategory",
      request.productCategoryId,
    );
    const parentId =
      request.parentId === undefined
        ? undefined
        : request.parentId === null
          ? null
          : await resolveOrThrow(db, "productCategory", request.parentId);
    if (parentId !== undefined) {
      await assertValidParent(db, id, parentId);
      const [current] = await unwrapDb(db)
        .select({
          parentId: productCategory.parentId,
          feature: productCategory.feature,
        })
        .from(productCategory)
        .where(and(eq(productCategory.id, id), notDeleted(productCategory)));
      if (!current)
        return constraintViolation("Product category is no longer live.");
      if (
        current.parentId !== parentId &&
        current.feature === null &&
        ((await getCategoryFeature(db, id)) === "food") !==
          ((await getCategoryFeature(db, parentId)) === "food")
      ) {
        // A descendant's own feature stops inheritance from the moved root.
        // Only Products whose chain crosses that root can change Food status.
        const affected = await unwrapDb(db).execute(
          sql`
          WITH RECURSIVE unbound AS (
            SELECT c.id FROM "ProductCategory" c
            WHERE c.id = ${id}::uuid AND ${notDeleted("c")} AND c.feature IS NULL
            UNION
            SELECT c.id FROM "ProductCategory" c JOIN unbound u ON c."parentId" = u.id
            WHERE ${notDeleted("c")} AND c.feature IS NULL
          )
          SELECT 1 FROM "Product" p WHERE ${notDeleted("p")}
            AND p."categoryId" IN (SELECT id FROM unbound) LIMIT 1
        `,
          "objects",
        );
        if (affected.length)
          constraintViolation(
            "A reviewed spending reassignment cannot change the Food feature; Project and Trade impact require a separate review.",
          );
      }
    }
    const spendingCategoryId = request.spendingCategoryId
      ? await resolveOrThrow(db, "spendingCategory", request.spendingCategoryId)
      : null;
    await assertAssignableSpendingCategory(db, spendingCategoryId);
    return {
      productCategories: [
        {
          id,
          ...(parentId === undefined ? {} : { parentId }),
          spendingCategoryMode: request.spendingCategoryMode,
          spendingCategoryId,
        },
      ],
    };
  }
  if (request.action === "vendor") {
    const defaultSpendingCategoryId = request.defaultSpendingCategoryId
      ? await resolveOrThrow(
          db,
          "spendingCategory",
          request.defaultSpendingCategoryId,
        )
      : null;
    await assertAssignableSpendingCategory(db, defaultSpendingCategoryId);
    return {
      vendors: [
        {
          id: await resolveOrThrow(db, "vendor", request.vendorId),
          spendingProfile: request.spendingProfile,
          defaultSpendingCategoryId,
        },
      ],
    };
  }
  if (request.action === "spendingCategoryMerge") {
    const keepId = await resolveOrThrow(db, "spendingCategory", request.keepId);
    const loserIds = await resolveAllOrThrow(
      db,
      "spendingCategory",
      request.mergeIds,
    );
    const [keeper] = await unwrapDb(db)
      .select({
        name: spendingCategory.name,
        shortcode: spendingCategory.shortcode,
        groupOnly: spendingCategory.groupOnly,
      })
      .from(spendingCategory)
      .where(and(eq(spendingCategory.id, keepId), notDeleted(spendingCategory)))
      .limit(1);
    if (keeper?.groupOnly) {
      const counts = await countDirectSpendingCategoryAssignments(db, loserIds);
      if (
        counts.expenses > 0 ||
        counts.purchases > 0 ||
        counts.vendors > 0 ||
        counts.productCategories > 0
      ) {
        constraintViolation(
          `Cannot merge direct assignments into group-only spending category ${keeper.name} (${keeper.shortcode}). Reassign them to a child category first.`,
        );
      }
    }
    const categoryRedirects = loserIds.map((id) => ({ id, keepId }));
    return { categoryRedirects };
  }
  if (
    request.action === "expenses" ||
    request.action === "expenseAssignments"
  ) {
    const assignments = assignmentsFor(request);
    const ids = await resolveAllOrThrow(
      db,
      "expense",
      assignments.map((row) => row.expenseId),
    );
    const rows = await unwrapDb(db)
      .select({ id: expense.id, lineKind: expense.lineKind })
      .from(expense)
      .where(
        and(
          sql`${expense.id} = ANY(${uuidArrayParam(ids)})`,
          notDeleted(expense),
        ),
      );
    const lineKinds = new Map(rows.map((row) => [row.id, row.lineKind]));
    for (const [index, { spendingCategoryId }] of assignments.entries()) {
      const id = ids[index]!;
      const lineKind = lineKinds.get(id);
      if (!lineKind) return constraintViolation("Expense is no longer live.");
      assertClassificationPolicies("expense", {
        lineKind,
        spendingCategoryId,
      });
    }
    const codes = [
      ...new Set(
        assignments.flatMap((row) =>
          row.spendingCategoryId ? [row.spendingCategoryId] : [],
        ),
      ),
    ];
    const categoryIds = await resolveAllOrThrow(db, "spendingCategory", codes);
    for (const id of categoryIds)
      await assertAssignableSpendingCategory(db, id);
    const categories = new Map(
      codes.map((code, index) => [code, categoryIds[index]!]),
    );
    const expenses = assignments.map(({ spendingCategoryId }, index) => ({
      id: ids[index]!,
      spendingCategoryId: spendingCategoryId
        ? categories.get(spendingCategoryId)!
        : null,
    }));
    if (request.action === "expenseAssignments")
      await assertSuggestionsUnchanged(
        db,
        request.assignments.flatMap((row, index) => {
          const shown = request.acceptAllFrom
            ? row.spendingCategoryId
            : row.suggested;
          return shown === undefined ? [] : [{ id: ids[index]!, shown }];
        }),
        request.acceptAllFrom,
      );
    return { expenses };
  }
  const spendingCategoryId = request.spendingCategoryId
    ? await resolveOrThrow(db, "spendingCategory", request.spendingCategoryId)
    : null;
  await assertAssignableSpendingCategory(db, spendingCategoryId);
  const id = await resolveOrThrow(db, "purchase", request.purchaseId);
  const [row] = await unwrapDb(db).execute(
    sql`SELECT "spendingCategoryOrigin" AS origin FROM "Purchase" WHERE id=${id}::uuid AND ${notDeleted("Purchase")}`,
    "objects",
  );
  if (row?.origin !== "manual" && row?.origin !== "legacy")
    return constraintViolation(
      "The purchase default comes from its source. Edit the expense instead.",
    );
  return { purchases: [{ id, spendingCategoryId }] };
}

function allocationSnapshot(rows: ExpenseJointAllocationRow[]) {
  return rows
    .map((row) => ({
      ...row,
      sourceCents: row.sourceCents?.toString() ?? null,
      attributedCents: row.attributedCents?.toString() ?? null,
    }))
    .sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
    );
}

type CategoryTotals = Map<
  string | null,
  { name: string | null; cents: bigint }
>;

function addCategoryTotals(
  totals: CategoryTotals,
  rows: ExpenseJointAllocationRow[],
  sign: 1n | -1n,
) {
  for (const row of rows) {
    const key = row.spendingCategoryShortcode;
    totals.set(key, {
      name: row.spendingCategoryName,
      cents:
        (totals.get(key)?.cents ?? 0n) + sign * (row.attributedCents ?? 0n),
    });
  }
}

function allocationsByExpense(rows: ExpenseJointAllocationRow[]) {
  const values = new Map<string, string[]>();
  for (const row of rows) {
    const previous = values.get(row.expenseId) ?? [];
    previous.push(
      JSON.stringify([
        row.principalExpenseId,
        row.projectId,
        row.spendingCategoryId,
        row.attributedCents?.toString() ?? null,
        row.categoryIncomplete,
      ]),
    );
    values.set(row.expenseId, previous);
  }
  return new Map(
    [...values].map(([id, allocations]) => [
      id,
      JSON.stringify(allocations.sort()),
    ]),
  );
}

const expensesWhere = (
  rows: ExpenseJointAllocationRow[],
  predicate: (row: ExpenseJointAllocationRow) => boolean,
) => new Set(rows.filter(predicate).map((row) => row.expenseId)).size;
const uncategorized = (row: ExpenseJointAllocationRow) =>
  row.spendingCategoryId === null || row.categoryIncomplete;
const unpriced = (row: ExpenseJointAllocationRow) => row.sourceCents === null;

/**
 * Live Expenses whose resolution or allocation reads something the draft
 * replaces, widened to every live line of their Purchases because adjustment
 * lines take their principals' categories. The declared category chain
 * (`expense.spendingCategoryId.resolution.chain`) names every record a rung
 * or its eligibility guard reads: the Expense, its Purchase and Vendor, its
 * Product and that Product's category ancestors. A draft replaces only
 * Expense overrides, Product categories, ProductCategory mappings (read by
 * every descendant), Vendor policy, and references to merged
 * SpendingCategories, so an Expense that reaches none of them resolves and
 * allocates identically before and after the draft, and a later edit to it
 * cannot change this review's outcome. A superset is safe.
 */
async function affectedExpenseIds(
  db: Database,
  draft: ExpenseSpendingCategoryResolutionDraft,
): Promise<ExpenseId[]> {
  const ids = (rows: readonly { id: string }[] = []) =>
    rows.map((row) => row.id);
  if (draft.purchases?.length) {
    const result = await unwrapDb(db).execute<{ id: ExpenseId }>(
      sql`SELECT e.id FROM "Expense" e WHERE e."purchaseId" = ANY(${uuidArrayParam(ids(draft.purchases))}) AND ${notDeleted("e")} ORDER BY e.id`,
    );
    if (!result.rows.length)
      return constraintViolation(
        "This purchase has no live expenses to review.",
      );
    return result.rows.map((row) => row.id);
  }
  const reach = chainReachSql(
    "expense",
    "spendingCategoryId",
    {
      expense: ids(draft.expenses),
      product: ids(draft.products),
      productCategory: ids(draft.productCategories),
      vendor: ids(draft.vendors),
    },
    { entity: "spendingCategory", ids: ids(draft.categoryRedirects) },
  );
  // A suggestion names its category in Answer, outside the declared chain. One
  // into the kept category matters too: a veto on the merged one now blocks it.
  const suggested = draft.categoryRedirects?.length
    ? sql`OR e.id IN (${expensesSuggestedIntoSql(draft.categoryRedirects.flatMap(({ id, keepId }) => [id, keepId]))})`
    : sql``;
  const result = await unwrapDb(db).execute<{ id: ExpenseId }>(sql`
    WITH seed AS (
      SELECT e.id, e."purchaseId" FROM "Expense" e WHERE (e.id IN (${reach}) ${suggested})
    )
    SELECT e.id FROM "Expense" e
    WHERE ${notDeleted("e")} AND (e.id IN (SELECT id FROM seed)
      OR e."purchaseId" IN (SELECT "purchaseId" FROM seed))
    ORDER BY e.id
  `);
  return result.rows.map((row) => row.id);
}

const householdRow = z.object({
  expenseCount: z.coerce.number(),
  uncategorizedCount: z.coerce.number(),
  unpricedCount: z.coerce.number(),
  totals: z.array(
    z.tuple([z.string().nullable(), z.string().nullable(), z.string()]),
  ),
  scoped: z.array(z.custom<ExpenseJointAllocationRawRow>()),
});

/**
 * One current allocation pass, aggregated in SQL so no per-Expense history
 * reaches the Worker, plus the affected Expenses' own allocations.
 */
async function householdAllocations(db: Database, scope: readonly ExpenseId[]) {
  const result = await unwrapDb(db).execute(
    sql`
    WITH a AS (${expenseDerivedReadSql("shares", { suggested: true })})
    SELECT
      (SELECT count(*) FROM "Expense" WHERE ${notDeleted("Expense")}) AS "expenseCount",
      (SELECT count(DISTINCT "expenseId") FROM a
        WHERE "spendingCategoryId" IS NULL OR "categoryIncomplete") AS "uncategorizedCount",
      (SELECT count(DISTINCT "expenseId") FROM a WHERE "sourceCents" IS NULL) AS "unpricedCount",
      (SELECT coalesce(jsonb_agg(jsonb_build_array(code, name, cents)), '[]'::jsonb) FROM (
        SELECT "spendingCategoryShortcode" AS code, "spendingCategoryName" AS name,
          coalesce(sum("attributedCents"::bigint), 0)::text AS cents
        FROM a GROUP BY 1, 2) category_total) AS totals,
      (SELECT coalesce(jsonb_agg(to_jsonb(a)), '[]'::jsonb) FROM a
        WHERE a."expenseId" = ANY(${uuidArrayParam(scope)})) AS scoped
  `,
    "objects",
  );
  const row = householdRow.parse(result[0]);
  const totals: CategoryTotals = new Map(
    row.totals.map(([code, name, cents]) => [
      code,
      { name, cents: BigInt(cents) },
    ]),
  );
  return {
    ...row,
    totals,
    scoped: parseExpenseJointAllocationRows(row.scoped),
  };
}

// Use the same JSONB representation as householdAllocations. Driver rows
// have different column order and numeric encodings in a direct SELECT.
async function scopedAllocations(db: Database, scope: readonly ExpenseId[]) {
  const [row] = await unwrapDb(db).execute(
    sql`
 WITH a AS (${expenseDerivedReadSql("shares", { expenseIds: scope, suggested: true })})
 SELECT coalesce(jsonb_agg(to_jsonb(a)), '[]'::jsonb) AS scoped FROM a`,
    "objects",
  );
  return parseExpenseJointAllocationRows(
    householdRow.shape.scoped.parse(row?.scoped),
  );
}

function categoriesByExpense(rows: ExpenseJointAllocationRow[]) {
  const categories = new Map<string, Set<string | null>>();
  for (const row of rows) {
    const names = categories.get(row.expenseId) ?? new Set<string | null>();
    names.add(
      row.suggested && row.spendingCategoryName
        ? `${row.spendingCategoryName} (${SUGGESTED_CATEGORY_LABEL})`
        : row.spendingCategoryName,
    );
    categories.set(row.expenseId, names);
  }
  return categories;
}

// Classify the already computed scope, including shared adjustments. The
// presence of an explicit assignment is independent of the effective value.
async function recordImpact(
  db: Database,
  scope: readonly ExpenseId[],
  changed: Set<string>,
  draft: ExpenseSpendingCategoryResolutionDraft,
  before: ExpenseJointAllocationRow[],
  after: ExpenseJointAllocationRow[],
) {
  if (!scope.length) return { records: [] };
  const selected = new Set(draft.expenses?.map((row) => row.id));
  const result = await unwrapDb(db).execute<{
    id: ExpenseId;
    name: string | null;
    shortcode: string;
    assigned: boolean;
  }>(sql`
    SELECT id, shortcode, name, "spendingCategoryId" IS NOT NULL AS assigned
    FROM "Expense" WHERE id = ANY(${uuidArrayParam(scope)}) AND ${notDeleted("Expense")}
    ORDER BY date DESC NULLS LAST, shortcode`);
  const prior = categoriesByExpense(before);
  const next = categoriesByExpense(after);
  const recordCounts = { changed: 0, assignment: 0, preserved: 0 };
  const records = result.rows.flatMap((row) => {
    const outcome = changed.has(row.id)
      ? "changed"
      : selected.has(row.id)
        ? "assignment"
        : row.assigned
          ? "preserved"
          : null;
    return outcome && ++recordCounts[outcome] <= 100
      ? [
          {
            expenseId: expenseShortcode.parse(row.shortcode),
            name: row.name,
            outcome,
            before: [...(prior.get(row.id) ?? [])],
            after: [...(next.get(row.id) ?? [])],
          },
        ]
      : [];
  });
  return { records, recordCounts };
}

// A legacy undo is bound to the exact audited transition as well as the
// current allocation preview. A fresh preview always means a manual edit.
async function legacyUndoFingerprint(
  db: Database,
  request: Extract<SpendingClassificationReviewInput, { action: "purchase" }>,
  fingerprint: string,
) {
  const [row] = await unwrapDb(db).execute(
    sql`
    SELECT l.id FROM "Purchase" p
    JOIN LATERAL (
      SELECT a.id,a.changes FROM "AuditLog" a
      WHERE a."entityKind"=${entitySchema.enum.purchase} AND a."entityId"=p.id
        AND (a.changes ? 'spendingCategoryId' OR a.changes ? 'spendingCategoryOrigin')
      ORDER BY a."createdAt" DESC,a.id DESC LIMIT 1
    ) l ON true
    LEFT JOIN "SpendingCategory" c ON c.id::text=l.changes #>> '{spendingCategoryId,from}'
    WHERE p.shortcode=${request.purchaseId} AND p."spendingCategoryOrigin"=${purchaseSpendingCategoryOrigin.enum.manual}
      AND l.changes #>> '{spendingCategoryOrigin,from}'=${purchaseSpendingCategoryOrigin.enum.legacy}
      AND l.changes #>> '{spendingCategoryOrigin,to}'=${purchaseSpendingCategoryOrigin.enum.manual}
      AND l.changes ? 'spendingCategoryId'
      AND (l.changes #>> '{spendingCategoryId,to}') IS NOT DISTINCT FROM p."spendingCategoryId"::text
      AND c.shortcode IS NOT DISTINCT FROM ${request.spendingCategoryId}::text
      AND (c.id IS NOT NULL OR l.changes #> '{spendingCategoryId,from}'='null'::jsonb)
  `,
    "objects",
  );
  return row ? digest(JSON.stringify([fingerprint, "legacy", row.id])) : null;
}

// Restore only stored assignments. An inherited value must stay dynamic.
async function classificationInverse(
  db: Database,
  request: SpendingClassificationReviewInput,
) {
  if (request.action === "purchase") {
    const [previous] = await unwrapDb(db).execute(
      sql`SELECT p."spendingCategoryId" AS id,p."spendingCategoryOrigin" AS origin,c.shortcode FROM "Purchase" p
      LEFT JOIN "SpendingCategory" c ON p."spendingCategoryId"=c.id AND ${notDeleted("c")}
      WHERE p.shortcode=${request.purchaseId} AND ${notDeleted("p")}`,
      "objects",
    );
    if (
      (previous?.origin !== "manual" && previous?.origin !== "legacy") ||
      (previous.id !== null && !previous.shortcode)
    )
      return null;
    const spendingCategoryId = spendingCategoryShortcode
      .nullable()
      .parse(previous.shortcode);
    return spendingCategoryId === request.spendingCategoryId
      ? null
      : { ...request, spendingCategoryId, previousOrigin: previous.origin };
  }
  if (request.action === "vendor" || request.action === "productCategory") {
    // A hierarchy move can change more than the mapping. Only offer undo
    // when the original policy alone completely describes the inverse.
    if (request.action === "productCategory" && request.parentId !== undefined)
      return null;
    const [row] = await unwrapDb(db).execute(
      request.action === "vendor"
        ? sql`
      SELECT v."spendingProfile", c.shortcode AS "defaultSpendingCategoryId"
      FROM "Vendor" v LEFT JOIN "SpendingCategory" c ON v."defaultSpendingCategoryId"=c.id
      WHERE v.shortcode=${request.vendorId} AND ${notDeleted("v")} AND (v."defaultSpendingCategoryId" IS NULL OR (c.id IS NOT NULL AND ${notDeleted("c")}))`
        : sql`
      SELECT p."spendingCategoryMode", c.shortcode AS "spendingCategoryId"
      FROM "ProductCategory" p LEFT JOIN "SpendingCategory" c ON p."spendingCategoryId"=c.id
      WHERE p.shortcode=${request.productCategoryId} AND ${notDeleted("p")} AND (p."spendingCategoryId" IS NULL OR (c.id IS NOT NULL AND ${notDeleted("c")}))`,
      "objects",
    );
    if (!row) return null;
    const previous = spendingClassificationReviewInput.safeParse({
      ...request,
      ...row,
    });
    return previous.success &&
      JSON.stringify(previous.data) !== JSON.stringify(request)
      ? previous.data
      : null;
  }
  if (request.action !== "expenses" && request.action !== "expenseAssignments")
    return null;
  const assignments = assignmentsFor(request);
  const ids = await resolveAllOrThrow(
    db,
    "expense",
    assignments.map((row) => row.expenseId),
  );
  const rows = await unwrapDb(db).execute(
    sql`
    SELECT e.shortcode AS expense,e."spendingCategoryId" AS id,c.shortcode FROM "Expense" e
    LEFT JOIN "SpendingCategory" c ON c.id=e."spendingCategoryId" AND ${notDeleted("c")}
    WHERE e.id = ANY(${uuidArrayParam(ids)}) AND ${notDeleted("e")} ORDER BY e.shortcode`,
    "objects",
  );
  if (
    rows.length !== assignments.length ||
    rows.some((row) => row.id !== null && row.shortcode === null)
  )
    return null;
  const next = new Map(
    assignments.map((row) => [row.expenseId, row.spendingCategoryId]),
  );
  const previous = rows.map((row) => ({
    expenseId: expenseShortcode.parse(row.expense),
    spendingCategoryId: spendingCategoryShortcode
      .nullable()
      .parse(row.shortcode),
  }));
  if (
    previous.every((row) => row.spendingCategoryId === next.get(row.expenseId))
  )
    return null;
  return spendingClassificationReviewInput.parse({
    action: "expenseAssignments",
    assignments: previous,
  });
}

const scopedFactsRow = z.object({
  digest: z.string(),
});

/**
 * The affected Expenses' rows with their Product and Purchase rows, hashed in
 * SQL; with the policy revision and allocations these are every input to their
 * outcome. An edit that moves an Expense into or out of scope changes the
 * hashed set too. The caller compares allocations for every line.
 */
async function scopedFacts(db: Database, expenseIds: readonly ExpenseId[]) {
  const result = await unwrapDb(db).execute(
    sql`
    WITH f AS (
      SELECT e.id, jsonb_build_object(
        'expense', (to_jsonb(e) - 'costMinor'
          - CASE WHEN e."productQuantityUnit" IS NULL THEN 'productQuantityUnit' ELSE '' END)
          || jsonb_build_object('cost', e."costMinor"::numeric/100),
        'product', to_jsonb(g),
        'purchase', (${purchaseDigestJsonSql("p")} - 'statedTotalMinor')
          || jsonb_build_object('statedTotal', p."statedTotalMinor"::numeric/100)
      ) AS facts
      FROM "Expense" e
      LEFT JOIN "Product" g ON g.id=e."productId" AND ${notDeleted("g")}
      LEFT JOIN "Purchase" p ON p.id=e."purchaseId" AND ${notDeleted("p")}
      WHERE ${notDeleted("e")} AND e.id = ANY(${uuidArrayParam(expenseIds)})
    )
    SELECT encode(sha256(convert_to(coalesce(string_agg(
        jsonb_build_array(f.id, f.facts)::text, ${"\n"} ORDER BY f.id), ''), 'UTF8')), 'hex') AS digest
    FROM f
  `,
    "objects",
  );
  return scopedFactsRow.parse(result[0]);
}

/**
 * Called within one database snapshot; draft resolution never writes policy
 * rows. Resolving, shipping, and hashing every Expense before and after made
 * the Worker fail at household size, so only affected Expenses are resolved;
 * household totals come from one aggregated pass, adjusted by the affected
 * Expenses' before/after allocations.
 */
async function reviewBasis(
  db: Database,
  request: SpendingClassificationReviewInput,
  includeTotals: boolean,
) {
  const draft = await draftFor(db, request);
  const policyRevision = await spendingClassificationRevision(db);
  // Selected Products without Expenses still need stale-review protection.
  const productFacts = draft.products?.length
    ? await unwrapDb(db).execute(
        sql`SELECT to_jsonb(p) AS facts FROM "Product" p WHERE p.id = ANY(${uuidArrayParam(draft.products.map((row) => row.id))}) ORDER BY p.id`,
        "objects",
      )
    : [];
  const scope = await affectedExpenseIds(db, draft);
  const facts = await scopedFacts(db, scope);
  const household = includeTotals
    ? await householdAllocations(db, scope)
    : null;
  // Each affected Expense carries all of its allocations on both sides, so
  // the household figures below adjust exactly.
  const before =
    household?.scoped ??
    (scope.length ? await scopedAllocations(db, scope) : []);
  const after = scope.length
    ? await loadExpenseJointAllocations(db, scope, draft)
    : [];
  const fingerprint = digest(
    JSON.stringify({
      version: 2,
      request,
      policyRevision,
      productFacts,
      facts: facts.digest,
      before: allocationSnapshot(before),
      after: allocationSnapshot(after),
    }),
  );
  return {
    fingerprint,
    draft,
    policyRevision,
    before,
    after,
    household,
    scope,
  };
}

async function buildPreview(
  db: Database,
  request: SpendingClassificationReviewInput,
) {
  const {
    fingerprint,
    draft,
    policyRevision,
    before,
    after,
    household,
    scope,
  } = await reviewBasis(db, request, true);
  if (!household) throw new Error("Missing classification totals");
  const beforeByExpense = allocationsByExpense(before);
  const afterByExpense = allocationsByExpense(after);
  const changed = new Set<string>();
  for (const id of new Set([
    ...beforeByExpense.keys(),
    ...afterByExpense.keys(),
  ])) {
    if (beforeByExpense.get(id) !== afterByExpense.get(id)) changed.add(id);
  }
  const beforeTotals = household.totals;
  const afterTotals: CategoryTotals = new Map(beforeTotals);
  addCategoryTotals(afterTotals, before, -1n);
  addCategoryTotals(afterTotals, after, 1n);
  const adjusted = (
    householdCount: number,
    predicate: (row: ExpenseJointAllocationRow) => boolean,
  ) =>
    householdCount -
    expensesWhere(before, predicate) +
    expensesWhere(after, predicate);
  const categoryDeltas = [...afterTotals.keys()]
    .sort((a, b) => (a ?? "").localeCompare(b ?? ""))
    .map((id) => {
      const beforeCents = beforeTotals.get(id)?.cents ?? 0n;
      const afterCents = afterTotals.get(id)?.cents ?? 0n;
      return {
        spendingCategoryId: id
          ? parseShortcodeFor("spendingCategory", id)
          : null,
        spendingCategoryName:
          afterTotals.get(id)?.name ?? beforeTotals.get(id)?.name ?? null,
        beforeCents: beforeCents.toString(),
        afterCents: afterCents.toString(),
        deltaCents: (afterCents - beforeCents).toString(),
      };
    });
  return spendingClassificationReviewPreview.parse({
    request,
    policyRevision,
    // Covers global policy plus the affected Expenses only: an edit to an
    // unaffected Expense moves household totals but not this review's
    // outcome (see affectedExpenseIds).
    fingerprint,
    expenseCount: household.expenseCount,
    changedExpenseCount: changed.size,
    ...(await recordImpact(db, scope, changed, draft, before, after)),
    unpricedExpenseCount: adjusted(household.unpricedCount, unpriced),
    beforeUncategorizedExpenseCount: household.uncategorizedCount,
    afterUncategorizedExpenseCount: adjusted(
      household.uncategorizedCount,
      uncategorized,
    ),
    categoryDeltas,
  });
}

export async function previewSpendingClassificationReview(
  db: Database,
  raw: SpendingClassificationReviewInput,
) {
  const request = spendingClassificationReviewInput.parse(raw);
  return withTransactionDatabase(
    db,
    (snapshot) => buildPreview(snapshot, request),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/** Only a fingerprint-validated transaction may reuse these audited policy writes. */
export async function applyReviewedSpendingClassificationPolicy(
  ctx: EntityKernelContext,
  request: SpendingClassificationReviewInput,
) {
  assertReviewedSpendingClassification(ctx.db, request.action);
  if (request.action === "products") {
    for (const id of request.productIds)
      await executeEntity(ctx, {
        action: "update",
        entity: "product",
        id,
        data: { categoryId: request.productCategoryId },
      });
    const admitted = await draftFor(ctx.db, request);
    const selected = admitted.products ?? [];
    const persisted = await unwrapDb(ctx.db)
      .select({ id: product.id, categoryId: product.categoryId })
      .from(product)
      .where(
        sql`${product.id} = ANY(${uuidArrayParam(selected.map((row) => row.id))})`,
      );
    const categories = new Map(
      persisted.map((row) => [row.id, row.categoryId]),
    );
    if (selected.some((row) => categories.get(row.id) !== row.categoryId))
      constraintViolation(
        "The applied Product category differs from the reviewed target.",
      );
  } else if (request.action === "productCategory") {
    await updateProductCategory(
      ctx.db,
      request.productCategoryId,
      {
        ...(request.parentId === undefined
          ? {}
          : { parentId: request.parentId }),
        spendingCategoryMode: request.spendingCategoryMode,
        spendingCategoryId: request.spendingCategoryId,
      },
      ctx.actorContext,
    );
    await recordChange(ctx.db, {
      kind: "source",
      categories: ["productCategory"],
    });
  } else if (request.action === "vendor") {
    await updateVendor(
      ctx.db,
      request.vendorId,
      {
        spendingProfile: request.spendingProfile,
        defaultSpendingCategoryId: request.defaultSpendingCategoryId,
      },
      ctx.actorContext,
    );
    await recordChange(ctx.db, { kind: "source", categories: ["vendor"] });
  } else if (request.action === "purchase") {
    await executeEntity(ctx, {
      action: "update",
      entity: "purchase",
      id: request.purchaseId,
      data: { spendingCategoryId: request.spendingCategoryId },
    });
  } else if (request.action === "spendingCategoryMerge") {
    await executeEntity(ctx, {
      action: "merge",
      entity: "spendingCategory",
      data: { keepId: request.keepId, mergeIds: request.mergeIds },
    });
  } else {
    for (const { expenseId: id, spendingCategoryId } of assignmentsFor(request))
      await executeEntity(ctx, {
        action: "update",
        entity: "expense",
        id,
        data: { spendingCategoryId },
      });
  }
}

export async function applySpendingClassificationReview(
  ctx: EntityKernelContext,
  raw: SpendingClassificationReviewApplyInput,
) {
  const input = spendingClassificationReviewApplyInput.parse(raw);
  // Resolved and warmed before the transaction so the lock is its first statement.
  const reviewedEntity =
    input.request.action === "products"
      ? "product"
      : input.request.action === "purchase"
        ? "purchase"
        : input.request.action === "spendingCategoryMerge"
          ? "spendingCategory"
          : input.request.action === "productCategory" ||
              input.request.action === "vendor"
            ? null
            : "expense";
  const [mergedCategories] = await Promise.all([
    input.request.action === "spendingCategoryMerge"
      ? resolveAllOrThrow(ctx.db, "spendingCategory", [
          input.request.keepId,
          ...input.request.mergeIds,
        ])
      : Promise.resolve([]),
    reviewedEntity ? preloadEntityRuntime(reviewedEntity) : Promise.resolve(),
  ]);
  return withMoneyLock(ctx.db, async (db) => {
    if (mergedCategories.length)
      await lockLiveSpendingCategories(db, mergedCategories);
    const impact = await buildPreview(db, input.request);
    const inverse = await classificationInverse(db, input.request);
    const restoreLegacy =
      input.request.action === "purchase" &&
      impact.fingerprint !== input.fingerprint &&
      (await legacyUndoFingerprint(db, input.request, impact.fingerprint)) ===
        input.fingerprint;
    if (impact.fingerprint !== input.fingerprint && !restoreLegacy)
      constraintViolation(
        "Spending classification or history changed after preview; review a fresh preview before applying.",
      );
    const context = { ...ctx, db };
    const request = input.request;
    await withReviewedSpendingClassification(
      db,
      () => applyReviewedSpendingClassificationPolicy(context, request),
      restoreLegacy && request.action === "purchase"
        ? request.purchaseId
        : undefined,
    );
    // A new Vendor, mapping, or Expense category can put a Product where
    // its effective spending category forbids one.
    if (request.action === "products")
      await validateProductPolicy(db, {
        inherited: {
          kind: "product",
          ids: await resolveAllOrThrow(db, "product", request.productIds),
        },
      });
    else if (request.action === "productCategory")
      await validateProductPolicy(db, {
        inherited: {
          kind: "productCategory",
          ids: [
            await resolveOrThrow(
              db,
              "productCategory",
              request.productCategoryId,
            ),
          ],
        },
      });
    else if (request.action === "vendor")
      await validateProductPolicy(db, {
        vendorId: await resolveOrThrow(db, "vendor", request.vendorId),
      });
    else if (request.action === "purchase")
      await validateProductPolicy(db, {
        purchaseId: await resolveOrThrow(db, "purchase", request.purchaseId),
      });
    else if (request.action === "spendingCategoryMerge")
      await validateProductPolicy(db, {
        inherited: {
          kind: "spendingCategory",
          ids: [await resolveOrThrow(db, "spendingCategory", request.keepId)],
        },
      });
    else
      await validateProductPolicy(db, {
        expenseIds: await resolveAllOrThrow(
          db,
          "expense",
          assignmentsFor(request).map((row) => row.expenseId),
        ),
      });
    let undo: SpendingClassificationReviewApplyInput | undefined;
    if (inverse) {
      const restore =
        inverse.action === "purchase"
          ? {
              action: inverse.action,
              purchaseId: inverse.purchaseId,
              spendingCategoryId: inverse.spendingCategoryId,
            }
          : inverse;
      const { fingerprint } = await reviewBasis(db, restore, false);
      if (
        restore.action === "purchase" &&
        "previousOrigin" in inverse &&
        inverse.previousOrigin === "legacy"
      ) {
        const receipt = await legacyUndoFingerprint(db, restore, fingerprint);
        if (!receipt)
          return constraintViolation(
            "Could not verify the purchase history required for undo.",
          );
        undo = { request: restore, fingerprint: receipt };
      } else undo = { request: restore, fingerprint };
    }
    return {
      applied: true as const,
      undo,
      updatedRecords:
        request.action === "expenses" || request.action === "expenseAssignments"
          ? assignmentsFor(request).length
          : request.action === "products"
            ? request.productIds.length
            : request.action === "spendingCategoryMerge"
              ? request.mergeIds.length
              : 1,
      impact,
    };
  });
}
