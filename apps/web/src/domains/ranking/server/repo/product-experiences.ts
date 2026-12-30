import type { ActorContext } from "@cubby/schemas/context";
import { productCreateInput } from "@cubby/schemas/entity-contracts/product";
import {
  type LedgerPartyId,
  type ProductExperienceId,
  type ProductId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  DEFAULT_PRODUCT_RATING_PROFILE,
  PRODUCT_RATING_PROFILES,
  productRatingProfileKeys,
} from "@cubby/schemas/product-rating-profiles";
import type {
  ExperienceParticipantInput,
  ProductExperienceOut,
  RankingExperienceChangeOut,
  RankingExperiencesInput,
  RankingExperiencesOut,
  RankingLogExperienceInput,
  RankingMoveExperiencesInput,
  RankingScopesInput,
  RankingScopesOut,
  RankingUpdateExperienceInput,
  RatedProductOut,
  RatedProductTarget,
} from "@cubby/schemas/ranking";
import { and, asc, count, eq, inArray, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  createProductRecord,
  updateProduct,
} from "~/domains/product/server/repo/crud";
import { getProductCoverImageUrlsByProductIds } from "~/domains/product/server/repo/list-scaffold";
import { matchProductFacts } from "~/domains/ranking/lib/product-rank";
import {
  knownProductBrand,
  parseBrandClaim,
  resolveProductBrandName,
} from "~/domains/vendor/server/repo/product-brand";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  image,
  ledgerParty,
  place,
  product,
  productExperience,
  productExperienceParticipant,
} from "~/server/db/schema";
import { constraintViolation, createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { type RankingActor, resolveRankingMember } from "./comparisons";
import {
  loadProductRanks,
  loadRatingCategories,
  newestExperienceOrder,
  type ProductRanks,
  ratingCategory,
  type RatedProductRow,
} from "./product-ratings";

type Db = Database | DrizzleTransaction;

const experienceId = (id: string) => id as ProductExperienceId;

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Every ranking members have, or the one a named category belongs to. */
export async function productRatingScopes(
  db: Db,
  input: RankingScopesInput,
): Promise<RankingScopesOut> {
  const [ranks, counts] = await Promise.all([
    loadProductRanks(db),
    repositoryQueries(db)
      .select({ productId: productExperience.productId, total: count() })
      .from(productExperience)
      .where(notDeleted(productExperience))
      .groupBy(productExperience.productId),
  ]);
  const totals = new Map<string, number>();
  for (const { productId, total } of counts) {
    const scopeId = ranks.productById.get(productId)?.category?.scopeId;
    if (scopeId) totals.set(scopeId, (totals.get(scopeId) ?? 0) + total);
  }
  const requested =
    input.categoryId &&
    (await ratingCategory(db, ranks.categories, input.categoryId));
  const owners = ranks.categories.filter(
    (row) =>
      row.id === row.scopeId &&
      (requested
        ? row.id === requested.scopeId
        : row.profileKey !== null || totals.has(row.id)),
  );
  const categoryOut = (row: (typeof owners)[number]) => ({
    categoryId: row.code,
    name: row.name,
    emoji: row.emoji,
  });
  return {
    scopes: owners.map((owner) => {
      const assignable = ranks.categories.filter(
        (row) => row.scopeId === owner.id && !row.groupOnly,
      );
      const preferred =
        assignable.find((row) => row.id === (requested || owner).id) ??
        assignable.find((row) => row.id === owner.id) ??
        (assignable.length === 1 ? assignable[0] : undefined);
      return {
        ...categoryOut(owner),
        assignableCategories: assignable.map(categoryOut),
        defaultCategoryId: preferred?.code ?? null,
        profileKey: owner.profileKey,
        profile: owner.profile,
        experienceCount: totals.get(owner.id) ?? 0,
      };
    }),
    profiles: productRatingProfileKeys.map((key) => ({
      key,
      profile: PRODUCT_RATING_PROFILES[key],
    })),
    defaultProfile: DEFAULT_PRODUCT_RATING_PROFILE,
  };
}

const ratedProductsOut = async (
  db: Db,
  rows: readonly RatedProductRow[],
): Promise<Map<ProductId, RatedProductOut>> => {
  const covers = await getProductCoverImageUrlsByProductIds(
    db,
    rows.map((row) => row.id),
  );
  return new Map(
    rows.map((row) => [
      row.id,
      {
        id: row.code,
        name: row.name,
        brand: row.brand,
        size: row.size,
        categoryId: row.category?.code ?? null,
        attributes: row.attributes,
        photoUrl: covers.get(row.id) ?? null,
      },
    ]),
  );
};

async function readExperiences(
  db: Db,
  ranks: ProductRanks,
  where: SQL | undefined,
  page?: { limit: number; offset: number },
): Promise<ProductExperienceOut[]> {
  const previous = alias(product, "previous");
  const query = repositoryQueries(db)
    .select({
      id: productExperience.id,
      date: productExperience.date,
      productId: productExperience.productId,
      placeCode: place.shortcode,
      placeName: place.name,
      imageCode: image.shortcode,
      imageKey: image.key,
      previousId: previous.id,
      previousCode: previous.shortcode,
      previousName: previous.name,
    })
    .from(productExperience)
    .leftJoin(
      place,
      and(eq(place.id, productExperience.placeId), notDeleted(place)),
    )
    .leftJoin(image, eq(image.id, productExperience.imageId))
    .leftJoin(
      previous,
      and(
        eq(previous.id, productExperience.previousProductId),
        notDeleted(previous),
      ),
    )
    .where(where)
    .orderBy(...newestExperienceOrder);
  const rows = await (page
    ? query.limit(page.limit).offset(page.offset)
    : query);
  if (rows.length === 0) return [];
  const [participants, products] = await Promise.all([
    repositoryQueries(db)
      .select({
        experienceId: productExperienceParticipant.experienceId,
        code: ledgerParty.shortcode,
        name: ledgerParty.name,
        score: productExperienceParticipant.score,
        note: productExperienceParticipant.note,
      })
      .from(productExperienceParticipant)
      .innerJoin(
        ledgerParty,
        eq(ledgerParty.id, productExperienceParticipant.ledgerPartyId),
      )
      .where(
        and(
          inArray(
            productExperienceParticipant.experienceId,
            rows.map((row) => row.id),
          ),
          notDeleted(productExperienceParticipant),
        ),
      )
      .orderBy(asc(ledgerParty.name), asc(ledgerParty.id)),
    ratedProductsOut(
      db,
      [...new Set(rows.map((row) => row.productId))].flatMap((id) => {
        const found = ranks.productById.get(id);
        return found ? [found] : [];
      }),
    ),
  ]);
  const participantsByExperience = new Map<
    ProductExperienceId,
    ProductExperienceOut["participants"]
  >();
  for (const entry of participants) {
    const bucket = participantsByExperience.get(entry.experienceId);
    const formatted = {
      ledgerPartyId: parseShortcodeFor("ledgerParty", entry.code),
      name: entry.name,
      score: entry.score === null ? null : Number(entry.score),
      note: entry.note,
    };
    if (bucket) bucket.push(formatted);
    else participantsByExperience.set(entry.experienceId, [formatted]);
  }
  return rows.flatMap((row) => {
    const rated = products.get(row.productId);
    const target = ranks.targetOf(row.productId);
    // Only a removed experience can outlive its Product.
    if (!rated || !target) return [];
    return [
      {
        id: row.id,
        date: row.date,
        targetId: target.code,
        product: rated,
        place:
          row.placeCode && row.placeName
            ? {
                id: parseShortcodeFor("place", row.placeCode),
                name: row.placeName,
              }
            : null,
        photo:
          row.imageCode && row.imageKey
            ? {
                id: parseShortcodeFor("image", row.imageCode),
                url: getR2PublicUrl(row.imageKey),
              }
            : null,
        participants: participantsByExperience.get(row.id) ?? [],
        movedFrom:
          row.previousCode &&
          row.previousName &&
          row.previousId !== row.productId
            ? {
                id: parseShortcodeFor("product", row.previousCode),
                name: row.previousName,
              }
            : null,
      },
    ];
  });
}

export async function listProductExperiences(
  db: Db,
  input: RankingExperiencesInput,
  actor: RankingActor,
): Promise<RankingExperiencesOut> {
  const productId = input.productId
    ? await resolveOrThrow(db, "product", input.productId)
    : undefined;
  const ranks = await loadProductRanks(
    db,
    productId && eq(product.id, productId),
  );
  const scopeId =
    input.categoryId &&
    (await ratingCategory(db, ranks.categories, input.categoryId)).scopeId;
  const target = productId && ranks.targetOf(productId);
  const productIds = ranks.products.flatMap((row) =>
    (!scopeId || row.category?.scopeId === scopeId) &&
    (!productId || ranks.targetOf(row.id) === target)
      ? [row.id]
      : [],
  );
  const items = await readExperiences(
    db,
    ranks,
    and(
      notDeleted(productExperience),
      inArray(productExperience.productId, productIds),
      input.experienceId
        ? eq(productExperience.id, experienceId(input.experienceId))
        : undefined,
    ),
    { limit: input.limit + 1, offset: input.cursor },
  );
  return {
    ledgerPartyId: actor.actorLedgerPartyShortcode,
    items: items.slice(0, input.limit),
    nextCursor: items.length > input.limit ? input.cursor + input.limit : null,
  };
}

const readChanged = async (tx: DrizzleTransaction, ids: string[]) =>
  readExperiences(
    tx,
    await loadProductRanks(tx),
    inArray(productExperience.id, ids.map(experienceId)),
  );

const saved = async (
  tx: DrizzleTransaction,
  ids: string[],
): Promise<RankingExperienceChangeOut> => ({
  status: "saved",
  experiences: await readChanged(tx, ids),
  candidates: [],
});

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** One lock covers matching, creating and retrying, so two people logging one bottle get one Product. */
const inRatingWrite = <T>(
  db: Database,
  run: (tx: DrizzleTransaction) => Promise<T>,
): Promise<T> =>
  withTransaction(db, async (tx) => {
    await advisoryXactLock(tx, "product-rating", "experiences");
    return run(tx);
  });

/** Refuse a Product that would rank nowhere, or not with the category meant. */
async function assertRankable(
  tx: DrizzleTransaction,
  productId: ProductId,
  categoryCode: RatedProductTarget["categoryId"],
) {
  const [row] = await tx
    .select({ categoryId: product.categoryId, name: product.name })
    .from(product)
    .where(eq(product.id, productId));
  const categories = await loadRatingCategories(tx);
  const own = categories.find((category) => category.id === row?.categoryId);
  if (!own)
    constraintViolation(
      `${row?.name ?? "That Product"} has no category, so it can't be ranked. Give it one first.`,
    );
  if (!categoryCode) return;
  const wanted = await ratingCategory(tx, categories, categoryCode);
  if (own.scopeId !== wanted.scopeId)
    constraintViolation(
      `${row?.name} is in ${own.name}, which isn't ranked with ${wanted.name}.`,
    );
}

/** The named Product, the one its facts clearly match, a new one, or the choices. */
async function resolveTarget(
  tx: DrizzleTransaction,
  target: RatedProductTarget,
  imageId: RankingLogExperienceInput["imageId"],
  actor: ActorContext,
  move?: { from: ProductId; previous: ProductId | null },
): Promise<{ productId: ProductId } | RankingExperienceChangeOut> {
  const db = databaseForTransaction(tx);
  const photo = imageId ? { pendingImageIds: [imageId] } : {};
  const withCover = async (productId: ProductId) => {
    if (imageId) {
      const covers = await getProductCoverImageUrlsByProductIds(tx, [
        productId,
      ]);
      if (!covers.has(productId))
        await updateProduct(db, productId, photo, actor);
    }
    return { productId };
  };
  if (target.productId) {
    const productId = await resolveOrThrow(tx, "product", target.productId);
    // Undoing a correction bypasses category/rankability checks as long as the
    // prior Product is still live and resolvable.
    if (productId !== move?.previous)
      await assertRankable(tx, productId, target.categoryId);
    return withCover(productId);
  }
  const { facts } = target;
  if (!facts) constraintViolation("Pass either productId or facts.");

  const categoryId = await resolveOrThrow(
    tx,
    "productCategory",
    facts.categoryId,
  );
  if (!target.createNew) {
    const categories = await loadRatingCategories(tx);
    const { scopeId, profile } = await ratingCategory(
      tx,
      categories,
      facts.categoryId,
    );
    const inScope = categories.filter((row) => row.scopeId === scopeId);
    const ranks = await loadProductRanks(
      tx,
      inArray(
        product.categoryId,
        inScope.map((row) => row.id),
      ),
    );
    const brand = parseBrandClaim(facts.brand)?.name;
    const stated = {
      id: "facts",
      name: facts.name,
      brandId: brand
        ? ((await knownProductBrand(tx, brand)) ?? "unknown")
        : null,
      size: facts.size ?? null,
      attributes: facts.attributes,
    };
    const products = ranks.products.filter(
      (row) => row.category?.scopeId === scopeId,
    );
    const current = products.filter((row) => row.id === move?.from);
    if (matchProductFacts(current, stated, profile).kind === "one")
      constraintViolation("They are already on that Product.");
    // Where they are now is never the answer to where they belong instead.
    const match = matchProductFacts(
      products.filter((row) => row.id !== move?.from),
      stated,
      profile,
    );
    if (match.kind === "several") {
      const candidates = await ratedProductsOut(tx, match.products);
      return {
        status: "choose",
        experiences: [],
        candidates: [...candidates.values()],
      };
    }
    if (match.kind === "one") {
      const attributes = { ...facts.attributes, ...match.product.attributes };
      if (
        Object.keys(attributes).length >
        Object.keys(match.product.attributes).length
      )
        await updateProduct(db, match.product.id, { attributes }, actor);
      return withCover(match.product.id);
    }
  }
  const created = await createProductRecord(
    db,
    {
      ...productCreateInput.parse({ name: facts.name, ...photo }),
      brandId: await resolveProductBrandName(db, facts.brand),
      size: facts.size ?? null,
      attributes: facts.attributes,
      categoryId,
      ingredientId: null,
      growsPlantId: null,
    },
    actor,
  );
  return { productId: created.entityId };
}

async function saveParticipants(
  tx: DrizzleTransaction,
  id: ProductExperienceId,
  participants: readonly ExperienceParticipantInput[],
  actor: RankingActor,
) {
  for (const { ledgerPartyId, score, note } of participants) {
    const member = await resolveRankingMember(tx, ledgerPartyId, actor);
    // Drizzle leaves an undefined column alone, so an omitted value is kept.
    const values = {
      score: score?.toString() ?? (score === null ? null : undefined),
      note: note === undefined ? undefined : note || null,
      updatedAt: new Date(),
    };
    await tx
      .insert(productExperienceParticipant)
      .values({ experienceId: id, ledgerPartyId: member.id, ...values })
      .onConflictDoUpdate({
        target: [
          productExperienceParticipant.experienceId,
          productExperienceParticipant.ledgerPartyId,
        ],
        set: { ...values, deletedAt: null },
      });
  }
}

const experienceDetails = async (
  tx: DrizzleTransaction,
  input: Pick<RankingLogExperienceInput, "date" | "placeId" | "imageId">,
) => ({
  date: input.date,
  placeId: input.placeId && (await resolveOrThrow(tx, "place", input.placeId)),
  imageId: input.imageId && (await resolveOrThrow(tx, "image", input.imageId)),
});

/** Audited on the Product, whose page and rankings other members have open. */
async function recordExperienceChange(
  tx: DrizzleTransaction,
  actor: ActorContext,
  productId: ProductId,
  change: { from: unknown; to: unknown },
) {
  await logAuditEntry(tx, actor, {
    entityKind: "product",
    entityId: productId,
    action: "update",
    changes: { experience: change },
  });
  await recordChange(tx, { kind: "source", categories: ["product"] });
}

export const logProductExperience = (
  db: Database,
  input: RankingLogExperienceInput,
  member: RankingActor,
  actor: ActorContext,
): Promise<RankingExperienceChangeOut> =>
  inRatingWrite(db, async (tx) => {
    const [existing] = await tx
      .select({ id: productExperience.id })
      .from(productExperience)
      .where(eq(productExperience.idempotencyKey, input.idempotencyKey));
    if (existing) return saved(tx, [existing.id]);

    const target = await resolveTarget(tx, input.target, input.imageId, actor);
    if ("status" in target) return target;
    const [created] = await tx
      .insert(productExperience)
      .values({
        ...target,
        ...(await experienceDetails(tx, input)),
        idempotencyKey: input.idempotencyKey,
      })
      .returning({ id: productExperience.id });
    if (!created) throw new Error("experience insert returned no row");
    await saveParticipants(tx, created.id, input.participants, member);
    await recordExperienceChange(tx, actor, target.productId, {
      from: null,
      to: created.id,
    });
    return saved(tx, [created.id]);
  });

export const updateProductExperience = (
  db: Database,
  input: RankingUpdateExperienceInput,
  member: RankingActor,
  actor: ActorContext,
): Promise<ProductExperienceOut> =>
  inRatingWrite(db, async (tx) => {
    const id = experienceId(input.experienceId);
    const now = new Date();
    const [row] = await tx
      .update(productExperience)
      .set({
        ...(await experienceDetails(tx, input)),
        ...(input.removed === undefined
          ? {}
          : { deletedAt: input.removed ? now : null }),
        updatedAt: now,
      })
      .where(eq(productExperience.id, id))
      .returning({ productId: productExperience.productId });
    if (!row)
      throw createAppError("INVALID_INPUT", "No experience has that id.");
    await saveParticipants(tx, id, input.participants, member);
    if (input.removeParticipantIds.length > 0) {
      const partyIds: LedgerPartyId[] = [];
      for (const code of input.removeParticipantIds)
        partyIds.push(await resolveOrThrow(tx, "ledgerParty", code));
      await tx
        .update(productExperienceParticipant)
        .set({ deletedAt: now, updatedAt: now })
        .where(
          and(
            eq(productExperienceParticipant.experienceId, id),
            inArray(productExperienceParticipant.ledgerPartyId, partyIds),
            notDeleted(productExperienceParticipant),
          ),
        );
    }
    await recordExperienceChange(tx, actor, row.productId, {
      from: id,
      to: input,
    });
    const [output] = await readChanged(tx, [id]);
    if (!output)
      constraintViolation("Its Product was deleted, so it can't come back.");
    if (output.participants.length === 0)
      constraintViolation(
        "Someone must have tried it. Remove the whole experience instead.",
      );
    return output;
  });

export const moveProductExperiences = (
  db: Database,
  input: RankingMoveExperiencesInput,
  actor: ActorContext,
): Promise<RankingExperienceChangeOut> =>
  inRatingWrite(db, async (tx) => {
    const from = await resolveOrThrow(tx, "product", input.fromProductId);
    const rows = await tx
      .select({
        id: productExperience.id,
        previousProductId: productExperience.previousProductId,
      })
      .from(productExperience)
      .where(
        and(
          inArray(productExperience.id, input.experienceIds.map(experienceId)),
          eq(productExperience.productId, from),
          notDeleted(productExperience),
        ),
      );
    if (rows.length !== new Set(input.experienceIds).size)
      throw createAppError(
        "RECORD_WORK_STALE",
        "Some of these experiences are no longer on that Product. Refresh and try again.",
      );
    const [previous, ...others] = new Set(
      rows.map((row) => row.previousProductId),
    );
    const target = await resolveTarget(tx, input.target, null, actor, {
      from,
      previous: others.length === 0 ? (previous ?? null) : null,
    });
    if ("status" in target) return target;
    if (target.productId === from)
      constraintViolation("They are already on that Product.");
    for (const row of rows)
      await tx
        .update(productExperience)
        .set({
          ...target,
          // Moving back where it came from is the undo.
          previousProductId:
            row.previousProductId === target.productId ? null : from,
          updatedAt: new Date(),
        })
        .where(eq(productExperience.id, row.id));
    for (const productId of [from, target.productId])
      await recordExperienceChange(tx, actor, productId, {
        from: input.fromProductId,
        to: input.experienceIds,
      });
    return saved(
      tx,
      rows.map((row) => row.id),
    );
  });
