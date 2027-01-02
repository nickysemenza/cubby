import type { ActorContext } from "@cubby/schemas/context";
import type { DiaryHistorySubject } from "@cubby/schemas/diary";
import type { ReportBlock } from "@cubby/schemas/entity-report";
import type {
  FoodEditUndoConflict,
  FoodEditUndoRecalculation,
  FoodEditUndoStatusOut,
  RetryFoodEditRecalculationOut,
  UndoFoodEditInput,
  UndoFoodEditOut,
} from "@cubby/schemas/food-edit-undo";
import type {
  IngredientId,
  ProductId,
  RecipeId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, sql } from "drizzle-orm";
import { isEqual, uniq } from "es-toolkit";

import { markMealRecipeDecisionTotalsStaleForWrite } from "~/domains/meal/server/repo/decision-totals";
import { assertProductCategoryChange } from "~/domains/product/server/repo/classification";
import { lockProductIdentifierParents } from "~/domains/product/server/repo/identifier-locks";
import { markRecipesStale } from "~/domains/recipe/server/repo/totals";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { acquireMoneyScope } from "~/server/db/money-lock";
import { ingredient, product, recipe, writeReceipt } from "~/server/db/schema";
import { AppError, createAppError } from "~/server/errors/app-error";
import {
  auditActionSchema,
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { requestDerivedCatchUp } from "~/server/generic/derived/repo/rebuild";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  readProductUnitMappingSnapshot,
  readRecipeUndoSnapshot,
} from "./food-edit-undo-record";
import {
  checkLiveRecipeTargets,
  findAffectedRecipeIds,
  inspectRecalculationState,
  loadRecipePreparationDecisions,
  restoreProductUnitMappings,
  restoreRecipeSnapshot,
  runRecalculationForSubject,
  type RecalculationServicePort,
} from "./food-edit-undo-restore";
import {
  findStrandedPreparationDecisionLines,
  FOOD_EDIT_UNDO_AUDIT_FIELD,
  FOOD_EDIT_UNDO_SECTION,
  FOOD_EDIT_UNDO_TABLE,
  foodEditUndoReceiptMetaSchema,
  type FoodEditEntityKind,
  type IngredientFoodFieldsSnapshot,
  type IngredientFoodUndoField,
  type ProductFoodFieldsSnapshot,
  type ProductFoodUndoField,
  type RecipeUndoSnapshot,
} from "./food-edit-undo-types";

type ResolvedSubject = {
  entityKind: FoodEditEntityKind;
  entityId: string;
  shortcode: string;
};

type LoadedFoodEditReceipt = {
  receiptId: string;
  seq: number;
  createdAt: Date;
  undoneAt: Date | null;
  entityKind: FoodEditEntityKind;
  entityId: string;
  changedFields: string[];
  summary: string;
  auditLogId: string | null;
  before: unknown;
  after: unknown;
};

async function resolveFoodSubject(
  db: Database | DrizzleTransaction,
  subject: DiaryHistorySubject,
): Promise<ResolvedSubject> {
  if (subject.kind === "product") {
    const id = await resolveOrThrow(db, "product", subject.productId);
    return {
      entityKind: "product",
      entityId: id,
      shortcode: subject.productId,
    };
  }
  if (subject.kind === "ingredient") {
    const id = await resolveOrThrow(db, "ingredient", subject.ingredientId);
    return {
      entityKind: "ingredient",
      entityId: id,
      shortcode: subject.ingredientId,
    };
  }
  const id = await resolveOrThrow(db, "recipe", subject.recipeId);
  return { entityKind: "recipe", entityId: id, shortcode: subject.recipeId };
}

const asDate = (value: Date | string): Date =>
  value instanceof Date ? value : new Date(value);

function parseLoadedReceiptRow(row: {
  id: string;
  seq: string | number;
  createdAt: Date | string;
  undoneAt: Date | string | null;
  section: string | null;
  entityKind: string | null;
  survivorId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}): LoadedFoodEditReceipt | null {
  if (row.section !== FOOD_EDIT_UNDO_SECTION || !row.before || !row.after)
    return null;
  const meta = foodEditUndoReceiptMetaSchema.safeParse(row.after);
  if (!meta.success) return null;
  if (
    row.entityKind !== meta.data.entityKind ||
    row.survivorId !== meta.data.entityId
  )
    return null;
  return {
    receiptId: row.id,
    seq: Number(row.seq),
    createdAt: asDate(row.createdAt),
    undoneAt: row.undoneAt ? asDate(row.undoneAt) : null,
    entityKind: meta.data.entityKind,
    entityId: meta.data.entityId,
    changedFields: meta.data.changedFields,
    summary: meta.data.summary,
    auditLogId: meta.data.auditLogId ?? null,
    before: row.before.snapshot,
    after: row.after.snapshot,
  };
}

type LoadedReceiptQueryRow = {
  id: string;
  seq: string | number;
  createdAt: Date;
  undoneAt: Date | null;
  section: string | null;
  entityKind: string | null;
  survivorId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
};

const RECEIPT_SELECT_FIELDS = sql`
  r.id::text AS id,
  r.seq,
  r."createdAt" AS "createdAt",
  r."undoneAt" AS "undoneAt",
  r.section,
  r."entityKind" AS "entityKind",
  r."survivorId"::text AS "survivorId",
  e.before,
  e.after
`;

async function loadFoodEditReceiptById(
  db: Database | DrizzleTransaction,
  receiptId: string,
  options: { forUpdate?: boolean } = {},
): Promise<LoadedFoodEditReceipt | null> {
  const { rows } = await unwrapDb(db).execute<LoadedReceiptQueryRow>(sql`
    SELECT ${RECEIPT_SELECT_FIELDS}
    FROM "WriteReceipt" r
    JOIN "WriteReceiptEntry" e
      ON e."receiptId" = r.id AND e."tableName" = ${FOOD_EDIT_UNDO_TABLE}
    WHERE r.id = ${receiptId}::uuid
      AND r."sealedAt" IS NOT NULL
    LIMIT 1
    ${options.forUpdate ? sql`FOR UPDATE OF r` : sql``}
  `);
  return rows[0] ? parseLoadedReceiptRow(rows[0]) : null;
}

async function loadLatestFoodEditReceipt(
  db: Database | DrizzleTransaction,
  entityKind: FoodEditEntityKind,
  entityId: string,
): Promise<LoadedFoodEditReceipt | null> {
  const { rows } = await unwrapDb(db).execute<LoadedReceiptQueryRow>(sql`
    SELECT ${RECEIPT_SELECT_FIELDS}
    FROM "WriteReceipt" r
    JOIN "WriteReceiptEntry" e
      ON e."receiptId" = r.id AND e."tableName" = ${FOOD_EDIT_UNDO_TABLE}
    WHERE r.section = ${FOOD_EDIT_UNDO_SECTION}
      AND r."entityKind" = ${entityKind}
      AND r."survivorId" = ${entityId}::uuid
      AND r."sealedAt" IS NOT NULL
    ORDER BY r.seq DESC
    LIMIT 1
  `);
  return rows[0] ? parseLoadedReceiptRow(rows[0]) : null;
}

async function loadRecentFoodEditExtraIngredients(
  db: Database | DrizzleTransaction,
  entityKind: FoodEditEntityKind,
  entityId: string,
): Promise<IngredientId[]> {
  if (entityKind === "recipe") return [];
  const { rows } = await unwrapDb(db).execute<LoadedReceiptQueryRow>(sql`
    SELECT ${RECEIPT_SELECT_FIELDS}
    FROM "WriteReceipt" r
    JOIN "WriteReceiptEntry" e
      ON e."receiptId" = r.id AND e."tableName" = ${FOOD_EDIT_UNDO_TABLE}
    WHERE r.section = ${FOOD_EDIT_UNDO_SECTION}
      AND r."entityKind" = ${entityKind}
      AND r."survivorId" = ${entityId}::uuid
      AND r."sealedAt" IS NOT NULL
    ORDER BY r.seq DESC
    LIMIT 10
  `);
  const ids: IngredientId[] = [];
  for (const row of rows) {
    const parsed = parseLoadedReceiptRow(row);
    if (parsed) ids.push(...extraIngredientsForReceipt(parsed));
  }
  return uniq(ids);
}

function buildRecalculationStatus(input: {
  pendingRecipeCount: number;
  pendingMealRecipeCount: number;
  afterUndo?: boolean;
  error?: string;
}): FoodEditUndoRecalculation {
  const pending =
    input.pendingRecipeCount > 0 || input.pendingMealRecipeCount > 0;
  if (!pending && !input.error) {
    return {
      status: "fresh",
      pendingRecipeCount: 0,
      pendingMealRecipeCount: 0,
    };
  }
  return {
    status: "pending",
    pendingRecipeCount: input.pendingRecipeCount,
    pendingMealRecipeCount: input.pendingMealRecipeCount,
    message: input.afterUndo
      ? "Edit undone · Nutrition update pending"
      : "Nutrition update pending",
    ...(input.error ? { error: input.error } : {}),
  };
}

function extraIngredientsForReceipt(
  loaded: LoadedFoodEditReceipt,
): IngredientId[] {
  if (loaded.entityKind === "ingredient") {
    return [loaded.entityId as IngredientId];
  }
  if (loaded.entityKind === "product") {
    const before = loaded.before as ProductFoodFieldsSnapshot;
    const after = loaded.after as ProductFoodFieldsSnapshot;
    return uniq(
      [before.ingredientId, after.ingredientId].filter(
        (id): id is IngredientId => typeof id === "string" && id.length > 0,
      ),
    );
  }
  return [];
}

async function resolveIngredientShortcodes(
  db: Database | DrizzleTransaction,
  ids: readonly IngredientId[],
): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await unwrapDb(db)
    .select({ shortcode: ingredient.shortcode })
    .from(ingredient)
    .where(inArray(ingredient.id, [...ids]));
  return rows.map((row) => row.shortcode);
}

async function checkLaterReceiptsAndAudits(
  db: Database | DrizzleTransaction,
  loaded: LoadedFoodEditReceipt,
  subject: ResolvedSubject,
): Promise<FoodEditUndoConflict[]> {
  const conflicts: FoodEditUndoConflict[] = [];
  const fieldSet = new Set(loaded.changedFields);

  // 1. Strictly monotonic check against later live food-edit receipts.
  // Filter overlapping fields in SQL before LIMIT so unrelated edits cannot push
  // an intervening overlapping edit past the page cap.
  const overlapReceiptSql =
    loaded.entityKind === "recipe"
      ? sql`TRUE`
      : sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(e.after -> 'changedFields') f
          WHERE f = ANY(${textArrayParam(loaded.changedFields)})
        )`;
  const { rows: laterReceipts } = await unwrapDb(db).execute<{
    id: string;
    createdAt: Date | string;
    after: Record<string, unknown> | null;
  }>(sql`
    SELECT r.id::text AS id, r."createdAt" AS "createdAt", e.after
    FROM "WriteReceipt" r
    JOIN "WriteReceiptEntry" e
      ON e."receiptId" = r.id AND e."tableName" = ${FOOD_EDIT_UNDO_TABLE}
    WHERE r.section = ${FOOD_EDIT_UNDO_SECTION}
      AND r."entityKind" = ${loaded.entityKind}
      AND r."survivorId" = ${loaded.entityId}::uuid
      AND r."sealedAt" IS NOT NULL
      AND r."undoneAt" IS NULL
      AND r.seq > ${loaded.seq}
      AND ${overlapReceiptSql}
    ORDER BY r.seq DESC
    LIMIT 10
  `);

  for (const later of laterReceipts) {
    const meta = foodEditUndoReceiptMetaSchema.safeParse(later.after);
    if (!meta.success) continue;
    const overlap =
      loaded.entityKind === "recipe"
        ? meta.data.changedFields
        : meta.data.changedFields.filter((f) => fieldSet.has(f));
    if (overlap.length === 0) continue;
    conflicts.push({
      kind: "newer_edit",
      entity: subject.entityKind,
      id: subject.shortcode,
      blockingReceiptId: later.id,
      changedAt: asDate(later.createdAt).toISOString(),
      fields: overlap,
      detail: `A newer edit (${meta.data.summary}) supersedes this change.`,
    });
  }

  // 2. Catch any later out-of-band update logged to AuditLog that did not
  //    record a food-edit receipt (e.g., direct column updates).
  const overlapAuditSql =
    loaded.entityKind === "recipe"
      ? sql`a.changes IS NOT NULL AND a.changes <> '{}'::jsonb`
      : sql`a.changes IS NOT NULL AND EXISTS (
          SELECT 1 FROM jsonb_object_keys(a.changes) k
          WHERE k = ANY(${textArrayParam(loaded.changedFields)})
        )`;
  const auditCutoffSql = loaded.auditLogId
    ? sql`COALESCE(
        (SELECT own."createdAt" FROM "AuditLog" own WHERE own.id = ${loaded.auditLogId}::uuid),
        (${loaded.createdAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')
      )`
    : sql`(${loaded.createdAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
  const { rows: laterAudits } = await unwrapDb(db).execute<{
    id: string;
    createdAt: Date | string;
    changes: Record<string, unknown> | null;
  }>(sql`
    SELECT a.id::text AS id, a."createdAt" AS "createdAt", a.changes
    FROM "AuditLog" a
    WHERE a."entityKind" = ${loaded.entityKind}
      AND a."entityId" = ${loaded.entityId}::uuid
      AND a.action = ${auditActionSchema.enum.update}
      AND a."createdAt" > ${auditCutoffSql}
      ${loaded.auditLogId ? sql`AND a.id <> ${loaded.auditLogId}::uuid` : sql``}
      AND (a.changes IS NULL OR NOT (a.changes ? ${FOOD_EDIT_UNDO_AUDIT_FIELD}))
      AND ${overlapAuditSql}
      AND NOT EXISTS (
        SELECT 1 FROM "WriteReceipt" r
        JOIN "WriteReceiptEntry" e
          ON e."receiptId" = r.id AND e."tableName" = ${FOOD_EDIT_UNDO_TABLE}
        WHERE r.section = ${FOOD_EDIT_UNDO_SECTION}
          AND r."entityKind" = ${loaded.entityKind}
          AND r."survivorId" = ${loaded.entityId}::uuid
          AND e.after ->> 'auditLogId' = a.id::text
      )
    ORDER BY a."createdAt" DESC
    LIMIT 10
  `);

  for (const audit of laterAudits) {
    const keys = audit.changes ? Object.keys(audit.changes) : [];
    const overlap =
      loaded.entityKind === "recipe"
        ? keys
        : keys.filter((key) => fieldSet.has(key));
    if (overlap.length === 0) continue;
    conflicts.push({
      kind: "newer_edit",
      entity: subject.entityKind,
      id: subject.shortcode,
      changedAt: asDate(audit.createdAt).toISOString(),
      fields: overlap,
      detail: `A newer update changed ${overlap.join(", ")}.`,
    });
  }

  return conflicts;
}

async function checkProductStateAndDependencies(
  db: Database | DrizzleTransaction,
  loaded: LoadedFoodEditReceipt,
  subject: ResolvedSubject,
): Promise<FoodEditUndoConflict[]> {
  const conflicts: FoodEditUndoConflict[] = [];
  const before = loaded.before as ProductFoodFieldsSnapshot;
  const after = loaded.after as ProductFoodFieldsSnapshot;
  const changed = loaded.changedFields as ProductFoodUndoField[];
  const [live] = await unwrapDb(db)
    .select({
      categoryId: product.categoryId,
      labelNutrition: product.labelNutrition,
      fdc_id: product.fdc_id,
      ingredientId: product.ingredientId,
    })
    .from(product)
    .where(
      and(eq(product.id, loaded.entityId as ProductId), notDeleted(product)),
    )
    .limit(1);
  if (!live) {
    return [
      {
        kind: "missing_target",
        entity: "product",
        id: subject.shortcode,
        detail: "This product was deleted.",
      },
    ];
  }
  const drifted: string[] = [];
  for (const field of changed) {
    if (field === "unitMappings") {
      const liveMappings = await readProductUnitMappingSnapshot(
        db,
        loaded.entityId as ProductId,
      );
      if (!isEqual(liveMappings, after.unitMappings ?? [])) drifted.push(field);
    } else if (!isEqual(live[field], after[field])) {
      drifted.push(field);
    }
  }
  if (drifted.length > 0) {
    conflicts.push({
      kind: "value_changed",
      entity: "product",
      id: subject.shortcode,
      fields: drifted,
      detail: `Current product values differ from this edit (${drifted.join(", ")}).`,
    });
  }
  if (changed.includes("ingredientId") && before.ingredientId) {
    const [target] = await unwrapDb(db)
      .select({ id: ingredient.id })
      .from(ingredient)
      .where(
        and(eq(ingredient.id, before.ingredientId), notDeleted(ingredient)),
      )
      .limit(1);
    if (!target) {
      conflicts.push({
        kind: "missing_target",
        entity: "ingredient",
        detail: "The previous linked ingredient was deleted.",
      });
    }
  }
  // Changing the product's ingredient link can invalidate saved meal preparation
  // decisions that explicitly picked this product for the newer ingredient.
  if (
    changed.includes("ingredientId") &&
    live.ingredientId !== (before.ingredientId ?? null)
  ) {
    const { rows: prepPicks } = await unwrapDb(db).execute<{
      mealShortcode: string;
      mealDate: string;
      mealType: string | null;
    }>(sql`
      SELECT DISTINCT
        m.shortcode AS "mealShortcode",
        m.date::text AS "mealDate",
        m."mealType" AS "mealType"
      FROM "MealRecipe" mr
      JOIN "Meal" m ON m.id = mr."mealId" AND ${notDeleted("m")}
      WHERE mr.decisions IS NOT NULL
        AND ${notDeleted("mr")}
        AND EXISTS (
          SELECT 1 FROM jsonb_each(mr.decisions) d
          WHERE lower(d.value ->> 'productId') = ${subject.shortcode.toLowerCase()}
        )
      ORDER BY "mealDate" DESC
      LIMIT 5
    `);
    for (const prep of prepPicks) {
      const mealLabel = prep.mealType
        ? `${prep.mealDate} · ${prep.mealType}`
        : prep.mealDate;
      conflicts.push({
        kind: "preparation_decision",
        entity: "meal",
        id: prep.mealShortcode,
        label: mealLabel,
        detail:
          "A meal preparation explicitly chose this product for its current linked ingredient.",
      });
    }
  }
  // Run the owning product category admission guard against the restored food evidence.
  if (changed.includes("ingredientId") || changed.includes("fdc_id")) {
    const restoredIngredientId = changed.includes("ingredientId")
      ? (before.ingredientId ?? null)
      : live.ingredientId;
    const restoredFdcId = changed.includes("fdc_id")
      ? (before.fdc_id ?? null)
      : live.fdc_id;
    try {
      const admittedCategoryId = await assertProductCategoryChange(
        db,
        loaded.entityId as ProductId,
        live.categoryId,
        { ingredientId: restoredIngredientId, fdc_id: restoredFdcId },
      );
      if (admittedCategoryId !== live.categoryId) {
        conflicts.push({
          kind: "value_changed",
          entity: "product",
          id: subject.shortcode,
          detail:
            "Product classification conflicts with its restored food identity.",
        });
      }
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      conflicts.push({
        kind: "value_changed",
        entity: "product",
        id: subject.shortcode,
        detail: error.message,
      });
    }
  }
  return conflicts;
}

async function checkIngredientStateAndDependencies(
  db: Database | DrizzleTransaction,
  loaded: LoadedFoodEditReceipt,
  subject: ResolvedSubject,
): Promise<FoodEditUndoConflict[]> {
  const conflicts: FoodEditUndoConflict[] = [];
  const before = loaded.before as IngredientFoodFieldsSnapshot;
  const after = loaded.after as IngredientFoodFieldsSnapshot;
  const changed = loaded.changedFields as IngredientFoodUndoField[];
  const [live] = await unwrapDb(db)
    .select({
      derivedFromIngredientId: ingredient.derivedFromIngredientId,
      yieldFactor: ingredient.yieldFactor,
      nutritionMode: ingredient.nutritionMode,
      derivedPart: ingredient.derivedPart,
      naKinds: ingredient.naKinds,
    })
    .from(ingredient)
    .where(
      and(
        eq(ingredient.id, loaded.entityId as IngredientId),
        notDeleted(ingredient),
      ),
    )
    .limit(1);
  if (!live) {
    return [
      {
        kind: "missing_target",
        entity: "ingredient",
        id: subject.shortcode,
        detail: "This ingredient was deleted.",
      },
    ];
  }
  const drifted = changed.filter(
    (field) => !isEqual(live[field], after[field]),
  );
  if (drifted.length > 0) {
    conflicts.push({
      kind: "value_changed",
      entity: "ingredient",
      id: subject.shortcode,
      fields: drifted,
      detail: `Current ingredient values differ from this edit (${drifted.join(", ")}).`,
    });
  }
  const targetParentId = changed.includes("derivedFromIngredientId")
    ? (before.derivedFromIngredientId ?? null)
    : live.derivedFromIngredientId;
  if (targetParentId) {
    const client = unwrapDb(db);
    const [parents, children] = await Promise.all([
      client
        .select({
          shortcode: ingredient.shortcode,
          derivedFromIngredientId: ingredient.derivedFromIngredientId,
        })
        .from(ingredient)
        .where(and(notDeleted(ingredient), eq(ingredient.id, targetParentId)))
        .limit(1),
      client
        .select({ shortcode: ingredient.shortcode })
        .from(ingredient)
        .where(
          and(
            notDeleted(ingredient),
            eq(
              ingredient.derivedFromIngredientId,
              loaded.entityId as IngredientId,
            ),
          ),
        )
        .limit(1),
    ]);
    const parent = parents[0];
    if (!parent) {
      conflicts.push({
        kind: "missing_target",
        entity: "ingredient",
        detail: "The previous source ingredient was deleted.",
      });
    } else if (parent.derivedFromIngredientId !== null) {
      conflicts.push({
        kind: "derivation_conflict",
        entity: "ingredient",
        id: parent.shortcode,
        detail:
          "The previous source ingredient is now derived from another ingredient.",
      });
    }
    const child = children[0];
    if (child) {
      conflicts.push({
        kind: "derivation_conflict",
        entity: "ingredient",
        id: child.shortcode,
        detail: "Another ingredient now derives from this ingredient.",
      });
    }
  }
  return conflicts;
}

async function checkRecipeStateAndDependencies(
  db: Database | DrizzleTransaction,
  loaded: LoadedFoodEditReceipt,
  subject: ResolvedSubject,
): Promise<FoodEditUndoConflict[]> {
  const conflicts: FoodEditUndoConflict[] = [];
  const before = loaded.before as RecipeUndoSnapshot;
  const after = loaded.after as RecipeUndoSnapshot;
  const live = await readRecipeUndoSnapshot(db, loaded.entityId as RecipeId);
  if (!live) {
    return [
      {
        kind: "missing_target",
        entity: "recipe",
        id: subject.shortcode,
        detail: "This recipe was deleted.",
      },
    ];
  }
  if (!isEqual(live, after)) {
    conflicts.push({
      kind: "value_changed",
      entity: "recipe",
      id: subject.shortcode,
      detail: "This recipe was modified after the edit.",
    });
  }
  const missingTargets = await checkLiveRecipeTargets(
    db as DrizzleTransaction,
    before,
  );
  for (const target of missingTargets) {
    conflicts.push({
      kind: "missing_target",
      entity: target.entity,
      detail: target.detail,
    });
  }
  const preparations = await loadRecipePreparationDecisions(
    db as DrizzleTransaction,
    loaded.entityId as RecipeId,
  );
  for (const prep of preparations) {
    const stranded = findStrandedPreparationDecisionLines(
      prep.decisions,
      before,
      after,
    );
    if (stranded.length === 0) continue;
    const mealLabel = prep.mealType
      ? `${prep.mealDate} · ${prep.mealType}`
      : prep.mealDate;
    conflicts.push({
      kind: "preparation_decision",
      entity: "meal",
      id: prep.mealShortcode,
      label: mealLabel,
      detail: stranded.some(
        (hit) =>
          hit.reason === "option_changed" ||
          hit.reason === "line_target_changed",
      )
        ? "A cooked meal preparation decision selects an ingredient or option that undoing this edit would replace."
        : "A cooked meal preparation decision references an ingredient line or option that undoing this edit would remove.",
    });
  }
  return conflicts;
}

async function collectUndoConflicts(
  db: Database | DrizzleTransaction,
  loaded: LoadedFoodEditReceipt,
  subject: ResolvedSubject,
): Promise<FoodEditUndoConflict[]> {
  const [laterConflicts, entityConflicts] = await Promise.all([
    checkLaterReceiptsAndAudits(db, loaded, subject),
    loaded.entityKind === "product"
      ? checkProductStateAndDependencies(db, loaded, subject)
      : loaded.entityKind === "ingredient"
        ? checkIngredientStateAndDependencies(db, loaded, subject)
        : checkRecipeStateAndDependencies(db, loaded, subject),
  ]);
  return [...laterConflicts, ...entityConflicts];
}

function summarizeConflictReason(
  conflicts: readonly FoodEditUndoConflict[],
): string {
  if (conflicts.some((c) => c.kind === "newer_edit")) {
    return "Cannot undo because a newer edit changed the same fields. Edit the current record instead.";
  }
  if (conflicts.some((c) => c.kind === "preparation_decision")) {
    return "Cannot undo because a cooked meal preparation depends on an ingredient line added in this edit.";
  }
  if (conflicts.some((c) => c.kind === "missing_target")) {
    return "Cannot undo because a referenced record from before this edit was deleted.";
  }
  if (conflicts.some((c) => c.kind === "derivation_conflict")) {
    return "Cannot undo because derived ingredient relationships changed since this edit.";
  }
  return "Cannot undo because this record changed after the edit.";
}

export async function inspectLatestFoodEditUndo(
  db: Database,
  subject: DiaryHistorySubject,
): Promise<FoodEditUndoStatusOut> {
  const resolved = await resolveFoodSubject(db, subject);
  const latest = await loadLatestFoodEditReceipt(
    db,
    resolved.entityKind,
    resolved.entityId,
  );
  if (!latest) {
    return { status: "none", subject };
  }
  if (!latest.undoneAt) {
    const conflicts = await collectUndoConflicts(db, latest, resolved);
    if (conflicts.length > 0) {
      return {
        status: "blocked",
        subject,
        receiptId: latest.receiptId,
        createdAt: latest.createdAt.toISOString(),
        summary: latest.summary,
        reason: summarizeConflictReason(conflicts),
        conflicts,
      };
    }
  }
  const extraIngredientIds = await loadRecentFoodEditExtraIngredients(
    db,
    resolved.entityKind,
    resolved.entityId,
  );
  const ingredientShortcodes = await resolveIngredientShortcodes(
    db,
    extraIngredientIds,
  );
  const recalc = await inspectRecalculationState(db, {
    ...resolved,
    extraIngredientIds,
    ingredientShortcodes,
  });
  if (latest.undoneAt) {
    return {
      status: "already_undone",
      subject,
      receiptId: latest.receiptId,
      createdAt: latest.createdAt.toISOString(),
      undoneAt: latest.undoneAt.toISOString(),
      summary: latest.summary,
      recalculation: buildRecalculationStatus({
        pendingRecipeCount: recalc.staleRecipeIds.length,
        pendingMealRecipeCount: recalc.staleMealRecipeIds.length,
        afterUndo: true,
      }),
    };
  }
  return {
    status: "undoable",
    subject,
    receiptId: latest.receiptId,
    createdAt: latest.createdAt.toISOString(),
    summary: latest.summary,
    changedFields: latest.changedFields,
    recalculation: buildRecalculationStatus({
      pendingRecipeCount: recalc.staleRecipeIds.length,
      pendingMealRecipeCount: recalc.staleMealRecipeIds.length,
    }),
  };
}

async function applyEntityRestoreInTx(
  tx: DrizzleTransaction,
  actor: ActorContext,
  loaded: LoadedFoodEditReceipt,
): Promise<void> {
  const client = unwrapDb(tx);
  const now = new Date();

  if (loaded.entityKind === "product") {
    const productId = loaded.entityId as ProductId;
    const before = loaded.before as ProductFoodFieldsSnapshot;
    const after = loaded.after as ProductFoodFieldsSnapshot;
    const changed = loaded.changedFields as ProductFoodUndoField[];
    const setValues: Partial<typeof product.$inferInsert> = {};
    if (changed.includes("labelNutrition")) {
      setValues.labelNutrition = before.labelNutrition ?? null;
    }
    if (changed.includes("fdc_id")) {
      setValues.fdc_id = before.fdc_id ?? null;
    }
    if (changed.includes("ingredientId")) {
      setValues.ingredientId = before.ingredientId ?? null;
    }
    if (Object.keys(setValues).length > 0) {
      await client
        .update(product)
        .set({ ...setValues, updatedAt: now })
        .where(and(eq(product.id, productId), notDeleted(product)));
    }
    if (changed.includes("unitMappings")) {
      await restoreProductUnitMappings(
        tx,
        productId,
        before.unitMappings ?? [],
      );
    }
    const auditDiff =
      computeChanges(
        {
          labelNutrition: after.labelNutrition,
          fdc_id: after.fdc_id,
          ingredientId: after.ingredientId,
        },
        {
          labelNutrition: before.labelNutrition,
          fdc_id: before.fdc_id,
          ingredientId: before.ingredientId,
        },
        changed.filter(
          (f): f is "labelNutrition" | "fdc_id" | "ingredientId" =>
            f !== "unitMappings",
        ),
      ) ?? {};
    await logAuditEntry(tx, actor, {
      entityKind: "product",
      entityId: productId,
      action: "update",
      changes: {
        ...auditDiff,
        [FOOD_EDIT_UNDO_AUDIT_FIELD]: { from: null, to: loaded.receiptId },
      },
    });
    await recordChange(tx, {
      kind: "source",
      categories: ["product", "ingredient"],
    });
    return;
  }

  if (loaded.entityKind === "ingredient") {
    const ingredientId = loaded.entityId as IngredientId;
    const before = loaded.before as IngredientFoodFieldsSnapshot;
    const after = loaded.after as IngredientFoodFieldsSnapshot;
    const changed = loaded.changedFields as IngredientFoodUndoField[];
    const setValues: Partial<typeof ingredient.$inferInsert> = {};
    if (changed.includes("derivedFromIngredientId")) {
      setValues.derivedFromIngredientId =
        before.derivedFromIngredientId ?? null;
    }
    if (changed.includes("yieldFactor")) {
      setValues.yieldFactor = before.yieldFactor ?? null;
    }
    if (changed.includes("nutritionMode")) {
      setValues.nutritionMode = before.nutritionMode ?? null;
    }
    if (changed.includes("derivedPart")) {
      setValues.derivedPart = before.derivedPart ?? null;
    }
    if (changed.includes("naKinds")) {
      setValues.naKinds = [...(before.naKinds ?? [])];
    }
    if (Object.keys(setValues).length > 0) {
      await client
        .update(ingredient)
        .set({ ...setValues, updatedAt: now })
        .where(and(eq(ingredient.id, ingredientId), notDeleted(ingredient)));
    }
    const auditDiff = computeChanges(after, before, changed) ?? {};
    await logAuditEntry(tx, actor, {
      entityKind: "ingredient",
      entityId: ingredientId,
      action: "update",
      changes: {
        ...auditDiff,
        [FOOD_EDIT_UNDO_AUDIT_FIELD]: { from: null, to: loaded.receiptId },
      },
    });
    await recordChange(tx, { kind: "source", categories: ["ingredient"] });
    return;
  }

  const recipeId = loaded.entityId as RecipeId;
  const before = loaded.before as RecipeUndoSnapshot;
  const after = loaded.after as RecipeUndoSnapshot;
  await restoreRecipeSnapshot(tx, recipeId, before);
  const auditDiff =
    computeChanges(after.recipe, before.recipe, [
      "name",
      "isStaple",
      "forkedFromRecipeId",
      "defaultSubstituteIngredientId",
    ]) ?? {};
  await logAuditEntry(tx, actor, {
    entityKind: "recipe",
    entityId: recipeId,
    action: "update",
    changes: {
      ...auditDiff,
      [FOOD_EDIT_UNDO_AUDIT_FIELD]: { from: null, to: loaded.receiptId },
    },
  });
  await recordChange(tx, { kind: "source", categories: ["recipe"] });
}

export async function undoFoodEditReceipt(
  db: Database,
  input: UndoFoodEditInput,
  actor: ActorContext,
  services: RecalculationServicePort,
): Promise<UndoFoodEditOut> {
  const resolved = await resolveFoodSubject(db, input.subject);

  const txOutcome = await withTransaction(db, async (tx) => {
    // Take the same locks as the owning writer before checking or mutating.
    if (resolved.entityKind === "product") {
      await acquireMoneyScope(tx, [`product:${resolved.entityId}`]);
      const live = await lockProductIdentifierParents(
        tx,
        [{ entityId: resolved.entityId, entityKind: "product" }],
        { allowMissing: true },
      );
      if (!live) {
        return {
          kind: "refused" as const,
          reason: "This product was deleted.",
          conflicts: [
            {
              kind: "missing_target" as const,
              entity: "product" as const,
              id: resolved.shortcode,
              detail: "This product was deleted.",
            },
          ],
        };
      }
    } else if (resolved.entityKind === "ingredient") {
      await acquireMoneyScope(tx, ["ingredient:derivation"]);
      const [locked] = await unwrapDb(tx)
        .select({ id: ingredient.id })
        .from(ingredient)
        .where(
          and(
            eq(ingredient.id, resolved.entityId as IngredientId),
            notDeleted(ingredient),
          ),
        )
        .for("update");
      if (!locked) {
        return {
          kind: "refused" as const,
          reason: "This ingredient was deleted.",
          conflicts: [
            {
              kind: "missing_target" as const,
              entity: "ingredient" as const,
              id: resolved.shortcode,
              detail: "This ingredient was deleted.",
            },
          ],
        };
      }
    } else {
      await enterRemovalGate(tx);
      const [locked] = await unwrapDb(tx)
        .select({ id: recipe.id })
        .from(recipe)
        .where(
          and(eq(recipe.id, resolved.entityId as RecipeId), notDeleted(recipe)),
        )
        .for("update");
      if (!locked) {
        return {
          kind: "refused" as const,
          reason: "This recipe was deleted.",
          conflicts: [
            {
              kind: "missing_target" as const,
              entity: "recipe" as const,
              id: resolved.shortcode,
              detail: "This recipe was deleted.",
            },
          ],
        };
      }
    }

    const loaded = await loadFoodEditReceiptById(tx, input.receiptId, {
      forUpdate: true,
    });
    if (!loaded) {
      return {
        kind: "refused" as const,
        reason: "Food edit receipt was not found.",
        conflicts: [],
      };
    }
    if (
      loaded.entityKind !== resolved.entityKind ||
      loaded.entityId !== resolved.entityId
    ) {
      return {
        kind: "refused" as const,
        reason: "This edit receipt belongs to a different record.",
        conflicts: [],
      };
    }

    const extraIngredientIds = extraIngredientsForReceipt(loaded);
    const ingredientShortcodes = await resolveIngredientShortcodes(
      tx,
      extraIngredientIds,
    );

    if (loaded.undoneAt) {
      return {
        kind: "already_undone" as const,
        summary: loaded.summary,
        extraIngredientIds,
        ingredientShortcodes,
      };
    }

    const conflicts = await collectUndoConflicts(tx, loaded, resolved);
    if (conflicts.length > 0) {
      return {
        kind: "refused" as const,
        reason: summarizeConflictReason(conflicts),
        conflicts,
      };
    }

    await applyEntityRestoreInTx(tx, actor, loaded);

    const closed = await unwrapDb(tx)
      .update(writeReceipt)
      .set({ undoneAt: new Date() })
      .where(
        and(
          eq(writeReceipt.id, loaded.receiptId),
          sql`${writeReceipt.undoneAt} IS NULL`,
        ),
      )
      .returning({ id: writeReceipt.id });
    if (closed.length !== 1) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Food edit receipt was already consumed concurrently.",
      );
    }

    const affectedRecipeIds = await findAffectedRecipeIds(
      tx,
      resolved.entityKind,
      resolved.entityId,
      extraIngredientIds,
    );
    if (affectedRecipeIds.length > 0) {
      await markRecipesStale(tx, affectedRecipeIds);
    }
    let markedDecisionTotals = 0;
    if (resolved.entityKind === "product") {
      markedDecisionTotals = await markMealRecipeDecisionTotalsStaleForWrite(
        tx,
        {
          table: "Product",
          ids: [resolved.entityId],
          previous: { ingredientId: extraIngredientIds },
        },
      );
    } else if (resolved.entityKind === "ingredient") {
      markedDecisionTotals = await markMealRecipeDecisionTotalsStaleForWrite(
        tx,
        {
          table: "Ingredient",
          ids: [resolved.entityId],
        },
      );
    }
    if (affectedRecipeIds.length > 0 || markedDecisionTotals > 0) {
      await requestDerivedCatchUp(tx);
    }

    return {
      kind: "undone" as const,
      summary: loaded.summary,
      extraIngredientIds,
      ingredientShortcodes,
    };
  });

  if (txOutcome.kind === "refused") {
    return {
      status: "refused",
      subject: input.subject,
      receiptId: input.receiptId,
      reason: txOutcome.reason,
      conflicts: txOutcome.conflicts,
    };
  }

  if (txOutcome.kind === "already_undone") {
    try {
      const stale = await inspectRecalculationState(db, {
        ...resolved,
        extraIngredientIds: txOutcome.extraIngredientIds,
        ingredientShortcodes: txOutcome.ingredientShortcodes,
      });
      return {
        status: "undone",
        subject: input.subject,
        receiptId: input.receiptId,
        alreadyUndone: true,
        summary: txOutcome.summary,
        recalculation: buildRecalculationStatus({
          pendingRecipeCount: stale.staleRecipeIds.length,
          pendingMealRecipeCount: stale.staleMealRecipeIds.length,
          afterUndo: true,
        }),
      };
    } catch (error) {
      return {
        status: "undone",
        subject: input.subject,
        receiptId: input.receiptId,
        alreadyUndone: true,
        summary: txOutcome.summary,
        recalculation: buildRecalculationStatus({
          pendingRecipeCount: 0,
          pendingMealRecipeCount: 0,
          afterUndo: true,
          error: error instanceof Error ? error.message : String(error),
        }),
      };
    }
  }

  const recalc = await runRecalculationForSubject(
    db,
    {
      ...resolved,
      extraIngredientIds: txOutcome.extraIngredientIds,
      ingredientShortcodes: txOutcome.ingredientShortcodes,
    },
    services,
  );
  return {
    status: "undone",
    subject: input.subject,
    receiptId: input.receiptId,
    alreadyUndone: false,
    summary: txOutcome.summary,
    recalculation: buildRecalculationStatus({
      pendingRecipeCount: recalc.pendingRecipeCount,
      pendingMealRecipeCount: recalc.pendingMealRecipeCount,
      afterUndo: true,
      error: recalc.error,
    }),
  };
}

export async function retryFoodEditRecalculation(
  db: Database,
  subject: DiaryHistorySubject,
  services: RecalculationServicePort,
): Promise<RetryFoodEditRecalculationOut> {
  const resolved = await resolveFoodSubject(db, subject);
  const latest = await loadLatestFoodEditReceipt(
    db,
    resolved.entityKind,
    resolved.entityId,
  );
  const extraIngredientIds = await loadRecentFoodEditExtraIngredients(
    db,
    resolved.entityKind,
    resolved.entityId,
  );
  const ingredientShortcodes = await resolveIngredientShortcodes(
    db,
    extraIngredientIds,
  );
  const result = await runRecalculationForSubject(
    db,
    {
      ...resolved,
      extraIngredientIds,
      ingredientShortcodes,
    },
    services,
  );
  return {
    subject,
    recomputedRecipes: result.recomputedRecipes,
    recomputedMealRecipes: result.recomputedMealRecipes,
    recalculation: buildRecalculationStatus({
      pendingRecipeCount: result.pendingRecipeCount,
      pendingMealRecipeCount: result.pendingMealRecipeCount,
      afterUndo: Boolean(latest?.undoneAt),
      error: result.error,
    }),
  };
}

/** Operator inspector summary blocks for food/recipe edit undo receipts. */
export async function foodEditUndoOperatorBlocks(
  db: Database,
  entityKind: FoodEditEntityKind,
  entityId: string,
  shortcode: string,
): Promise<ReportBlock[]> {
  const { rows } = await unwrapDb(db).execute<{
    total: string;
    active: string;
    undone: string;
  }>(sql`
    SELECT
      count(*)::text AS total,
      count(*) FILTER (WHERE "undoneAt" IS NULL)::text AS active,
      count(*) FILTER (WHERE "undoneAt" IS NOT NULL)::text AS undone
    FROM "WriteReceipt"
    WHERE section = ${FOOD_EDIT_UNDO_SECTION}
      AND "entityKind" = ${entityKind}
      AND "survivorId" = ${entityId}::uuid
      AND "sealedAt" IS NOT NULL
  `);
  const counts = rows[0];
  const total = Number(counts?.total ?? 0);
  if (total === 0) return [];
  const latest = await loadLatestFoodEditReceipt(db, entityKind, entityId);
  const extraIngredientIds = await loadRecentFoodEditExtraIngredients(
    db,
    entityKind,
    entityId,
  );
  const ingredientShortcodes = await resolveIngredientShortcodes(
    db,
    extraIngredientIds,
  );
  const recalc = await inspectRecalculationState(db, {
    entityKind,
    entityId,
    shortcode,
    extraIngredientIds,
    ingredientShortcodes,
  });
  const pendingTotal =
    recalc.staleRecipeIds.length + recalc.staleMealRecipeIds.length;
  return [
    {
      kind: "stats",
      title: "Food edit undo receipts",
      figures: [
        { label: "Total receipts", value: total, format: "count" },
        {
          label: "Active receipts",
          value: Number(counts?.active ?? 0),
          format: "count",
        },
        {
          label: "Undone receipts",
          value: Number(counts?.undone ?? 0),
          format: "count",
        },
        ...(latest
          ? [
              {
                label: "Latest edit",
                value: null,
                format: "text" as const,
                text: `${latest.summary} (${latest.undoneAt ? "Undone" : "Recorded"})`,
              },
            ]
          : []),
        {
          label: "Nutrition recalculation",
          value: null,
          format: "text" as const,
          text:
            pendingTotal > 0
              ? `Pending (${recalc.staleRecipeIds.length} recipes, ${recalc.staleMealRecipeIds.length} preparations)`
              : "Up to date",
        },
      ],
    },
  ];
}
