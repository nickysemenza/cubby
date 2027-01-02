import type { Entity } from "@cubby/schemas/entity";
import {
  parseShortcodeFor,
  type ShortcodeType,
} from "@cubby/schemas/values/shortcode";
import { and, asc, eq, type AnyColumn } from "drizzle-orm";
import { alias, type PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import { minorToDollarsSql } from "~/server/db/computed/money";
import {
  databaseForTransaction,
  getDb,
  unwrapDb,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  cookbook,
  entityAttachment,
  entityLink,
  expense,
  financialAccount,
  financialTransaction,
  image,
  ingredient,
  meal,
  mealRecipe,
  product,
  purchase,
  recipe,
  recipeSection,
  recipeSectionIngredient,
  vendor,
} from "~/server/db/schema";
import { loadFieldExplanationEvidenceHooks } from "~/server/entity-kernel/plugins";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";

const SOURCE_LIMIT = 25;
const QUERY_LIMIT = SOURCE_LIMIT + 1;
const RAW_PREVIEW_DEPTH = 4;
const RAW_PREVIEW_FIELDS = 25;

const evidenceJson = z.json();
type FieldExplanationEvidenceValue = z.infer<typeof evidenceJson>;

type FieldCountEvidenceSource = {
  label: string;
  entity: { entityKind: Entity; entityId: string } | null;
  value: FieldExplanationEvidenceValue;
};

export type FieldCountEvidence = {
  sources: FieldCountEvidenceSource[];
  truncated: boolean;
};

type EvidenceDatabase = Database | DrizzleTransaction;
export type EvidenceLoader = (
  db: EvidenceDatabase,
  shortcode: string,
) => Promise<FieldCountEvidence>;

/** Keep the displayed value and its separately loaded evidence on one MVCC snapshot. */
export async function withFieldExplanationSnapshot<T>(
  db: Database,
  fn: (snapshotDb: Database) => Promise<T>,
): Promise<T> {
  return getDb(db).transaction((tx) => fn(databaseForTransaction(tx)), {
    isolationLevel: "repeatable read",
  });
}

function sourcesFromRows<Row>(
  rows: Row[],
  source: (row: Row) => FieldCountEvidenceSource,
): FieldCountEvidence {
  return {
    sources: rows.slice(0, SOURCE_LIMIT).map(source),
    truncated: rows.length > SOURCE_LIMIT,
  };
}

type EntityEvidenceRow = Record<string, FieldExplanationEvidenceValue> & {
  shortcode: string;
};

function entityEvidenceLoader(
  entityKind: Entity & ShortcodeType,
  label: string,
  query: (
    db: ReturnType<typeof unwrapDb>,
    shortcode: string,
  ) => {
    limit: (limit: number) => PromiseLike<EntityEvidenceRow[]>;
  },
): EvidenceLoader {
  return async (db, shortcode) => {
    const rows = await query(unwrapDb(db), shortcode).limit(QUERY_LIMIT);
    return sourcesFromRows(rows, ({ shortcode, ...value }) => ({
      label,
      entity: {
        entityKind,
        entityId: parseShortcodeFor(entityKind, shortcode),
      },
      value,
    }));
  };
}

function liveEvidenceOwner(
  owner: PgTable & { shortcode: AnyColumn },
  shortcode: string,
  ...related: PgTable[]
) {
  return and(
    eq(owner.shortcode, shortcode),
    notDeleted(owner),
    ...related.map(notDeleted),
  );
}

export async function loadProductComponentEvidence(
  db: EvidenceDatabase,
  shortcode: string,
): Promise<FieldCountEvidence> {
  const owner = alias(product, "fieldExplanationComponentOwner");
  const component = alias(product, "fieldExplanationComponentTarget");
  const rows = await unwrapDb(db)
    .select({
      shortcode: component.shortcode,
      name: component.name,
      quantity: entityLink.quantity,
      deletedAt: component.deletedAt,
    })
    .from(entityLink)
    .innerJoin(owner, eq(owner.id, entityLink.fromEntityId))
    // The canonical scalar counts a live edge even if its target was deleted.
    .innerJoin(component, eq(component.id, entityLink.toEntityId))
    .where(
      and(
        eq(owner.shortcode, shortcode),
        notDeleted(owner),
        liveLinks("productComponent"),
      ),
    )
    .orderBy(asc(component.name), asc(entityLink.id))
    .limit(QUERY_LIMIT);
  return sourcesFromRows(rows, (row) => ({
    label: "Component relationship",
    entity: {
      entityKind: "product",
      entityId: parseShortcodeFor("product", row.shortcode),
    },
    value: {
      name: row.name,
      quantity: row.quantity,
      targetDeleted: row.deletedAt !== null,
    },
  }));
}

function expenseEvidenceLoader(
  owner: typeof product | typeof purchase,
  ownerId: typeof expense.productId | typeof expense.purchaseId,
): EvidenceLoader {
  return entityEvidenceLoader("expense", "Expense line", (db, shortcode) =>
    db
      .select({
        shortcode: expense.shortcode,
        name: expense.name,
        cost: expenseCostDollarsSql(),
        date: expense.date,
        lineKind: expense.lineKind,
        future: expense.future,
        productQuantity: expense.productQuantity,
      })
      .from(expense)
      .innerJoin(owner, eq(owner.id, ownerId))
      .where(liveEvidenceOwner(owner, shortcode, expense))
      .orderBy(asc(expense.date), asc(expense.shortcode)),
  );
}

export const loadProductExpenseEvidence = expenseEvidenceLoader(
  product,
  expense.productId,
);

export const loadRecipeMealEvidence = entityEvidenceLoader(
  "meal",
  "Meal-recipe relationship",
  (db, shortcode) =>
    db
      .select({
        shortcode: meal.shortcode,
        name: meal.name,
        date: meal.date,
        mealType: meal.mealType,
        mealKind: meal.mealKind,
      })
      .from(mealRecipe)
      .innerJoin(recipe, eq(recipe.id, mealRecipe.recipeId))
      .innerJoin(meal, eq(meal.id, mealRecipe.mealId))
      .where(liveEvidenceOwner(recipe, shortcode, mealRecipe, meal))
      .orderBy(asc(meal.date), asc(meal.shortcode)),
);

export const loadIngredientRecipeEvidence = entityEvidenceLoader(
  "recipe",
  "Recipe using ingredient",
  (db, shortcode) =>
    db
      .selectDistinct({ shortcode: recipe.shortcode, name: recipe.name })
      .from(ingredient)
      .innerJoin(
        recipeSectionIngredient,
        eq(recipeSectionIngredient.ingredientId, ingredient.id),
      )
      .innerJoin(
        recipeSection,
        eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
      )
      .innerJoin(recipe, eq(recipe.id, recipeSection.recipeId))
      .where(
        liveEvidenceOwner(
          ingredient,
          shortcode,
          recipeSectionIngredient,
          recipeSection,
          recipe,
        ),
      )
      .orderBy(asc(recipe.name), asc(recipe.shortcode)),
);

export const loadCookbookRecipeEvidence = entityEvidenceLoader(
  "recipe",
  "Imported live recipe",
  (db, shortcode) =>
    db
      .select({ shortcode: recipe.shortcode, name: recipe.name })
      .from(recipe)
      .innerJoin(cookbook, eq(cookbook.id, recipe.cookbookId))
      .where(liveEvidenceOwner(cookbook, shortcode, recipe))
      .orderBy(asc(recipe.name), asc(recipe.shortcode)),
);

type BoundedJson = { value: FieldExplanationEvidenceValue; truncated: boolean };

/** Recursively bound a JSON payload by depth, array/object widths, and optional node budget. */
export function boundJsonValue(
  value: FieldExplanationEvidenceValue,
  options: {
    readonly maxDepth: number;
    readonly maxArrayItems: number;
    readonly maxObjectFields: number;
    readonly placeholder: string;
    readonly preservePrimitivesAtMaxDepth?: boolean;
    readonly budget?: { remaining: number };
  },
  depth = 0,
): BoundedJson {
  if (
    options.preservePrimitivesAtMaxDepth &&
    (value === null || typeof value !== "object")
  ) {
    return { value, truncated: false };
  }
  if (
    (options.budget && options.budget.remaining <= 0) ||
    depth >= options.maxDepth
  ) {
    return { value: options.placeholder, truncated: true };
  }
  if (options.budget) options.budget.remaining -= 1;
  if (value === null || typeof value !== "object") {
    return { value, truncated: false };
  }
  if (Array.isArray(value)) {
    const kept = value.slice(0, options.maxArrayItems);
    let truncated = kept.length !== value.length;
    const bounded: FieldExplanationEvidenceValue[] = [];
    for (const item of kept) {
      const result = boundJsonValue(item, options, depth + 1);
      bounded.push(result.value);
      truncated ||= result.truncated;
      if (options.budget && options.budget.remaining <= 0) {
        truncated ||= bounded.length !== kept.length;
        break;
      }
    }
    return { value: bounded, truncated };
  }
  const allEntries = Object.entries(value);
  const kept = allEntries.slice(0, options.maxObjectFields);
  let truncated = kept.length !== allEntries.length;
  const bounded: Record<string, FieldExplanationEvidenceValue> = {};
  for (const [key, item] of kept) {
    const result = boundJsonValue(item, options, depth + 1);
    bounded[key] = result.value;
    truncated ||= result.truncated;
    if (options.budget && options.budget.remaining <= 0) {
      truncated ||= Object.keys(bounded).length !== kept.length;
      break;
    }
  }
  return { value: bounded, truncated };
}

export async function loadCookbookSourceRecipeEvidence(
  db: EvidenceDatabase,
  shortcode: string,
): Promise<FieldCountEvidence> {
  const { cookbookSourceRecipeCountSql } =
    await loadFieldExplanationEvidenceHooks();
  const [row] = await unwrapDb(db)
    .select({
      shortcode: cookbook.shortcode,
      name: cookbook.name,
      sourceLabel: cookbook.sourceLabel,
      sourceRecipeCount: cookbookSourceRecipeCountSql(cookbook.rawJson),
      importedAt: cookbook.importedAt,
      rawJson: cookbook.rawJson,
    })
    .from(cookbook)
    .where(and(eq(cookbook.shortcode, shortcode), notDeleted(cookbook)))
    .limit(1);
  if (!row) return { sources: [], truncated: false };
  const rawImport = boundJsonValue(evidenceJson.parse(row.rawJson), {
    maxDepth: RAW_PREVIEW_DEPTH,
    maxArrayItems: RAW_PREVIEW_FIELDS,
    maxObjectFields: RAW_PREVIEW_FIELDS,
    placeholder: "[stored import preview truncated]",
    preservePrimitivesAtMaxDepth: true,
  });
  return {
    sources: [
      {
        label: "Stored cookbook import",
        entity: {
          entityKind: "cookbook",
          entityId: parseShortcodeFor("cookbook", row.shortcode),
        },
        value: {
          basis:
            "Counted from the stored import; this is not a live recipe count.",
          name: row.name,
          sourceLabel: row.sourceLabel,
          importedAt: row.importedAt.toISOString(),
          sourceRecipeCount: row.sourceRecipeCount,
          rawImportPreview: rawImport.value,
        },
      },
    ],
    truncated: rawImport.truncated,
  };
}

export const loadVendorPurchaseEvidence = entityEvidenceLoader(
  "purchase",
  "Purchase",
  (db, shortcode) =>
    db
      .select({
        shortcode: purchase.shortcode,
        orderId: purchase.orderId,
        displayLabel: purchase.displayLabel,
        date: purchase.date,
      })
      .from(purchase)
      .innerJoin(vendor, eq(vendor.id, purchase.vendorId))
      .where(liveEvidenceOwner(vendor, shortcode, purchase))
      .orderBy(asc(purchase.date), asc(purchase.shortcode)),
);

export const loadPurchaseExpenseEvidence = expenseEvidenceLoader(
  purchase,
  expense.purchaseId,
);

export const loadPurchaseDocumentEvidence = entityEvidenceLoader(
  "image",
  "Purchase document",
  (db, shortcode) =>
    db
      .select({
        shortcode: image.shortcode,
        filename: image.filename,
        documentKind: entityAttachment.documentKind,
      })
      .from(entityAttachment)
      .innerJoin(purchase, eq(purchase.id, entityAttachment.entityId))
      .innerJoin(image, eq(image.id, entityAttachment.imageId))
      .where(liveEvidenceOwner(purchase, shortcode, entityAttachment, image))
      .orderBy(
        asc(entityAttachment.sortOrder),
        asc(entityAttachment.createdAt),
      ),
);

export const loadFinancialAccountTransactionEvidence = entityEvidenceLoader(
  "financialTransaction",
  "Financial transaction",
  (db, shortcode) =>
    db
      .select({
        shortcode: financialTransaction.shortcode,
        amount: minorToDollarsSql(
          financialTransaction.amount,
          "numeric",
        ).mapWith(Number),
        status: financialTransaction.status,
        transactionDate: financialTransaction.transactionDate,
        postedDate: financialTransaction.postedDate,
        merchant: financialTransaction.merchant,
      })
      .from(financialTransaction)
      .innerJoin(
        financialAccount,
        eq(financialAccount.id, financialTransaction.accountId),
      )
      .where(
        liveEvidenceOwner(financialAccount, shortcode, financialTransaction),
      )
      .orderBy(
        asc(financialTransaction.transactionDate),
        asc(financialTransaction.shortcode),
      ),
);
