import type {
  LedgerPartyId,
  ProductExperienceId,
  ProductId,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  type ProductRatingProfile,
  ratingProfileFor,
} from "@cubby/schemas/product-rating-profiles";
import { and, asc, desc, eq, inArray, or, type SQL, sql } from "drizzle-orm";

import { getProductCoverImageUrlsByProductIds } from "~/domains/product/server/repo/list-scaffold";
import type { RankingTarget } from "~/domains/ranking/lib/compute-ranking";
import { rankKey } from "~/domains/ranking/lib/product-rank";
import { seedThetaFromRating } from "~/domains/ranking/lib/scale";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveSourceSql } from "~/server/db/computed/effective-field";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  image,
  place,
  product,
  productCategory,
  productExperience,
  productExperienceParticipant,
  type rankingComparison,
  vendor,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

type Db = Database | DrizzleTransaction;

/** A member's own average score anchors a Product as a gut rating anchors a concert set. */
const PRODUCT_PRIOR_ALPHA = 2;

/** When an experience happened, or was logged if nobody said. */
const experienceDay = sql<string>`coalesce(${productExperience.date}, to_char(${productExperience.createdAt}, 'YYYY-MM-DD'))`;

/** Newest experience first, breaking same-day ties by creation time and id. */
export const newestExperienceOrder = [
  desc(experienceDay),
  desc(productExperience.createdAt),
  asc(productExperience.id),
];

/** Every category with the scope its Products rank in and the profile that applies. */
export async function loadRatingCategories(db: Db) {
  const rows = await repositoryQueries(db)
    .select({
      id: productCategory.id,
      shortcode: productCategory.shortcode,
      name: productCategory.name,
      emoji: productCategory.emoji,
      groupOnly: productCategory.groupOnly,
      ratingProfile: productCategory.ratingProfile,
      source: effectiveSourceSql("productCategory", "ratingProfile"),
    })
    .from(productCategory)
    .where(notDeleted(productCategory))
    .orderBy(asc(productCategory.name), asc(productCategory.id));
  const byId = new Map(rows.map((row) => [row.id as string, row]));
  return rows.map((row) => {
    // The category whose choice of profile applies here, else the category itself.
    const scope = byId.get(row.source?.id ?? row.id) ?? row;
    return {
      id: row.id,
      code: parseShortcodeFor("productCategory", row.shortcode),
      name: row.name,
      emoji: row.emoji,
      groupOnly: row.groupOnly,
      scopeId: scope.id,
      profileKey: scope.ratingProfile,
      profile: ratingProfileFor(scope.ratingProfile),
    };
  });
}
type RatingCategory = Awaited<ReturnType<typeof loadRatingCategories>>[number];

export async function ratingCategory(
  db: Db,
  categories: readonly RatingCategory[],
  code: string,
): Promise<RatingCategory> {
  const id = await resolveOrThrow(db, "productCategory", code);
  const found = categories.find((row) => row.id === id);
  if (!found) throw new Error(`product category ${code} was not loaded`);
  return found;
}

/**
 * Every Product with an experience, plus those `also` selects, and the rank
 * each shares. Tried Products take precedence, then Product creation order.
 */
export async function loadProductRanks(db: Db, also?: SQL) {
  const categories = await loadRatingCategories(db);
  const categoryById = new Map(categories.map((row) => [row.id, row]));
  const recorded = (live: SQL) =>
    sql<boolean>`EXISTS (SELECT 1 FROM "ProductExperience" pe WHERE pe."productId" = ${product.id} AND ${live})`;
  const rows = await repositoryQueries(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      brandId: product.brandId,
      brand: vendor.name,
      size: product.size,
      attributes: product.attributes,
      categoryId: product.categoryId,
      tried: recorded(notDeleted("pe")),
    })
    .from(product)
    .leftJoin(vendor, eq(vendor.id, product.brandId))
    .where(and(notDeleted(product), or(recorded(sql`true`), also)))
    .orderBy(asc(product.createdAt), asc(product.id));
  const products = rows
    .map((row) => {
      const category = row.categoryId
        ? (categoryById.get(row.categoryId) ?? null)
        : null;
      return {
        ...row,
        code: parseShortcodeFor("product", row.shortcode),
        category,
        key: JSON.stringify([
          category?.scopeId ?? null,
          rankKey(row, category?.profile ?? ratingProfileFor(null)),
        ]),
      };
    })
    .toSorted((a, b) => Number(b.tried) - Number(a.tried));
  const byRank = new Map<string, (typeof products)[number]>();
  for (const row of products)
    if (!byRank.has(row.key)) byRank.set(row.key, row);
  const productById = new Map(products.map((row) => [row.id, row]));

  return {
    categories,
    products,
    productById,
    /** The Product that stands for everything sharing this one's rank. */
    targetOf: (id: ProductId) => {
      const row = productById.get(id);
      return row && byRank.get(row.key);
    },
  };
}
export type ProductRanks = Awaited<ReturnType<typeof loadProductRanks>>;
export type RatedProductRow = ProductRanks["products"][number];

/** Every participation these members have or had, newest occasion first. */
const memberExperiences = (db: Db, memberIds: readonly LedgerPartyId[]) =>
  repositoryQueries(db)
    .select({
      experienceId: productExperience.id,
      memberId: productExperienceParticipant.ledgerPartyId,
      productId: productExperience.productId,
      moved: sql<boolean>`${productExperience.previousProductId} IS NOT NULL`,
      live: sql<boolean>`${notDeleted(productExperience)} AND ${notDeleted(productExperienceParticipant)}`,
      date: productExperience.date,
      score: productExperienceParticipant.score,
      placeName: place.name,
      imageKey: image.key,
    })
    .from(productExperienceParticipant)
    .innerJoin(
      productExperience,
      eq(productExperience.id, productExperienceParticipant.experienceId),
    )
    .leftJoin(
      place,
      and(eq(place.id, productExperience.placeId), notDeleted(place)),
    )
    .leftJoin(image, eq(image.id, productExperience.imageId))
    .where(inArray(productExperienceParticipant.ledgerPartyId, [...memberIds]))
    .orderBy(...newestExperienceOrder);

const targetText = (
  { name, brand, size, attributes }: RatedProductRow,
  { fields, sameRank }: ProductRatingProfile,
) => {
  const ranked = fields.filter(({ key }) => sameRank?.includes(key));
  return {
    label: [
      name,
      ...ranked.flatMap(({ key }) => {
        const value = attributes[key];
        return value && !name.includes(value) ? [value] : [];
      }),
    ].join(" "),
    subtitle:
      [
        brand,
        ...ranked.flatMap(({ key, label }) =>
          attributes[key] ? [] : [`${label} unknown`],
        ),
        sameRank ? null : size,
      ]
        .filter(Boolean)
        .join(" · ") || null,
  };
};

type VoteRow = Pick<
  typeof rankingComparison.$inferSelect,
  "ledgerPartyId" | "experienceAIds" | "experienceBIds"
>;

/** What these members can rank in one category's scope, and where their votes count. */
export async function loadProductRatings(
  db: Db,
  categoryCode: string | undefined,
  memberIds: readonly LedgerPartyId[],
) {
  if (!categoryCode)
    throw createAppError(
      "INVALID_INPUT",
      "Pass categoryId to rank a category's Products.",
    );
  const [ranks, experiences] = await Promise.all([
    loadProductRanks(db),
    memberIds.length > 0 ? memberExperiences(db, memberIds) : [],
  ]);
  const { scopeId } = await ratingCategory(db, ranks.categories, categoryCode);
  const targetInScope = (id: ProductId) => {
    const target = ranks.targetOf(id);
    return target?.category?.scopeId === scopeId ? target : undefined;
  };

  const tried = new Map<string, Array<(typeof experiences)[number]>>();
  const byVoterExperience = new Map<string, (typeof experiences)[number]>();
  for (const row of experiences) {
    byVoterExperience.set(`${row.memberId}:${row.experienceId}`, row);
    const target = row.live ? targetInScope(row.productId) : undefined;
    if (!target) continue;
    const key = `${row.memberId}:${target.id}`;
    const bucket = tried.get(key);
    if (bucket) bucket.push(row);
    else tried.set(key, [row]);
  }
  const inScope = ranks.products.flatMap(({ id }) => {
    const target = targetInScope(id);
    return target ? [{ id, targetId: target.id }] : [];
  });
  const targetIds = [...new Set(inScope.map(({ targetId }) => targetId))];
  const productCovers = await getProductCoverImageUrlsByProductIds(
    db,
    inScope.map(({ id }) => id),
  );
  // A target comes before the others in its rank, so its own cover wins.
  const covers = new Map<ProductId, string>();
  for (const { id, targetId } of inScope) {
    const cover = productCovers.get(id);
    if (cover && !covers.has(targetId)) covers.set(targetId, cover);
  }

  const targets = (memberId: LedgerPartyId): RankingTarget[] =>
    targetIds
      .flatMap((id): RankingTarget[] => {
        const own = tried.get(`${memberId}:${id}`);
        const target = ranks.productById.get(id);
        const latest = own?.[0];
        if (!own || !latest || !target?.category) return [];
        const scores = own.flatMap(({ score }) =>
          score === null ? [] : [Number(score)],
        );
        const average =
          scores.length > 0
            ? scores.reduce((sum, score) => sum + score, 0) / scores.length
            : null;
        const photoKey = own.find((row) => row.imageKey)?.imageKey;
        return [
          {
            id: target.code,
            internalId: id,
            fitId: target.code,
            ...targetText(target, target.category.profile),
            date: latest.date,
            entityRef: target.code,
            entityKind: "product",
            entityName: target.name,
            placeName: latest.placeName,
            photoUrl:
              covers.get(id) ?? (photoKey ? getR2PublicUrl(photoKey) : null),
            setType: null,
            seedRating: average,
            seedTheta: seedThetaFromRating(average ?? undefined),
            alpha: PRODUCT_PRIOR_ALPHA,
          },
        ];
      })
      .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  /**
   * The one rank a side's experiences are recorded under now, while the voter
   * still has any of them. A corrected experience keeps its say after removal,
   * so a vote cast across experiences that were since split between Products
   * stays in history and counts nowhere.
   */
  const side = (
    memberId: LedgerPartyId,
    ids: readonly ProductExperienceId[] | null,
  ): ProductId | null => {
    const judged = (ids ?? []).flatMap(
      (id) => byVoterExperience.get(`${memberId}:${id}`) ?? [],
    );
    if (!judged.some((row) => row.live)) return null;
    const [target, ...others] = new Set(
      judged
        .filter((row) => row.live || row.moved)
        .map((row) => targetInScope(row.productId)?.id ?? null),
    );
    return others.length === 0 ? (target ?? null) : null;
  };
  return {
    targets,
    /** Where a vote counts now: null once either side is gone or both are one rank. */
    endpoints: (row: VoteRow) => {
      const aId = side(row.ledgerPartyId, row.experienceAIds);
      const bId = side(row.ledgerPartyId, row.experienceBIds);
      return aId && bId && aId !== bId ? { aId, bId } : null;
    },
    /** What a new vote on this Product's rank is based on. */
    ballot: (memberId: LedgerPartyId, productCode: string) => {
      const named = ranks.products.find((row) => row.code === productCode);
      const target = named && targetInScope(named.id);
      const own = target && tried.get(`${memberId}:${target.id}`);
      return own
        ? {
            productId: target.id,
            experienceIds: own.map((row) => row.experienceId),
          }
        : null;
    },
  };
}
export type ProductRatings = Awaited<ReturnType<typeof loadProductRatings>>;
