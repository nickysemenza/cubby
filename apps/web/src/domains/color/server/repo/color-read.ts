import type {
  ColorProductsOut,
  ColorTreeOut,
  ProductColorOut,
  SetProductColorInput,
} from "@cubby/schemas/color";
import type { ActorContext } from "@cubby/schemas/context";
import { entityRefKey } from "@cubby/schemas/entity";
import {
  parseShortcodeFor,
  type ProductId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  preferredImageUrl,
  type ImageUrlSummary,
} from "@cubby/schemas/image-summary";
import {
  productColorFamily,
  standardProductSwatch,
  type ProductColorFamily,
} from "@cubby/schemas/product-color";
import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import { isEqual, uniqBy } from "es-toolkit";

import {
  colorNameKey,
  colorRowsFor,
  plainColorName,
  resolveNamedColor,
  resolveProductColor,
  type ColorBook,
} from "~/domains/color/server/policy/resolve-color";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { productListFactsOrLiveSql } from "~/domains/product/server/repo/list-facts";
import { loadTableColorText } from "~/domains/product/server/repo/table-color-text";
import { appendDecisions } from "~/server/ai/fields/repo/append-decisions";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import { productAcquisitionDateFilterSql } from "~/server/db/computed/expense-aggregate-sql";
import type { Database } from "~/server/db/database";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { product, vendor } from "~/server/db/schema";
import type { ColorRow } from "~/server/db/tables/color";
import {
  resolvePublicEntityDisplayCovers,
  resolvePublicEntityDisplayImages,
} from "~/server/entity-kernel/repo/entity-display-image";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { loadColorBook, toColorRecord } from "./color";
import { hasOwnColor, loadNoColor, productColorColumns } from "./color-inputs";

const SAMPLE_PRODUCTS = 6;
const PRODUCT_PAGE = 50;

const familyShades = () =>
  productColorFamily.options.map((family) => ({
    family,
    hex: standardProductSwatch(family),
  }));

type Brand = { id: VendorId; shortcode: string; name: string };

/** The brand's own entry when it has one, else its shared word. */
const colorRowOf = (
  book: ColorBook<ColorRow>,
  brandId: VendorId | null,
  name: string,
) => colorRowsFor(book, brandId, name)[0];

/**
 * Two texts are one color of a brand when they reach the same entry, or would
 * once somebody describes it: "Matte Fog", "Fog Lid" and "Fog" are one color.
 */
function sharedNameKey(
  book: ColorBook<ColorRow>,
  brandId: VendorId | null,
  name: string,
): string {
  const row = colorRowOf(book, brandId, name);
  return (
    row?.nameKey ?? (colorNameKey(plainColorName(name)) || colorNameKey(name))
  );
}

async function loadBrands(db: Database): Promise<Map<VendorId, Brand>> {
  const rows = await repositoryQueries(db)
    .select({ id: vendor.id, shortcode: vendor.shortcode, name: vendor.name })
    .from(vendor)
    .where(notDeleted(vendor));
  return new Map(rows.map((row) => [row.id, row]));
}

const pillBrand = (
  brand: Brand,
  images: ReadonlyMap<string, ImageUrlSummary>,
) => ({
  id: parseShortcodeFor("vendor", brand.shortcode),
  name: brand.name,
  displayImage: images.get(entityRefKey("vendor", brand.shortcode)) ?? null,
});

const brandImages = (db: Database, brands: readonly Brand[]) =>
  resolvePublicEntityDisplayImages(
    db,
    brands.map(({ shortcode }) => ({
      entityKind: "vendor" as const,
      entityId: parseShortcodeFor("vendor", shortcode),
    })),
  );

interface TreeGroup {
  key: string;
  brand: Brand | null;
  row: ColorRow | undefined;
  name: string;
  products: TreeProduct[];
}
type TreeProduct = Awaited<ReturnType<typeof loadTreeProducts>>[number];

/** Every live product that states a color, or whose table shows one. */
async function loadTreeProducts(
  db: Database,
  book: ColorBook<ColorRow>,
  tableColors: ReadonlyMap<ProductId, string>,
) {
  const tableIds = [...tableColors.keys()];
  const rows = await repositoryQueries(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      ...productColorColumns,
      hasPhoto: sql<boolean>`EXISTS (
        SELECT 1 FROM "EntityAttachment" attachment
        WHERE attachment."entityId" = ${product.id}
          AND attachment."entityKind" = ${"product"} AND ${notDeleted("attachment")})`,
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        or(
          sql`btrim(${product.color}) <> ''`,
          sql`${product.colorFamily} IS NOT NULL`,
          sql`${product.colorSwatchHex} IS NOT NULL`,
          ...(tableIds.length
            ? [sql`${product.id} = ANY(${uuidArrayParam(tableIds)})`]
            : []),
        ),
      ),
    )
    .orderBy(product.name, product.id);
  const withColor = rows.map((row) => ({
    ...row,
    color: row.color?.trim() || tableColors.get(row.id) || null,
  }));
  const noColor = await loadNoColor(
    db,
    withColor.flatMap((row) => (row.color && !row.colorFamily ? [row.id] : [])),
  );
  return withColor.map((row) => {
    const held = noColor.get(row.id);
    return {
      ...row,
      own: hasOwnColor(row),
      suppressed: Boolean(
        held?.noColor && !row.colorFamily && !row.colorSwatchHex,
      ),
      fact: resolveProductColor(book, { ...row, ...held }),
    };
  });
}

/**
 * Whether this name is a color of the brand's own. "Black" from a brand that
 * never described its black is everybody's black; a name nobody can place
 * stays with the brand that made it up.
 */
function brandsOwnColor(
  book: ColorBook<ColorRow>,
  brandId: VendorId,
  color: string,
): boolean {
  const mine = resolveNamedColor(book, { brandId, color });
  return (
    mine.families.length === 0 ||
    colorRowOf(book, brandId, color)?.brandId === brandId ||
    !isEqual(mine, resolveNamedColor(book, { brandId: null, color }))
  );
}

/**
 * One group per brand's own color and one per name brands share, plus entries
 * nothing uses.
 */
function treeGroups(
  book: ColorBook<ColorRow>,
  products: readonly TreeProduct[],
  brands: ReadonlyMap<VendorId, Brand>,
): TreeGroup[] {
  const groups = new Map<string, TreeGroup>();
  const groupKey = (brand: Brand | null, nameKey: string) =>
    `${brand?.shortcode ?? ""}:${nameKey}`;
  for (const row of book.rows) {
    const brand = row.brandId ? brands.get(row.brandId) : undefined;
    if (!brand) continue;
    const key = groupKey(brand, row.nameKey);
    groups.set(key, { key, brand, row, name: row.name, products: [] });
  }
  for (const item of products) {
    if (item.suppressed) continue;
    const name = item.color?.trim();
    if (!name || !colorNameKey(name)) continue;
    const maker = item.brandId ? brands.get(item.brandId) : undefined;
    const brand = maker && brandsOwnColor(book, maker.id, name) ? maker : null;
    const brandId = brand?.id ?? null;
    const key = groupKey(brand, sharedNameKey(book, brandId, name));
    const group = groups.get(key);
    if (group) {
      group.products.push(item);
      continue;
    }
    const row = colorRowOf(book, brandId, name);
    groups.set(key, {
      key,
      brand,
      row: row?.brandId === brandId ? row : undefined,
      name: row?.brandId === brandId ? row.name : name,
      products: [item],
    });
  }
  return [...groups.values()];
}

async function loadTree(db: Database) {
  const [book, brands, tableColors] = await Promise.all([
    loadColorBook(db),
    loadBrands(db),
    loadTableColorText(db),
  ]);
  const products = await loadTreeProducts(db, book, tableColors);
  return { book, products, groups: treeGroups(book, products, brands) };
}

/** The products a color of the tree counts, by the tree's own grouping. */
export async function readColorProducts(
  db: Database,
  { key, cursor }: { key: string; cursor?: string },
): Promise<ColorProductsOut> {
  const { groups } = await loadTree(db);
  const ids = groups
    .find((group) => group.key === key)
    ?.products.map(({ id }) => id);
  if (!ids?.length) return { products: [], totalCount: 0, nextCursor: null };
  const offset = Number(cursor ?? 0);
  const purchasedOn = sql<string | null>`(${productListFactsOrLiveSql(
    sql`"Product"."id"`,
    sql`prs."latestPurchaseDate"::date`,
    productAcquisitionDateFilterSql(product.id),
  )})::date::text`;
  const rows = await repositoryQueries(db)
    .select({ shortcode: product.shortcode, name: product.name, purchasedOn })
    .from(product)
    .where(sql`${product.id} = ANY(${uuidArrayParam(ids)})`)
    .orderBy(
      sql`${purchasedOn} DESC NULLS LAST`,
      asc(product.name),
      asc(product.id),
    )
    .limit(PRODUCT_PAGE)
    .offset(offset);
  const end = offset + rows.length;
  return {
    products: rows.map((row) => ({
      id: parseShortcodeFor("product", row.shortcode),
      name: row.name,
      purchasedOn: row.purchasedOn,
    })),
    totalCount: ids.length,
    nextCursor: rows.length > 0 && end < ids.length ? String(end) : null,
  };
}

export async function readColorTree(
  db: Database,
  { family }: { family?: ProductColorFamily },
): Promise<ColorTreeOut> {
  const { book, products, groups } = await loadTree(db);
  const colors = groups
    .map((group) => {
      const brandId = group.brand?.id ?? null;
      const shade = {
        name: group.name,
        ...resolveNamedColor(book, { brandId, color: group.name }),
      };
      const word = colorRowsFor(book, null, group.name)[0];
      return {
        ...group,
        shade,
        // A brand may use a shared word for another family; then it hangs from
        // its own family instead.
        word: word && word.family === shade.families[0] ? word : undefined,
        samples: [...group.products]
          .sort((a, b) => Number(b.hasPhoto) - Number(a.hasPhoto))
          .slice(0, SAMPLE_PRODUCTS),
      };
    })
    .filter(({ shade }) => !family || shade.families.includes(family))
    .sort(
      (a, b) =>
        b.products.length - a.products.length || a.key.localeCompare(b.key),
    );

  const [images, covers] = await Promise.all([
    brandImages(
      db,
      uniqBy(
        colors.flatMap(({ brand }) => brand ?? []),
        ({ id }) => id,
      ),
    ),
    resolvePublicEntityDisplayCovers(
      db,
      colors.flatMap(({ samples }) =>
        samples.map(({ shortcode }) => ({
          entityKind: "product" as const,
          entityId: parseShortcodeFor("product", shortcode),
        })),
      ),
    ),
  ]);
  const usedWords = new Set(colors.flatMap(({ word }) => word?.id ?? []));
  return {
    families: familyShades().map((shade) => ({
      ...shade,
      count: products.filter(({ fact }) => fact.families.includes(shade.family))
        .length,
    })),
    words: book.rows
      .filter((row) => usedWords.has(row.id))
      .map((row) => ({
        ...toColorRecord(row, null),
        shade: {
          name: row.name,
          ...resolveNamedColor(book, { brandId: null, color: row.name }),
        },
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    colors: colors.map(
      ({ key, brand, row, name, word, shade, products: all, samples }) => ({
        record: row ? toColorRecord(row, row.brandId ? brand : null) : null,
        key,
        name,
        brand: brand && pillBrand(brand, images),
        wordId: word?.shortcode ?? null,
        shade,
        productCount: all.length,
        ownCount: all.filter(({ own }) => own).length,
        products: samples.map((item) => {
          const id = parseShortcodeFor("product", item.shortcode);
          const cover = covers.get(entityRefKey("product", id));
          return {
            id,
            name: item.name,
            photoUrl:
              cover && cover.sourceClass !== "brand-mark"
                ? preferredImageUrl(cover)
                : null,
            own: item.own,
            color: item.fact,
          };
        }),
      }),
    ),
  };
}

/** Live products of this brand (or of none) that use this color name. */
async function countSharing(
  db: Database,
  book: ColorBook<ColorRow>,
  brandId: VendorId | null,
  name: string,
): Promise<number> {
  const tableColors = await loadTableColorText(db, { brandId });
  const tableIds = [...tableColors.keys()];
  const rows = await repositoryQueries(db)
    .select({
      id: product.id,
      color: product.color,
      colorFamily: product.colorFamily,
      colorSwatchHex: product.colorSwatchHex,
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        brandId ? eq(product.brandId, brandId) : isNull(product.brandId),
        or(
          sql`btrim(${product.color}) <> ''`,
          ...(tableIds.length
            ? [sql`${product.id} = ANY(${uuidArrayParam(tableIds)})`]
            : []),
        ),
      ),
    );
  const target = sharedNameKey(book, brandId, name);
  const matching = rows.filter((row) => {
    const text = row.color?.trim() || tableColors.get(row.id);
    return Boolean(text && sharedNameKey(book, brandId, text) === target);
  });
  const checkNoColor = matching.flatMap((row) =>
    !row.colorFamily && !row.colorSwatchHex ? [row.id] : [],
  );
  const noColor = checkNoColor.length
    ? await loadNoColor(db, checkNoColor)
    : new Map();
  return matching.filter(
    (row) =>
      row.colorFamily !== null ||
      row.colorSwatchHex !== null ||
      !noColor.get(row.id)?.noColor,
  ).length;
}

export async function readProductColor(
  db: Database,
  input: { productId: string },
): Promise<ProductColorOut> {
  const id = await resolveOrThrow(db, "product", input.productId);
  const [book, [row], noColor] = await Promise.all([
    loadColorBook(db),
    repositoryQueries(db)
      .select({
        ...productColorColumns,
        brand: {
          id: vendor.id,
          shortcode: vendor.shortcode,
          name: vendor.name,
        },
      })
      .from(product)
      .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
      .where(eq(product.id, id)),
    loadNoColor(db, [id]),
  ]);
  if (!row) throw new Error("A resolved product has no row.");
  const { brand } = row;
  const name = row.color?.trim();
  const held = noColor.get(id);
  const record = name ? colorRowOf(book, row.brandId, name) : undefined;
  const [images, productCount] = await Promise.all([
    brandImages(db, brand ? [brand] : []),
    name ? countSharing(db, book, row.brandId, name) : 1,
  ]);
  return {
    productId: parseShortcodeFor("product", input.productId),
    brand: brand && pillBrand(brand, images),
    color: resolveProductColor(book, { ...row, ...held }),
    unset: [
      ...(held?.noColor && !row.colorFamily ? (["colorFamily"] as const) : []),
      ...(held?.noSecondColor && !row.secondaryColorFamily
        ? (["secondaryColorFamily"] as const)
        : []),
    ],
    own: hasOwnColor(row)
      ? {
          family: productColorFamily.safeParse(row.colorFamily).data ?? null,
          secondaryFamily:
            productColorFamily.safeParse(row.secondaryColorFamily).data ?? null,
          hex: row.colorSwatchHex,
        }
      : null,
    record: record
      ? toColorRecord(record, record.brandId ? brand : null)
      : null,
    productCount,
    families: familyShades(),
  };
}

const OWN_COLOR_FIELDS = [
  "colorFamily",
  "secondaryColorFamily",
  "colorSwatchHex",
] as const;

/**
 * Give one product its own shade through the ordinary product update, which
 * audits it and holds it against Cubby's own fills. Null clears it and lets go
 * of the hold, so the brand's color applies again, except for a family in
 * `unset`: that one goes back to being held empty.
 */
export async function setProductColor(
  db: Database,
  { productId, own, unset = [] }: SetProductColorInput,
  actor: ActorContext,
): Promise<ProductColorOut> {
  const id: ProductId = await resolveOrThrow(db, "product", productId);
  await withTransactionDatabase(db, async (tx) => {
    const values = {
      colorFamily: own?.family ?? null,
      secondaryColorFamily:
        own && own.secondaryFamily !== own.family ? own.secondaryFamily : null,
      colorSwatchHex: own?.hex?.toUpperCase() ?? null,
    };
    await updateProduct(tx, id, values, actor, async (_tx, row) => row);
    // The update records its own `none` for each cleared family; the later
    // release is the one in force.
    const decided = own ? (["colorSwatchHex"] as const) : OWN_COLOR_FIELDS;
    await appendDecisions(
      tx,
      actor,
      decided.map((field) => ({
        channel: "assignment",
        kind: own
          ? values[field]
            ? "set"
            : "none"
          : unset.some((family) => family === field)
            ? "none"
            : "release",
        subject: recordScopeKey("product", id),
        field,
        value: values[field],
      })),
    );
  });
  return readProductColor(db, { productId });
}
