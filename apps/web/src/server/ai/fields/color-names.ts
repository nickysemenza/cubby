/**
 * Describing color names nobody has described yet, once each: the answer
 * becomes a Color entry, so the next product with that name only looks it up.
 */
import type { ActorContext } from "@cubby/schemas/context";
import { type ProductId, type VendorId } from "@cubby/schemas/identifiers";
import {
  measuredProductColorFamily,
  nearbyProductColors,
  productSwatchHex,
} from "@cubby/schemas/product-color";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  plainColorName,
  unknownColorNames,
  wholeNameFamily,
  colorRowsFor,
  type ColorBook,
} from "~/domains/color/server/policy/resolve-color";
import {
  copiedColorName,
  isColorCode,
  statesColorInName,
} from "~/domains/color/server/policy/title-color";
import {
  colorWasRemoved,
  loadColorBook,
  writeColor,
  type ColorValues,
} from "~/domains/color/server/repo/color";
import { productColorColumns } from "~/domains/color/server/repo/color-inputs";
import { fillTitleColor } from "~/domains/color/server/repo/product-color-write";
import {
  loadGarmentPhotoEvidence,
  measureGarmentSwatch,
} from "~/domains/product/server/repo/garment-photo-evidence";
import { assignmentsInForceByRecord } from "~/server/ai/fields/repo/field-decisions";
import {
  modelAskSpecFor,
  structuredModelInput,
} from "~/server/ai/model-ask-spec";
import { retainModelMedia } from "~/server/ai/model-media";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import {
  COLOR_NAME_FEATURE,
  TITLE_COLOR_FEATURE,
} from "~/server/ai/policy/features";
import type {
  ColorNameMeaning,
  TitleColor,
} from "~/server/ai/policy/prompts/product-color";
import {
  answerInputHashOf,
  buildAnswerEnvelope,
} from "~/server/ai/repo/model-answer";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";
import { categorySummarySql } from "~/server/db/computed/product-category-sql";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { product, vendor } from "~/server/db/schema";
import type { ColorRow } from "~/server/db/tables/color";
import { canonicalJson } from "~/server/lib/canonical-json";

/** The external seam: two questions, each answered once per distinct text. */
export interface ColorPorts {
  meaning(
    db: Database,
    question: { brand: string | null; name: string },
    actor: ActorContext,
  ): Promise<ColorNameMeaning>;
  titleColor(
    db: Database,
    question: { brand: string | null; category: string | null; name: string },
    actor: ActorContext,
  ): Promise<TitleColor & { answerHash: string }>;
}

const askOptions = (db: Database, actor: ActorContext, operation: string) => ({
  db,
  operation,
  ...aiCallOwner(actor),
  // Nobody waits on background work, so it never spends beyond the plan.
  ...(actor.channel === "system" && { funding: "included" as const }),
});

export const colorPorts: ColorPorts = {
  meaning: (db, { brand, name }, actor) =>
    runStructuredFeature(
      COLOR_NAME_FEATURE,
      COLOR_NAME_FEATURE.request(brand, name),
      askOptions(db, actor, "colorName"),
    ),
  titleColor: async (db, { brand, category, name }, actor) => {
    const request = TITLE_COLOR_FEATURE.request(brand, category, name);
    return {
      ...(await runStructuredFeature(
        TITLE_COLOR_FEATURE,
        request,
        askOptions(db, actor, "titleColor"),
      )),
      answerHash: await answerInputHashOf(
        buildAnswerEnvelope(
          modelAskSpecFor(TITLE_COLOR_FEATURE),
          await retainModelMedia(
            structuredModelInput(TITLE_COLOR_FEATURE, request),
          ),
        ),
      ),
    };
  },
};

export interface ColorProduct {
  id: ProductId;
  shortcode: string;
  name: string;
  brandId: VendorId | null;
  brand: string | null;
  color: string | null;
  colorFamily: string | null;
  secondaryColorFamily: string | null;
  colorSwatchHex: string | null;
  category: string | null;
  /** It is the kind of product whose name may state its color. */
  statesColor: boolean;
  /** Its color is blank, and nobody said it has none. */
  colorOpen: boolean;
}

export async function loadColorProducts(
  db: Database,
  ids: readonly ProductId[],
): Promise<ColorProduct[]> {
  if (!ids.length) return [];
  const [rows, held] = await Promise.all([
    repositoryQueries(db)
      .select({
        id: product.id,
        shortcode: product.shortcode,
        name: product.name,
        ...productColorColumns,
        brandId: vendor.id,
        brand: vendor.name,
        category: categorySummarySql(sql`${product.categoryId}`),
      })
      .from(product)
      .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
      .where(and(inArray(product.id, [...ids]), notDeleted(product))),
    assignmentsInForceByRecord(db, "product", ids, ["color"]),
  ]);
  return rows.map(({ category, ...row }) => ({
    ...row,
    category: category?.name ?? null,
    statesColor: statesColorInName(category),
    colorOpen: !row.color?.trim() && !held.has(row.id),
  }));
}

/** A new entry for one name: the shared word, or one brand's own color. */
export interface ColorPlan {
  brandId: VendorId | null;
  values: ColorValues;
}

/**
 * A common word is shared, with a typical shade. A made-up name belongs to its
 * brand and gets no shade, since nobody has seen it.
 */
export function planFromMeaning(
  brandId: VendorId | null,
  name: string,
  { family, common, hex }: ColorNameMeaning,
): ColorPlan | null {
  if (!family) return null;
  const typical = common ? productSwatchHex.safeParse(hex).data : undefined;
  const measured = typical && measuredProductColorFamily(typical);
  const plausible =
    !measured ||
    measured === family ||
    nearbyProductColors(family).includes(measured);
  return {
    brandId: common ? null : brandId,
    values: {
      name,
      family,
      hex: typical && plausible ? typical.toUpperCase() : null,
      source: "ai",
    },
  };
}

export interface LearnOptions {
  actor: ActorContext;
  ports?: ColorPorts;
  /** Bring back a name somebody deleted; only when a person asks. */
  recreate?: boolean;
}

/** The color a product's name states. A stock code there states none. */
async function readTitleColor(
  db: Database,
  book: ColorBook,
  item: ColorProduct,
  { actor, ports = colorPorts }: LearnOptions,
): Promise<{ color: string; answerHash: string } | null> {
  if (!item.statesColor) return null;
  const { color, answerHash } = await ports.titleColor(db, item, actor);
  const copied = copiedColorName(item.name, color);
  return copied &&
    (!isColorCode(copied) || wholeNameFamily(book, item.brandId, copied))
    ? { color: copied, answerHash }
    : null;
}

/** The color to fill in from a product's name, when it is still blank. */
export const askTitleColor = async (
  db: Database,
  book: ColorBook,
  item: ColorProduct,
  options: LearnOptions,
) => (item.colorOpen ? readTitleColor(db, book, item, options) : null);

/**
 * A code says nothing, so its family is never guessed: only a color the
 * product's own name states beside it counts. A code means one brand's color.
 */
async function planCode(
  db: Database,
  book: ColorBook,
  item: ColorProduct,
  code: string,
  options: LearnOptions,
): Promise<ColorPlan | null> {
  // Beside another color, nothing says which part the name describes.
  if (!item.brandId || plainColorName(item.color ?? "") !== code) return null;
  const stated = await readTitleColor(db, book, item, options);
  if (!stated) return null;
  const { actor, ports = colorPorts } = options;
  const family =
    wholeNameFamily(book, item.brandId, stated.color) ??
    (await ports.meaning(db, { brand: item.brand, name: stated.color }, actor))
      .family;
  return (
    family && {
      brandId: item.brandId,
      values: { name: code, family, hex: null, source: "ai" },
    }
  );
}

/** What each unknown name in a color text would become. Writes nothing. */
export async function planColors(
  db: Database,
  book: ColorBook,
  item: ColorProduct,
  options: LearnOptions,
): Promise<ColorPlan[]> {
  const { actor, ports = colorPorts, recreate } = options;
  const plans: ColorPlan[] = [];
  for (const name of unknownColorNames(book, item)) {
    if (!recreate && (await colorWasRemoved(db, item.brandId, name))) continue;
    const plan = isColorCode(name)
      ? await planCode(db, book, item, name, options)
      : planFromMeaning(
          item.brandId,
          name,
          await ports.meaning(db, { brand: item.brand, name }, actor),
        );
    if (plan) plans.push(plan);
  }
  return plans;
}

/** Create a planned entry; one that exists by now is left as it is. */
export async function createColor(
  db: Database,
  { brandId, values }: ColorPlan,
  actor: ActorContext,
) {
  const saved = await writeColor(
    db,
    { brandId, name: values.name },
    (existing) => (existing ? null : values),
    actor,
  );
  if (!saved) throw new Error("A new color was neither found nor created.");
  return saved;
}

/** Background first sight for one product: its title's color, then its names. */
export async function learnProductColor(
  db: Database,
  id: ProductId,
  options: LearnOptions,
): Promise<void> {
  const [item] = await loadColorProducts(db, [id]);
  if (!item) return;
  const book = await loadColorBook(db);
  const titled = await askTitleColor(db, book, item, options);
  if (titled) {
    const filled = await fillTitleColor(
      db,
      id,
      { name: item.name, ...titled },
      options.actor,
    );
    if (!filled) return;
    item.color = titled.color;
  }
  if (!item.color?.trim()) return;
  for (const plan of await planColors(db, book, item, options))
    await createColor(db, plan, options.actor);
}

/** Light and metal make these unreadable from a photo. */
const UNMEASURABLE = new Set(["White", "Cream", "Gray", "Black", "Silver"]);

/** A photo improves on a guess and nothing else. */
const takesPhotoShade = (row: Pick<ColorRow, "source"> | undefined) =>
  !row || row.source === "ai";

/**
 * Give a brand's color the shade its product's photos agree on. The photos
 * must show the family the name already says; they never choose it.
 */
export async function savePhotoShade(
  db: Database,
  id: ProductId,
  actor: ActorContext,
): Promise<boolean> {
  const [item] = await loadColorProducts(db, [id]);
  const name = item?.color?.trim();
  if (!item?.brandId || !name) return false;
  const { brandId } = item;
  const book = await loadColorBook(db);
  const family = wholeNameFamily(book, brandId, name);
  const own = colorRowsFor(book, brandId, name).find(
    (row) => row.brandId === brandId,
  );
  if (!family || UNMEASURABLE.has(family) || !takesPhotoShade(own))
    return false;

  const [row] = await repositoryQueries(db)
    .select()
    .from(product)
    .where(eq(product.id, id));
  const photos = await loadGarmentPhotoEvidence(db, id);
  const shade = await measureGarmentSwatch(family, { ...row }, photos);
  if (!shade) return false;
  const target = own?.name ?? (plainColorName(name) || name);
  return withTransactionDatabase(db, async (tx) => {
    const [[still], current] = await Promise.all([
      loadColorProducts(tx, [id]),
      loadGarmentPhotoEvidence(tx, id, true),
    ]);
    if (
      still?.brandId !== brandId ||
      still.color !== item.color ||
      canonicalJson(current) !== canonicalJson(photos)
    )
      return false;
    const saved = await writeColor(
      tx,
      { brandId, name: target },
      (existing) =>
        takesPhotoShade(existing ?? undefined) &&
        (existing?.family ?? family) === family
          ? {
              name: existing?.name ?? target,
              family,
              hex: shade.toUpperCase(),
              source: "photo",
            }
          : null,
      actor,
    );
    return saved?.written ?? false;
  });
}
