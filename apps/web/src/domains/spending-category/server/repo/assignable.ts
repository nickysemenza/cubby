import type {
  EntityId,
  SpendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import { and, count, eq, inArray } from "drizzle-orm";
import { uniq } from "es-toolkit";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  productCategory,
  purchase,
  spendingCategory,
  vendor,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

const formatGroupOnlyError = (name: string, shortcode: string) =>
  createAppError(
    "CONSTRAINT_VIOLATION",
    `Spending category ${name} (${shortcode}) is group-only and cannot be assigned directly. Choose a child category instead.`,
  );

/** Refuses assigning any SpendingCategory marked `groupOnly`. */
export async function assertAssignableSpendingCategories(
  db: Database | DrizzleTransaction,
  ids: readonly (EntityId<"spendingCategory"> | null | undefined)[],
): Promise<void> {
  const uniqueIds = uniq(
    ids.filter((id): id is EntityId<"spendingCategory"> => id != null),
  );
  if (uniqueIds.length === 0) return;
  const [blocked] = await unwrapDb(db)
    .select({
      name: spendingCategory.name,
      shortcode: spendingCategory.shortcode,
    })
    .from(spendingCategory)
    .where(
      and(
        inArray(spendingCategory.id, uniqueIds),
        eq(spendingCategory.groupOnly, true),
        notDeleted(spendingCategory),
      ),
    )
    .limit(1);
  if (blocked) throw formatGroupOnlyError(blocked.name, blocked.shortcode);
}

/** Refuses assigning a single SpendingCategory marked `groupOnly`. */
export async function assertAssignableSpendingCategory(
  db: Database | DrizzleTransaction,
  id: EntityId<"spendingCategory"> | null | undefined,
): Promise<void> {
  if (id == null) return;
  await assertAssignableSpendingCategories(db, [id]);
}

/** Refuses targeting a `groupOnly` SpendingCategory by public shortcode. */
export async function assertAssignableSpendingCategoryShortcode(
  db: Database | DrizzleTransaction,
  shortcode: SpendingCategoryShortcode | string | null | undefined,
): Promise<void> {
  if (!shortcode) return;
  const normalized = shortcode.trim().toUpperCase();
  const [blocked] = await unwrapDb(db)
    .select({
      name: spendingCategory.name,
      shortcode: spendingCategory.shortcode,
    })
    .from(spendingCategory)
    .where(
      and(
        eq(spendingCategory.shortcode, normalized),
        eq(spendingCategory.groupOnly, true),
        notDeleted(spendingCategory),
      ),
    )
    .limit(1);
  if (blocked) throw formatGroupOnlyError(blocked.name, blocked.shortcode);
}

export type DirectSpendingCategoryCounts = {
  expenses: number;
  purchases: number;
  vendors: number;
  productCategories: number;
};

/** Counts live direct assignment edges pointing at one or more SpendingCategories. */
export async function countDirectSpendingCategoryAssignments(
  db: Database | DrizzleTransaction,
  ids: readonly EntityId<"spendingCategory">[],
): Promise<DirectSpendingCategoryCounts> {
  const uniqueIds = uniq(ids);
  if (uniqueIds.length === 0) {
    return { expenses: 0, purchases: 0, vendors: 0, productCategories: 0 };
  }
  const q = unwrapDb(db);
  const [[exp], [pur], [ven], [pc]] = await Promise.all([
    q
      .select({ total: count() })
      .from(expense)
      .where(
        and(
          inArray(expense.spendingCategoryId, uniqueIds),
          notDeleted(expense),
        ),
      ),
    q
      .select({ total: count() })
      .from(purchase)
      .where(
        and(
          inArray(purchase.spendingCategoryId, uniqueIds),
          notDeleted(purchase),
        ),
      ),
    q
      .select({ total: count() })
      .from(vendor)
      .where(
        and(
          inArray(vendor.defaultSpendingCategoryId, uniqueIds),
          notDeleted(vendor),
        ),
      ),
    q
      .select({ total: count() })
      .from(productCategory)
      .where(
        and(
          inArray(productCategory.spendingCategoryId, uniqueIds),
          notDeleted(productCategory),
        ),
      ),
  ]);
  return {
    expenses: Number(exp?.total ?? 0),
    purchases: Number(pur?.total ?? 0),
    vendors: Number(ven?.total ?? 0),
    productCategories: Number(pc?.total ?? 0),
  };
}

function summarizeDirectCounts(counts: DirectSpendingCategoryCounts): string {
  const parts: string[] = [];
  if (counts.expenses > 0)
    parts.push(`${counts.expenses} expense${counts.expenses === 1 ? "" : "s"}`);
  if (counts.purchases > 0)
    parts.push(
      `${counts.purchases} purchase${counts.purchases === 1 ? "" : "s"}`,
    );
  if (counts.vendors > 0)
    parts.push(`${counts.vendors} vendor${counts.vendors === 1 ? "" : "s"}`);
  if (counts.productCategories > 0)
    parts.push(
      `${counts.productCategories} item categor${counts.productCategories === 1 ? "y" : "ies"}`,
    );
  return parts.join(", ");
}

/**
 * Refuses leaving any direct assignment on a `groupOnly` SpendingCategory
 * (when toggling `groupOnly: true` or merging into a `groupOnly` keeper).
 */
export async function assertNoDirectSpendingCategoryAssignments(
  db: Database | DrizzleTransaction,
  id: EntityId<"spendingCategory">,
  context: "toggle" | "merge" = "toggle",
): Promise<void> {
  const counts = await countDirectSpendingCategoryAssignments(db, [id]);
  const summary = summarizeDirectCounts(counts);
  if (!summary) return;
  const [row] = await unwrapDb(db)
    .select({
      name: spendingCategory.name,
      shortcode: spendingCategory.shortcode,
    })
    .from(spendingCategory)
    .where(and(eq(spendingCategory.id, id), notDeleted(spendingCategory)))
    .limit(1);
  const label = row ? `${row.name} (${row.shortcode})` : id;
  if (context === "merge") {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Cannot merge direct assignments (${summary}) into group-only spending category ${label}. Reassign them to a child category first.`,
    );
  }
  throw createAppError(
    "CONSTRAINT_VIOLATION",
    `Cannot mark spending category ${label} as group-only while it has direct assignments (${summary}). Reassign them to child categories first.`,
  );
}
