import { systemActor } from "@cubby/schemas/context";
import type { ActorContext } from "@cubby/schemas/context";
import type {
  CookbookExtraction,
  CookbookRecipe,
} from "@cubby/schemas/cookbook";
import { type LocationCreateInput } from "@cubby/schemas/entities/location";
import { type PlantCreateInput } from "@cubby/schemas/entities/plant";
import { type ProductCreateInput } from "@cubby/schemas/entities/product";
import { type RecipeCreateInput } from "@cubby/schemas/entities/recipe";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import {
  type EntityId,
  type IngredientId,
  type ProductCategoryId,
  type ProductCategoryShortcode,
  type IngredientShortcode,
  type PlantId,
  type PlantShortcode,
  type RecipeId,
  type VendorId,
  type VendorShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type {
  InventoryPlacement,
  inventoryFiltersSchema,
} from "@cubby/schemas/inventory";
import { rawInventoryList } from "@cubby/schemas/inventory-raw-read";
import type { ProductFilters } from "@cubby/schemas/product";
import { rawProductList } from "@cubby/schemas/product-raw-read";
import type { ExpenseCreateInput } from "@cubby/schemas/project";
import type { RecipeTotals } from "@cubby/schemas/recipe-shared";
import type { SearchableEntity } from "@cubby/schemas/search";
import { and, eq, inArray, sql, getTableColumns } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { buildEntity } from "tooling/factories/build";
import { z } from "zod";

import { wasm } from "~/lib/wasm";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { holdFieldsValues } from "~/server/ai/fields/repo/field-decisions";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityAttachment,
  entityIdentity,
  expense,
  type image,
  location,
  product,
  productCategory,
  purchase,
  recipe,
  user,
  vendor,
} from "~/server/db/schema";
import {
  insertPayloadsWithIdentities,
  type EntityPayloadValues,
} from "~/server/entity-kernel/repo/entity-identity-writer";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  createIngredient,
  findOrCreateIngredient,
} from "../domains/ingredient/repo/crud";
import {
  createInventoryEntry,
  inventoryScaffold,
} from "../domains/inventory/repo/crud";
import { createLocation } from "../domains/location/repo/crud";
import {
  createProduct,
  createProductRecord,
  productScaffold,
} from "../domains/product/repo/crud";
import { createRecipe } from "../domains/recipe/repo/crud";
import type { CookbookImportContext } from "../domains/recipe/repo/import-recipe-convert";

// Shared fixture builders for the repo integration tests. Each factory states
// the irrelevant scaffolding fields once so a test only spells out the values
// its assertions depend on. NB: `buildTestDB()` already returns an `actor`
// ({ userId: TEST_USER_ID, source: "ui" }) — destructure that instead of
// redefining a TEST_ACTOR constant per file. The `.fixtures.ts` suffix keeps
// this file out of the test glob.

/** Fixed-code fixtures use the identity writer and record field assignments as decisions. */
export async function insertEntityFixtures<T extends PgTable>(
  db: Database,
  table: T,
  kind: ShortcodeEntity,
  rows: readonly EntityPayloadValues<T>[],
) {
  if (
    kind === "purchase" ||
    kind === "expense" ||
    kind === "financialTransaction"
  ) {
    const { insertFieldsFixture } =
      await import("~/server/ai/fields/fields.fixtures");
    const { createPurchaseEventRecords } =
      await import("~/server/domains/financial-transaction/repo/purchase-event-mutations");
    // SAFETY: fixture callers provide the insert model for the same table and entity.
    const inserted =
      kind === "financialTransaction"
        ? await Promise.all(
            rows.map((row) =>
              insertFieldsFixture(
                db,
                kind,
                row as import("~/server/generic/shortcode/repo/shortcode-utils").ShortcodeInsertValues<
                  "purchase" | "expense" | "financialTransaction"
                >,
              ),
            ),
          )
        : kind === "purchase"
          ? await createPurchaseEventRecords(
              db,
              "purchase",
              rows as (typeof purchase.$inferInsert)[],
            )
          : await createPurchaseEventRecords(
              db,
              "expense",
              rows as (typeof expense.$inferInsert)[],
            );
    for (const [index, saved] of inserted.entries())
      Object.assign(rows[index]!, { id: saved.id, shortcode: saved.shortcode });
    const columns = getTableColumns(table);
    if (!("id" in columns)) throw new Error("Fixture table has no id");
    return getDb(db)
      .select()
      .from(table)
      .where(
        inArray(
          columns.id,
          inserted.map((row) => row.id),
        ),
      );
  }
  return getDb(db).transaction(async (tx) => {
    const prepared = rows.map((row) => {
      const id = row.id ?? crypto.randomUUID();
      return {
        id,
        input: row,
        fields: holdFieldsValues(kind, { ...row, id }, "create"),
      };
    });
    const created = await insertPayloadsWithIdentities(
      tx,
      table,
      kind,
      prepared.map((row) => row.fields.values),
    );
    for (const row of prepared)
      await row.fields.settle(tx, systemActor(), row.id);
    return created.map((row, index) => ({
      ...row,
      ...Object.fromEntries(
        Object.entries(prepared[index]!.input).filter(([key]) =>
          prepared[index]!.fields.held.includes(key),
        ),
      ),
    }));
  });
}

type Amount = { value: number; unit: string };
type RecipeIngredientInput = NonNullable<
  RecipeCreateInput["sections"][number]["ingredients"]
>[number];

type ProductFixtureInput<
  Ingredient extends IngredientId | IngredientShortcode | null | undefined,
  GrowsPlant extends PlantId | PlantShortcode | null | undefined,
  Category extends
    | ProductCategoryId
    | ProductCategoryShortcode
    | null
    | undefined,
  Brand extends VendorId | VendorShortcode | null | undefined,
> = Omit<
  ProductCreateInput,
  "ingredientId" | "growsPlantId" | "categoryId" | "brandId"
> & {
  ingredientId: Ingredient | null;
  growsPlantId: GrowsPlant | null;
  categoryId: Category | null;
  brandId: NonNullable<Brand> | null;
};

/**
 * A product create input with sensible defaults; override what the test cares
 * about. Missing-identifier scenarios must override the default model with null.
 * The ingredient brand is preserved so the same test-only builder can
 * seed the UUID-only repo boundary or exercise the shortcode-only router.
 */
export const makeProductInput = <
  Ingredient extends IngredientId | IngredientShortcode | null | undefined =
    undefined,
  GrowsPlant extends PlantId | PlantShortcode | null | undefined = undefined,
  Category extends
    | ProductCategoryId
    | ProductCategoryShortcode
    | null
    | undefined = undefined,
  Brand extends VendorId | VendorShortcode | null | undefined = undefined,
>(
  overrides: Omit<
    Partial<ProductCreateInput>,
    "ingredientId" | "growsPlantId" | "categoryId" | "brandId"
  > & {
    ingredientId?: Ingredient;
    growsPlantId?: GrowsPlant;
    categoryId?: Category;
    brandId?: Brand;
  } = {},
): ProductFixtureInput<Ingredient, GrowsPlant, Category, Brand> => {
  const { ingredientId, growsPlantId, categoryId, brandId, ...rest } =
    overrides;
  // Reference fields are re-attached after the parse: this builder serves
  // both the UUID-only repo boundary and the shortcode-only router, so it must
  // not run them through the shortcode schema.
  return {
    ...buildEntity("product", { model: "TEST-123" }),
    ...rest,
    ingredientId: ingredientId ?? null,
    growsPlantId: growsPlantId ?? null,
    categoryId: categoryId ?? null,
    brandId: brandId ?? null,
  };
};

/**
 * Wraps `createX(db, data, actor)` with the create → resolve → throw → brand
 * tail every fixture below repeated: re-resolve the shortcode into its live
 * uuid and attach it as `entityId`, for callers (e.g. `createInventoryEntry`)
 * that take UUID-only branded ids. `createFn` may return `null` (as
 * `createLocation` does) — treated the same as a resolve failure.
 */
const retainEntityId =
  <
    E extends ShortcodeEntity,
    TOut extends { id: string },
    TArgs extends [Database | DrizzleTransaction, ...unknown[]],
  >(
    entity: E,
    createFn: (...args: TArgs) => Promise<TOut | null | undefined>,
  ) =>
  async (...args: TArgs): Promise<TOut & { entityId: EntityId<E> }> => {
    const [db] = args;
    const output = await createFn(...args);
    if (!output) throw new Error(`fixture: ${entity} not created`);
    const resolvedId = await resolveLiveShortcode(db, output.id, entity);
    if (!resolvedId) throw new Error(`fixture: created ${entity} not found`);
    return { ...output, entityId: parseEntityId(entity, resolvedId) };
  };

/** Public fixture references enter the UUID-only repository boundary here. */
const resolveProductFixtureInput = async (
  db: Database,
  data: Omit<
    ProductCreateInput,
    "ingredientId" | "brandId" | "categoryId" | "growsPlantId"
  > & {
    ingredientId?: string | null;
    brandId?: VendorId | VendorShortcode | null;
    categoryId?: ProductCategoryId | ProductCategoryShortcode | null;
    growsPlantId?: PlantId | PlantShortcode | null;
  },
) => {
  const rawBrandId = data.brandId ?? null;
  const [brand] = rawBrandId
    ? await getDb(db)
        .select({ shortcode: vendor.shortcode })
        .from(vendor)
        .where(
          and(
            rawBrandId.startsWith("VEN-")
              ? eq(vendor.shortcode, rawBrandId)
              : eq(vendor.id, parseEntityId("vendor", rawBrandId)),
            notDeleted(vendor),
          ),
        )
    : [];
  if (rawBrandId && !brand)
    throw new Error(`fixture: Brand ${rawBrandId} not found`);
  const rawIngredientId = data.ingredientId ?? null;
  const resolvedIngredientId = rawIngredientId?.startsWith("ING-")
    ? await resolveLiveShortcode(db, rawIngredientId, "ingredient")
    : rawIngredientId;
  if (rawIngredientId && !resolvedIngredientId) {
    throw new Error(`fixture: ingredient ${rawIngredientId} not found`);
  }
  const growsPlantId = data.growsPlantId?.startsWith("PLANT-")
    ? await resolveLiveShortcode(db, data.growsPlantId, "plant")
    : data.growsPlantId;
  if (data.growsPlantId && !growsPlantId) {
    throw new Error(`fixture: growing plant ${data.growsPlantId} not found`);
  }
  return {
    ...data,
    brandId: brand ? parseShortcodeFor("vendor", brand.shortcode) : null,
    categoryId: data.categoryId?.startsWith("CAT-")
      ? await resolveLiveShortcode(db, data.categoryId, "productCategory")
      : data.categoryId
        ? parseEntityId("productCategory", data.categoryId)
        : null,
    growsPlantId: growsPlantId ? parseEntityId("plant", growsPlantId) : null,
    ingredientId: resolvedIngredientId
      ? parseEntityId("ingredient", resolvedIngredientId)
      : null,
  };
};

const createProductWithResolvedIngredient = async (
  db: Database,
  data: Parameters<typeof resolveProductFixtureInput>[1],
  actor: ActorContext,
) => createProduct(db, await resolveProductFixtureInput(db, data), actor);

/** Setup-only Product writes keep every domain effect without loading a detail response. */
export async function createProductIdentityFixture(
  db: Database,
  data: Parameters<typeof resolveProductFixtureInput>[1],
  actor: ActorContext,
) {
  const created = await createProductRecord(
    db,
    await resolveProductFixtureInput(db, data),
    actor,
    undefined,
    async (_tx, row) => ({ id: parseShortcodeFor("product", row.shortcode) }),
  );
  return { ...created.output, entityId: created.entityId };
}

/**
 * Create a product for a repo integration test while retaining both sides of
 * the boundary. Public assertions use `id`; UUID-only repo writes use
 * `entityId`. A public ingredient id is resolved here so callers never cast a
 * shortcode into a FK brand. Pass `makeProductInput({...})`: a minimal Product
 * inserted through `insertWithShortcode` skips the domain effects of the
 * repository create path. Brand is an optional Vendor reference, never text.
 */
export const createProductFixture = retainEntityId(
  "product",
  createProductWithResolvedIngredient,
);

const renameableTables = { product, productCategory, location };

/** Simulate an out-of-band rename without running mutation side effects. */
export const renameFixtureRaw = async (
  db: Database,
  entity: keyof typeof renameableTables,
  id: string,
  name: string,
): Promise<void> => {
  await getDb(db).execute(
    sql`UPDATE ${renameableTables[entity]} SET "name" = ${name} WHERE "id" = ${id}::uuid`,
  );
};

/**
 * Mint code-less deleted `Entity` identities: the tombstone a hard-deleted
 * payload leaves, and the only identity a projection row may name without a
 * backing payload row (`SearchDocument_entity_fk`, `EntityEmbedding_entity_fk`).
 */
export const seedEntityTombstonesFixtureRaw = async (
  db: Database,
  kind: SearchableEntity,
  count: number,
): Promise<string[]> => {
  const result = await getDb(db).execute<{ id: string }>(sql`
    INSERT INTO "Entity" (id, kind, "deletedAt")
    SELECT gen_random_uuid(), ${kind}, now()
    FROM generate_series(1, ${count})
    RETURNING id
  `);
  return result.rows.map((row) => row.id);
};

/**
 * Seed N live `SearchDocument` rows with no backing payload row; each names a
 * tombstone identity.
 *
 * The embedding backfill coordinator's contract is over document PAGES, so a
 * test about how one page is divided needs documents, not entities — building
 * 250 real products to assert an arithmetic split would cost minutes.
 */
export const seedSearchDocumentsFixtureRaw = async (
  db: Database,
  entityKind: SearchableEntity,
  count: number,
): Promise<void> => {
  await getDb(db).execute(sql`
    WITH identity AS (
      INSERT INTO "Entity" (id, kind, "deletedAt")
      SELECT gen_random_uuid(), ${entityKind}, now()
      FROM generate_series(1, ${count})
      RETURNING id
    ), numbered AS (
      SELECT id, row_number() OVER (ORDER BY id) AS i FROM identity
    )
    INSERT INTO "SearchDocument" (
      "entityKind", "entityId", title, body,
      "semanticText", "normalizedText", "searchVector", "sourceHash"
    )
    SELECT ${entityKind}, id,
      'Seed fixture ' || i, 'Seed fixture body ' || i,
      'Seed fixture body ' || i, 'seed fixture body ' || i,
      to_tsvector('simple', 'seed fixture ' || i), 'seed-fixture-' || i
    FROM numbered
  `);
};

/** Model the coordinated cache cutover without invoking authored-row update hooks. */
export const setRecipeTotalsFixtureRaw = async (
  db: Database,
  id: RecipeId,
  totals: RecipeTotals | null,
  computedAt: Date | null,
): Promise<void> => {
  await getDb(db).execute(sql`UPDATE ${recipe}
    SET "totals" = ${totals == null ? null : JSON.stringify(totals)}::jsonb,
        "totalsComputedAt" = ${computedAt},
        "totalsPublishedAt" = ${computedAt}
    WHERE ${recipe.id} = ${id}`);
};

export const createIngredientFixture = retainEntityId(
  "ingredient",
  createIngredient,
);

export const createLocationFixture = retainEntityId("location", createLocation);

/** A Plant with every optional field null; override what the test cares about. */
export const createPlantFixture = async (
  db: Database,
  data: Partial<PlantCreateInput> & { name: string },
  actor: ActorContext,
) =>
  // Dynamic: a static import pulls `repo/plant`'s removal/merge chain in
  // ahead of `data-quality`, and module init then hits a half-built cycle.
  (
    await (
      await import("../domains/plant/repo/plant")
    ).createPlant(db, buildEntity("plant", data), actor)
  ).output;

/** Resolves canonical public product/location ids before `createInventoryEntry`. */
const createInventoryWithResolvedIds = async (
  db: Database,
  data: {
    productId: string;
    locationId: string;
    amount: Amount;
    verifiedAt?: Date | null;
    /** Defaults to `stock`; pass `installed` to exercise a fixture row. */
    placement?: InventoryPlacement;
  },
  actor: ActorContext,
) => {
  const [rawProductId, rawLocationId] = await Promise.all([
    data.productId.startsWith("PRD-")
      ? resolveLiveShortcode(db, data.productId, "product")
      : Promise.resolve(data.productId),
    data.locationId.startsWith("LOC-")
      ? resolveLiveShortcode(db, data.locationId, "location")
      : Promise.resolve(data.locationId),
  ]);
  if (!rawProductId || !rawLocationId) {
    throw new Error("fixture: product/location not found");
  }
  return createInventoryEntry(
    db,
    {
      ...data,
      productId: parseEntityId("product", rawProductId),
      locationId: parseEntityId("location", rawLocationId),
    },
    actor,
  );
};

/**
 * Create inventory from canonical public product/location ids and retain the
 * private row id for direct repo reads and reconciliation fixtures.
 */
export const createInventoryFixture = retainEntityId(
  "inventory",
  createInventoryWithResolvedIds,
);

/** An expense create input; every link (project/product/purchase) defaults to
 * unset so a test spells out only the relation it's asserting on. Passing
 * `vendor` still works and resolves into a real `Vendor` + `Purchase` — that
 * unchanged input shape is the point of the split. */
export const makeExpenseInput = (
  overrides: Partial<ExpenseCreateInput> = {},
): ExpenseCreateInput =>
  // Overrides are applied after the parse on purpose: write-boundary tests feed
  // this builder inputs the schema refuses (an unknown date with a cost).
  ({
    ...buildEntity("expense", {
      cost: 100,
      trade: "other",
      lineKind: "principal",
    }),
    ...overrides,
  });

/** A location create input; the factory fills the scaffolding so a call site
 * need only spell out the name (and type, when it matters). */
export const makeLocationInput = (
  overrides: Partial<LocationCreateInput> = {},
): LocationCreateInput =>
  buildEntity("location", { type: "room", parentId: null, ...overrides });

export const ingredientRef = (
  id: string,
  opts: { amounts?: Amount[]; modifier?: string; rawLine?: string } = {},
): RecipeIngredientInput => {
  const input: RecipeIngredientInput = {
    type: "ingredient",
    ingredientId: parseShortcodeFor("ingredient", id),
    recipeId: null,
    amounts: opts.amounts ?? [{ value: 1, unit: "cup" }],
  };
  if (opts.modifier !== undefined) input.modifier = opts.modifier;
  if (opts.rawLine !== undefined) input.rawLine = opts.rawLine;
  return input;
};

export const makeRecipeInput = (
  opts: {
    name?: string;
    url?: string | null;
    sections?: RecipeCreateInput["sections"];
    tags?: RecipeCreateInput["tags"];
  } = {},
): RecipeCreateInput => {
  const input = buildEntity("recipe", {
    name: opts.name,
    meta: { url: opts.url ?? null },
    sections: opts.sections,
  });
  // Passed through only when the caller opts in, so the default stays a
  // tags-absent input rather than an explicit null.
  if ("tags" in opts) input.tags = opts.tags;
  return input;
};

export const createRecipeFixture = retainEntityId("recipe", createRecipe);

// A fixture ingredient line: bare text, or text with a reference to another
// item by id. Parsed rather than type-tested, per the repo's lint rules.
const cookbookFixtureLine = z.union([
  z.string().transform((line) => ({ line, ref: undefined })),
  z.object({ line: z.string(), ref: z.string() }),
]);

/**
 * A recipe item as the `cookbook` crate emits it: every ingredient line
 * already parsed (through the same wasm parser), an optional `ref` to another
 * item by id, photos as archive paths. Ids follow the crate's
 * `{doc:03}.{line:04}` form; callers pick them so edges can point at them.
 */
export const makeCookbookRecipe = (
  name: string,
  ingredients: readonly (string | { line: string; ref: string })[],
  overrides: {
    id?: string;
    steps?: readonly string[];
    photos?: readonly { path: string; mime: string; alt?: string }[];
    description?: readonly string[];
    recipeYield?: string;
    variantOf?: string;
    section?: string;
  } = {},
): CookbookRecipe => {
  const id =
    overrides.id ?? `001.${String(nextCookbookLine++).padStart(4, "0")}`;
  const lines = ingredients.map((entry) => cookbookFixtureLine.parse(entry));
  const parsed = wasm.parse_ingredient_lines(lines.map((l) => l.line));
  return {
    kind: "recipe",
    id,
    title: name,
    name,
    meta: {
      description: [...(overrides.description ?? [])],
      recipe_yield: overrides.recipeYield ?? null,
      times: null,
      equipment: [],
      category: null,
      page: null,
    },
    sections: [
      {
        name: overrides.section ?? null,
        ingredients: lines.map((entry, i) => ({
          raw: entry.line,
          line: i,
          parsed: {
            name: parsed[i]!.name,
            amounts: parsed[i]!.amounts.map((a) => ({
              unit: a.unit,
              value: a.value,
              upper_value: a.upper_value ?? null,
            })),
            modifier: parsed[i]!.modifier ?? null,
            optional: parsed[i]!.optional ?? false,
          },
          confidence: "high",
          ref: entry.ref
            ? {
                target_id: entry.ref,
                text: entry.line,
                kind: "ingredient",
                method: "title",
              }
            : null,
        })),
        steps: (overrides.steps ?? []).map((text, i) => ({
          text,
          line: 100 + i,
          refs: [],
        })),
      },
    ],
    photos: (overrides.photos ?? []).map((photo) => ({
      path: photo.path,
      mime: photo.mime,
      alt: photo.alt ?? null,
      caption: null,
      line: null,
    })),
    notes: [],
    variant_of: overrides.variantOf ?? null,
    span: { start: 0, end: 1, doc_path: "OEBPS/c01.xhtml", page: null },
  };
};
let nextCookbookLine = 1;

/** A stored book tree with one chapter holding `recipes`, plus ingredient edges. */
export const makeCookbookExtraction = (
  recipes: readonly CookbookRecipe[] = [],
  overrides: { title?: string; chapter?: string | null } = {},
): CookbookExtraction => ({
  contract: "cookbook-indexed-v1",
  source: {
    label: `${overrides.title ?? "Test Book"}.epub`,
    sha256: "0".repeat(64),
    title: overrides.title ?? "Test Book",
    authors: [],
    identifiers: [],
    subjects: [],
  },
  cover: null,
  chapters: [
    {
      id: "ch01",
      title: overrides.chapter === undefined ? "Recipes" : overrides.chapter,
      items: [...recipes],
    },
  ],
  edges: recipes.flatMap((r) =>
    r.sections.flatMap((s) =>
      s.ingredients.flatMap((line) =>
        line.ref
          ? [
              {
                from: r.id,
                to: line.ref.target_id,
                kind: line.ref.kind,
                method: line.ref.method,
              },
            ]
          : [],
      ),
    ),
  ),
});

/** The context the import loop threads through `upsertCookbookRecipeFromCookbook`. */
export const makeCookbookImportContext = (
  extraction: CookbookExtraction,
): CookbookImportContext => ({
  titleToId: new Map(),
  extraction,
  ingredientIdByName: new Map(),
});

export const createIngredients = (
  db: Database,
  names: string[],
  actor: ActorContext,
): Promise<Awaited<ReturnType<typeof createIngredient>>[]> =>
  names.reduce<Promise<Awaited<ReturnType<typeof createIngredient>>[]>>(
    async (accP, name) => {
      const acc = await accP;
      acc.push(await createIngredient(db, { name, aliases: [] }, actor));
      return acc;
    },
    Promise.resolve([]),
  );

// The 1 cup = 120 g conversion every stock-seed product carries, so an `onHand`
// in grams is costable/convertible.
const CUP_TO_GRAM = {
  a: { value: 1, unit: "cup" },
  b: { value: 120, unit: "g" },
  source: null,
};

/** Seed an ingredient backed by a "Test <name>" product (1 cup = 120 g) with
 * `onHand` stock at a "Pantry-<name>" location — the shared ingredient+stock setup
 * for the meal/suggestions/availability suites. Returns the ingredient. */
export const seedIngredientWithStock = async (
  db: Database,
  opts: { name: string; onHand: Amount },
  actor: ActorContext,
) => {
  const ingredient = await findOrCreateIngredient(db, opts.name);
  const location = await createLocation(
    db,
    makeLocationInput({ name: `Pantry-${opts.name}` }),
    actor,
  );
  if (!location) throw new Error("seed: location not created");
  const productInput = makeProductInput({
    name: `Test ${opts.name}`,

    ingredientId: parseShortcodeFor("ingredient", ingredient.shortcode),
    unitMappings: [CUP_TO_GRAM],
  });
  const product = await createProduct(
    db,
    { ...productInput, ingredientId: ingredient.id },
    actor,
  );
  const [productId, locationId] = await Promise.all([
    resolveLiveShortcode(db, product.id, "product"),
    resolveLiveShortcode(db, location.id, "location"),
  ]);
  if (!productId || !locationId) {
    throw new Error("seed: created product/location could not be resolved");
  }
  await createInventoryEntry(
    db,
    {
      productId: parseEntityId("product", productId),
      locationId: parseEntityId("location", locationId),
      amount: opts.onHand,
    },
    actor,
  );
  return ingredient;
};

/**
 * An uploaded Image row ready to attach via `pendingImageIds`.
 *
 * Lives here rather than in the test so a `services/` test can reach it: that
 * layer is barred from importing schema or db/helpers directly, and this
 * is the repo-side seam that rule expects fixtures to use.
 *
 * `overrides` is how a test asks for an UNdisplayable file — a PDF manual, a
 * `renderStatus: "failed"` render, an object missing from R2.
 */
export const createImageFixture = async (
  db: Database,
  name: string,
  overrides: Partial<Omit<typeof image.$inferInsert, "shortcode">> = {},
) => {
  const row = await insertWithShortcode(db, "image", {
    key: `fixture-${name}`,
    filename: `${name}.png`,
    contentType: "image/png",
    size: 100,
    status: "UPLOADED",
    ...overrides,
  });
  return { ...row, url: getR2PublicUrl(row.key) };
};

type AttachmentFixtureRow = Omit<
  typeof entityAttachment.$inferInsert,
  "entityKind"
>;

/**
 * Attach images to entities without each test naming the entity's kind: the
 * kind is read from `Entity`, so the fixture always agrees with the composite
 * FK (the identity integration test covers the refusal itself).
 */
export const insertEntityAttachments = async (
  db: Database | DrizzleClient,
  rows: AttachmentFixtureRow | readonly AttachmentFixtureRow[],
) => {
  const values = "length" in rows ? rows : [rows];
  const client = "select" in db ? db : getDb(db);
  const identities = await client
    .select({ id: entityIdentity.id, kind: entityIdentity.kind })
    .from(entityIdentity)
    .where(
      inArray(
        entityIdentity.id,
        values.map((row) => row.entityId),
      ),
    );
  const kindById = new Map(identities.map((row) => [row.id, row.kind]));
  return client
    .insert(entityAttachment)
    .values(
      values.map((row) => {
        const entityKind = kindById.get(row.entityId);
        if (!entityKind)
          throw new Error(`No Entity row for attachment ${row.entityId}`);
        // Every Product attachment names its purpose (a CHECK enforces it).
        return entityKind === "product"
          ? { purpose: "item" as const, ...row, entityKind }
          : { ...row, entityKind };
      }),
    )
    .returning();
};

/**
 * The reserved system user exists in production; crons and Automatic rule
 * applications write as it. `seedBaseWorld` seeds it everywhere; this seeds
 * it earlier for dev and corpus setup that drains Jobs before the base world.
 * Idempotent.
 */
export const createSystemUserFixture = async (db: Database): Promise<void> => {
  await getDb(db)
    .insert(user)
    .values({
      id: systemActor().userId,
      name: "System",
      email: "system@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing();
};

type ProductReadRequest = Parameters<typeof productScaffold.read>[1];
type InventoryReadRequest = Parameters<typeof inventoryScaffold.read>[1];
const FIXTURE_PAGE = { pageIndex: 0, pageSize: 100 };

/** A complete Product list page, parsed to the public list row. */
export const listProductsFixture = async (
  db: Database | DrizzleTransaction,
  filters: ProductFilters & { ids?: readonly string[] },
  sorts: ProductReadRequest["sorts"] = [],
  pagination: ProductReadRequest["pagination"] = FIXTURE_PAGE,
  readIntent: ProductReadRequest["readIntent"] = "page",
) => {
  const page = await productScaffold.read(db, {
    filters,
    sorts,
    pagination,
    readIntent,
  });
  return { ...page, data: page.data.map((row) => rawProductList.parse(row)) };
};

/** A complete Inventory list page, parsed to the public list row. */
export const listInventoryFixture = async (
  db: Database | DrizzleTransaction,
  filters: z.output<typeof inventoryFiltersSchema> & { searchQuery?: string },
  sorts: InventoryReadRequest["sorts"] = [],
  pagination: InventoryReadRequest["pagination"] = FIXTURE_PAGE,
  readIntent: InventoryReadRequest["readIntent"] = "page",
) => {
  const page = await inventoryScaffold.read(db, {
    filters,
    sorts,
    pagination,
    readIntent,
  });
  return {
    ...page,
    data: page.data.map((row) => rawInventoryList.parse(row)),
  };
};

/** Full Expense rows with `cost` on the dollar wire, as entity reads return it. */
export const dollarExpenseColumns = () => ({
  ...getTableColumns(expense),
  cost: expenseCostDollarsSql(),
});
