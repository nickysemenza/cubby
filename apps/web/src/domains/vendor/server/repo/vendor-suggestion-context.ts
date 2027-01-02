import { createHash } from "node:crypto";

import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { categoryMappingSchema } from "@cubby/schemas/spending-classification";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { categoryMappingSql } from "~/domains/product-category/server/repo/category-connections";
import {
  type SpendingCategoryCandidate,
  spendingSuggestionOptions,
} from "~/domains/spending-category/server/repo/suggestion-options";
import type { Database, DrizzleTransaction } from "~/server/db";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import {
  expense,
  product,
  productCategory,
  purchase,
  spendingCategory,
  vendor,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const principalLine = sqlEnumConstant(
  expenseLineKindSchema,
  expenseLineKindSchema.enum.principal,
);

const formatCategoryGroupLabel = (
  name: string | null,
  principalLineCount: number,
  distinctPurchaseCount: number,
) =>
  `${name} · ${principalLineCount} lines / ${distinctPurchaseCount} purchases`;

/** Authoritative saved evidence deliberately excludes vendor-resolved category summaries. */
export async function loadVendorSuggestionContext(
  db: Database | DrizzleTransaction,
  code: string,
) {
  const id = await resolveOrThrow(db, "vendor", code);
  const context = (await loadVendorSuggestionContexts(db, [id])).get(id);
  if (!context) throw new Error(`Vendor ${code} was not found`);
  return context;
}

/** Every live Vendor's evidence by id, exactly as it reads on its own. */
export async function loadVendorSuggestionContexts(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<string, VendorSuggestionContext>> {
  if (!ids.length) return new Map();
  const database = unwrapDb(db);
  const roots = await database
    .select({
      id: vendor.id,
      code: vendor.shortcode,
      name: vendor.name,
      website: vendor.website,
      notes: vendor.notes,
      spendingProfile: vendor.spendingProfile,
      defaultSpendingCategoryId: vendor.defaultSpendingCategoryId,
    })
    .from(vendor)
    .where(
      and(
        inArray(
          vendor.id,
          ids.map((id) => parseEntityId("vendor", id)),
        ),
        notDeleted(vendor),
      ),
    );
  if (!roots.length) return new Map();
  const lineCategory = alias(spendingCategory, "lineSpendingCategory");
  const purchaseCategory = alias(spendingCategory, "purchaseSpendingCategory");
  const rows = await database
    .select({
      vendorId: purchase.vendorId,
      shortcode: expense.shortcode,
      name: expense.name,
      cost: expenseCostDollarsSql(),
      purchase: purchase.shortcode,
      product: product.shortcode,
      productName: product.name,
      productCategoryId: productCategory.shortcode,
      productCategory: productCategory.name,
      productCategoryEmoji: productCategory.emoji,
      mapping: sql<unknown>`CASE WHEN ${productCategory.id} IS NULL THEN NULL ELSE ${categoryMappingSql(outer(productCategory.id))} END`,
      explicitSpendingCategory: lineCategory.name,
      purchaseSpendingCategory: purchaseCategory.name,
      economicRole: expense.economicRole,
    })
    .from(expense)
    .innerJoin(
      purchase,
      and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
    )
    .leftJoin(
      product,
      and(eq(product.id, expense.productId), notDeleted(product)),
    )
    .leftJoin(
      productCategory,
      and(
        eq(productCategory.id, product.categoryId),
        notDeleted(productCategory),
      ),
    )
    .leftJoin(
      lineCategory,
      and(
        eq(lineCategory.id, expense.spendingCategoryId),
        notDeleted(lineCategory),
      ),
    )
    .leftJoin(
      purchaseCategory,
      and(
        eq(purchaseCategory.id, purchase.spendingCategoryId),
        ne(purchase.spendingCategoryOrigin, "source"),
        notDeleted(purchaseCategory),
      ),
    )
    .where(
      // Each Vendor keeps its own limit.
      sql`${expense.id} IN (
        SELECT line.id FROM unnest(${uuidArrayParam(roots.map(({ id }) => id))}) AS seller(id)
        CROSS JOIN LATERAL (
          SELECT e.id FROM "Expense" e
          JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
          WHERE p."vendorId" = seller.id AND ${notDeleted("e")} AND e."lineKind" = ${principalLine}
          ORDER BY e.shortcode LIMIT 201
        ) line
      )`,
    )
    .orderBy(asc(expense.shortcode));
  const linesByVendor = new Map<string, VendorEvidenceLine[]>();
  for (const { vendorId, ...row } of rows) {
    if (!vendorId) continue;
    const line = {
      ...row,
      mapping: categoryMappingSchema.nullable().parse(row.mapping),
    };
    const owned = linesByVendor.get(vendorId);
    if (owned) owned.push(line);
    else linesByVendor.set(vendorId, [line]);
  }
  const categories = await spendingSuggestionOptions(db);
  return new Map(
    roots.map(({ id, code, ...root }) => [
      id,
      vendorSuggestionContext(
        code,
        root,
        linesByVendor.get(id) ?? [],
        categories,
      ),
    ]),
  );
}

type VendorSuggestionContext = ReturnType<typeof vendorSuggestionContext>;
type VendorEvidenceLine = {
  shortcode: string;
  name: string;
  cost: number | null;
  purchase: string;
  product: string | null;
  productName: string | null;
  productCategoryId: string | null;
  productCategory: string | null;
  productCategoryEmoji: string | null;
  mapping: z.output<typeof categoryMappingSchema> | null;
  explicitSpendingCategory: string | null;
  purchaseSpendingCategory: string | null;
  economicRole: typeof expense.$inferSelect.economicRole;
};

function vendorSuggestionContext(
  code: string,
  root: Pick<
    typeof vendor.$inferSelect,
    | "name"
    | "website"
    | "notes"
    | "spendingProfile"
    | "defaultSpendingCategoryId"
  >,
  lines: VendorEvidenceLine[],
  categories: SpendingCategoryCandidate[],
) {
  const truncated = lines.length > 200;
  const sample = lines.slice(0, 200);
  const evidenceRule =
    "Explicit line and purchase categories and ProductCategory mappings are independent evidence. The saved vendor default and profile are review targets, never evidence proving themselves. Costs retain their signs; refunds, reimbursements and adjustments are not new purchased goods.";
  // The fingerprint fences apply on the full saved evidence; the prompt names
  // records by name and path, and keeps purchase codes only to group lines.
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        subject: JSON.stringify({
          savedVendor: root,
          principalLines: sample,
          truncated,
          evidenceRule,
        }),
        categories,
      }),
    )
    .digest("hex");
  // Both review targets stay in the fingerprint, never in the model input.
  const basis = { name: root.name, website: root.website, notes: root.notes };
  // Null fields tell the model nothing, so the replacer drops them.
  const subject = JSON.stringify(
    {
      savedVendor: basis,
      principalLines: sample.map(
        ({
          shortcode: _shortcode,
          product: _product,
          productCategoryId: _productCategoryId,
          ...line
        }) => line,
      ),
      truncated,
      evidenceRule,
    },
    (_key, value: unknown) => (value === null ? undefined : value),
  );
  const groups = new Map<
    string,
    {
      id: string;
      name: string;
      emoji: string | null;
      principalLineCount: number;
      purchases: Set<string>;
    }
  >();
  for (const line of sample) {
    if (!line.productCategoryId) continue;
    const group = groups.get(line.productCategoryId) ?? {
      id: line.productCategoryId,
      name:
        line.mapping?.path ?? line.productCategory ?? line.productCategoryId,
      emoji: line.productCategoryEmoji,
      principalLineCount: 0,
      purchases: new Set<string>(),
    };
    group.principalLineCount++;
    group.purchases.add(line.purchase);
    groups.set(group.id, group);
  }
  return {
    publicId: code,
    subject,
    categories,
    fingerprint,
    lines: sample,
    truncated,
    hasSignal: lines.length > 0 || !!root.name,
    basis,
    groups: [...groups.values()].map(({ purchases, ...group }) => ({
      ...group,
      name: formatCategoryGroupLabel(
        group.name,
        group.principalLineCount,
        purchases.size,
      ),
      distinctPurchaseCount: purchases.size,
    })),
    unknownLineCount: sample.filter((line) => !line.productCategoryId).length,
  };
}

/** Full coverage for the evidence breakdown; the AI's bounded sample never supplies these totals. */
export async function loadVendorCategoryEvidence(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return new Map();
  const rows = await unwrapDb(db).execute(
    sql`SELECT p."vendorId" AS "vendorId", pc.shortcode AS id,pc.emoji,
    CASE WHEN pc.id IS NULL THEN NULL ELSE ${categoryMappingSql(sql`pc.id`)}->>'path' END AS name,
    count(*)::int AS "principalLineCount",count(DISTINCT p.id)::int AS "distinctPurchaseCount"
    FROM "Expense" e JOIN "Purchase" p ON p.id=e."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "Product" g ON g.id=e."productId" AND ${notDeleted("g")}
    LEFT JOIN "ProductCategory" pc ON pc.id=g."categoryId" AND ${notDeleted("pc")}
    WHERE p."vendorId"=ANY(${uuidArrayParam(ids)}) AND ${notDeleted("e")} AND e."lineKind"=${principalLine}
    GROUP BY p."vendorId",pc.id,pc.shortcode,pc.emoji ORDER BY pc.shortcode NULLS LAST`,
    "objects",
  );
  const evidence = z
    .array(
      z.object({
        vendorId: z.string(),
        id: z.string().nullable(),
        name: z.string().nullable(),
        emoji: z.string().nullable(),
        principalLineCount: z.number(),
        distinctPurchaseCount: z.number(),
      }),
    )
    .parse(rows);
  return new Map(
    ids.map((id) => {
      const groups = evidence.filter((group) => group.vendorId === id);
      return [
        id,
        {
          purchasedCategories: groups.flatMap(
            ({ vendorId: _vendorId, ...group }) =>
              group.id
                ? [
                    {
                      ...group,
                      id: parseShortcodeFor("productCategory", group.id),
                      name: formatCategoryGroupLabel(
                        group.name,
                        group.principalLineCount,
                        group.distinctPurchaseCount,
                      ),
                    },
                  ]
                : [],
          ),
          principalLineCount: groups.reduce(
            (sum, group) => sum + group.principalLineCount,
            0,
          ),
          unknownCategoryLineCount:
            groups.find((group) => group.id === null)?.principalLineCount ?? 0,
        },
      ] as const;
    }),
  );
}
