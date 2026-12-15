import { resolveDatabaseRuntime } from "~/server/db/database-runtime";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { entityManifest } from "@cubby/schemas/entity-manifest";
import { entitySchema } from "@cubby/schemas/entity-core";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { upsertCookbookInput } from "@cubby/schemas/import-recipe";
import { plainDate } from "@cubby/schemas/base-entity";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { and, eq } from "drizzle-orm";
import { recordSourceTransactionRecords } from "~/server/domains/transaction-import/repo/source-transaction-record";
import { appendEmailIdentity } from "~/server/domains/purchase-money/repo/order-evidence";
import {
  encodeOrderMailContent,
  orderMailContentKey,
} from "~/server/domains/mail/repo/order-mail-content-storage";
import { recordShipmentEvidence } from "~/server/domains/shipment/repo/evidence";
import { mapShopOrder } from "~/server/domains/shop/policy/order";
import { saveMealFoodInput } from "@cubby/schemas/meal";
import { z } from "zod";
import type { Pool } from "pg";
import { drizzleSchema as schema } from "~/server/db/drizzle-schema";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { createSystemUserFixture } from "~/server/testing/repo.fixtures";
import { upsertCookbook } from "~/server/domains/cookbook/repo/cookbook";
import { createRecipe } from "~/server/domains/recipe/repo/crud";
import { oatPackages, restock } from "./breakfast";
import {
  getMealPreparations,
  saveMealRecipePreparation,
} from "~/server/domains/meal/repo/portions";
import { saveMealFood } from "~/server/domains/meal/repo/food";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import {
  attachExistingImageToEntity,
  createUploadedImageRecord,
} from "~/server/domains/image/repo/image";
import { markRunFailed } from "~/server/domains/run/repo/run-control";
import { startPhotoInventoryRun } from "~/server/domains/photo-import/repo/run/photo-run";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { seedBaseWorld, BASE_HOME_SHORTCODE } from "../factories/base-world";
import {
  buildEntity,
  type CreatableEntity,
  type EntityOverrides,
} from "../factories/build";
import { createEntity } from "../factories/create";
import { DEV_FAKER_SEED, fakerFromSeed } from "../factories/faker";
import { syntheticBundle } from "../test/cookbook-bundle-fixture";
import { assertDevDatabaseUrl, LOCAL_FIXTURE_VERSION } from "../dev/state";
import {
  assertSimulatorAdminUrl,
  assertSimulatorDatabaseName,
} from "../native/sim-db-guard";
import { testServiceConfig } from "../test/test-service-config";
import { taxonomyShortcode } from "../test/product-category-fixtures";
import {
  buildKernelContext,
  buildScenarioDatabase,
  type CreatedEntity,
  type KernelContext,
} from "./context";

const HOUSEHOLD_VERSION = LOCAL_FIXTURE_VERSION;
const coverageRow = z.object({
  entity: entitySchema,
  count: z.number().int().nonnegative(),
  status: z.enum(["seeded", "external", "missing"]),
  reason: z.string().nullable(),
});
const storageOptions = z.object({
  storageOrigin: z.string().url(),
  bucket: z.string().min(1),
  keyPrefix: z.string().min(1),
  referenceDate: plainDate.optional(),
});
export type HouseholdStorage = z.infer<typeof storageOptions>;

type FixtureImageLabel = "shirt" | "boots" | "label";
/**
 * Synthetic wardrobe PNG bytes. Node callers read the checkout's e2e fixtures;
 * the dev Worker passes bundled bytes because workerd has no checkout files.
 */
export type FixtureImageReader = (label: FixtureImageLabel) => Promise<Buffer>;

const readFixtureImageFromDisk: FixtureImageReader = async (label) => {
  const { readFile } = await import("node:fs/promises");
  return readFile(
    new URL(
      `../../tests/e2e/fixtures/synthetic-wardrobe-${label}.png`,
      import.meta.url,
    ),
  );
};

/** Only the guarded dev/native targets or an IntegreSQL test lease may seed. */
function assertHouseholdDatabase(pool: Pool) {
  const url = new URL(pool.options.connectionString ?? "");
  const name = url.pathname.slice(1);
  if (name.startsWith("cubby_dev")) {
    assertDevDatabaseUrl(url.href);
    return;
  }
  if (name.startsWith("cubby_sim_")) {
    assertSimulatorDatabaseName(name);
    const admin = new URL(url.href);
    admin.pathname = "/postgres";
    assertSimulatorAdminUrl(admin.href);
    return;
  }
  const config = testServiceConfig();
  if (
    url.protocol !== "postgresql:" ||
    url.hostname !== config.host ||
    Number(url.port || 5432) !== config.port ||
    !/^integresql_(?:test_[0-9a-f]{40}_[0-9]+|template_[0-9a-f]{40})$/u.test(
      name,
    )
  )
    throw new Error(
      "Connected household seeding requires a guarded dev/native database or an IntegreSQL test lease",
    );
}

/** New declared tables must have actual rows; read-only external catalogs report
 * their owning runtime rather than pretending to create a database record. */
async function readHouseholdCoverage(
  pool: Pool,
): Promise<z.infer<typeof coverageRow>[]> {
  const rows: z.infer<typeof coverageRow>[] = [];
  for (const entity of entitySchema.options) {
    const declaration = entityManifest[entity];
    const table = declaration.dbTable;
    if (!table) {
      rows.push(
        coverageRow.parse({
          entity,
          count: 0,
          status: entity === "usda-food" ? "external" : "missing",
          reason:
            entity === "usda-food"
              ? "Synthetic USDA release is seeded by the dev/E2E Worker, not PostgreSQL."
              : "No household seed case for this declared external entity.",
        }),
      );
      continue;
    }
    // Table identifiers come only from the generated manifest, never caller input.
    const result = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "${table.replaceAll('"', '""')}"${declaration.softDelete ? ' WHERE "deletedAt" IS NULL' : ""}`,
    );
    const count = result.rows[0]?.count ?? 0;
    rows.push(
      coverageRow.parse({
        entity,
        count,
        status: count ? "seeded" : "missing",
        reason: count
          ? null
          : "No household seed case for this declared entity.",
      }),
    );
  }
  return rows;
}

/** Shared dev/screenshot/native exploration household. Scenario states and edges
 * are curated; only non-asserted filler uses the isolated seeded Faker instance.
 * A failed or outdated seed refuses retries until its ephemeral database resets. */
export async function seedCorpus(
  pool: Pool,
  userId: string,
  storage: HouseholdStorage,
  readImage: FixtureImageReader = readFixtureImageFromDisk,
): Promise<void> {
  assertHouseholdDatabase(pool);
  const options = storageOptions.parse(storage);
  const origin = new URL(options.storageOrigin);
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(origin.hostname))
    throw new Error("Household image storage must use a local test/dev origin");
  await createSystemUserFixture(buildScenarioDatabase(pool));
  await pool.query(
    "CREATE TABLE IF NOT EXISTS cubby_household_fixture (version integer PRIMARY KEY, state text NOT NULL)",
  );
  const marker = await pool.query<{ version: number; state: string }>(
    "SELECT version, state FROM cubby_household_fixture",
  );
  if (marker.rows.length) {
    if (
      marker.rows.length === 1 &&
      marker.rows[0]?.version === HOUSEHOLD_VERSION &&
      marker.rows[0].state === "complete"
    )
      return;
    throw new Error(
      "Partial or outdated synthetic household; reset the ephemeral database before reseeding",
    );
  }
  await pool.query(
    "INSERT INTO cubby_household_fixture VALUES ($1, 'seeding')",
    [HOUSEHOLD_VERSION],
  );
  try {
    await seedConnectedHousehold(pool, userId, options, readImage);
    const { drainDerivedRefreshFrontier } =
      await import("~/server/testing/derived-refresh");
    // Settle static search through its real Job; provider work stays queued for the Worker.
    await drainDerivedRefreshFrontier(buildScenarioDatabase(pool));
    const coverage = await readHouseholdCoverage(pool);
    console.log(
      `[household] ${coverage.map((row) => `${row.entity}:${row.status === "external" ? row.reason : row.count}`).join(", ")}`,
    );
    const missing = coverage.filter((row) => row.status === "missing");
    if (missing.length)
      throw new Error(
        `Unsupported household seed cases: ${missing.map((row) => row.entity).join(", ")}`,
      );
    await pool.query(
      "UPDATE cubby_household_fixture SET state = 'complete' WHERE version = $1",
      [HOUSEHOLD_VERSION],
    );
  } catch (error) {
    // The initial seeding marker already refuses retries. Preserve the original
    // domain/storage failure if recording the failed state also loses its connection.
    await pool
      .query(
        "UPDATE cubby_household_fixture SET state = 'failed' WHERE version = $1",
        [HOUSEHOLD_VERSION],
      )
      .catch(() => {});
    throw error;
  }
}

async function seedConnectedHousehold(
  pool: Pool,
  userId: string,
  storage: HouseholdStorage,
  readImage: FixtureImageReader,
) {
  const faker = fakerFromSeed(DEV_FAKER_SEED);
  const referenceDate = storage.referenceDate ?? householdLocalDate();
  const day = (offset: number) => shiftPlainDate(referenceDate, offset);
  const db = buildScenarioDatabase(pool);
  const context = buildKernelContext(db, testUserId(userId));
  const create = <E extends CreatableEntity>(
    entity: E,
    overrides: EntityOverrides<E> = {},
  ) => createEntity(context, entity, overrides, { faker });
  await seedBaseWorld(resolveDatabaseRuntime(db).client);
  const existingMember = await pool.query<{ shortcode: string }>(
    'SELECT shortcode FROM "LedgerParty" WHERE "userId" = $1 AND kind = \'member\' AND "deletedAt" IS NULL LIMIT 1',
    [userId],
  );
  const member =
    existingMember.rows[0] ??
    (await insertWithShortcode(db, "ledgerParty", {
      name: "Cedar Household Member",
      kind: "member",
      userId: testUserId(userId),
    }));
  const memberCode = parseShortcodeFor("ledgerParty", member.shortcode);
  const guest = await create("ledgerParty", {
    name: "Rowan Guest",
    kind: "guest",
    notes: "Invented guest for shared meals and expenses.",
  });
  // User-backed member identity includes an auth row outside the entity kernel.
  const otherUserId = testUserId("synthetic-household-visiting-member");
  await getDb(db).insert(schema.user).values({
    id: otherUserId,
    name: "Cedar Visiting Member",
    email: "visitor@household.example.test",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const otherMember = await insertWithShortcode(db, "ledgerParty", {
    name: "Cedar Visiting Member",
    kind: "member",
    userId: otherUserId,
  });
  const otherMemberCode = parseShortcodeFor(
    "ledgerParty",
    otherMember.shortcode,
  );
  const account = await create("financialAccount", {
    name: "Cedar Checking",
    identity: {
      kind: "bank_account",

      accountType: "checking",
    },
    ledgerPartyId: memberCode,
  });
  await recordSourceTransactionRecords(
    db,
    recordSourceTransactionRecordsInput.parse({
      import: {
        source: "synthetic-bank",
        label: "Cedar Checking export",
        fingerprint: "cedar-checking-export",
        coverage: {
          account: "Cedar Checking",
          from: day(-2),
          to: day(-2),
          visibility: "all",
        },
        dateKind: "posted",
        rowCountDeclared: 1,
      },
      rows: [
        {
          rowPosition: 1,
          accountDescriptor: "Cedar Checking",
          statementDate: day(-2),
          providerAmount: -24,
          rawDescription: "CEDAR MARKET",
          providerStatus: "posted",
        },
      ],
      complete: true,
    }),
    context.actorContext,
  );
  const cash = await create("financialAccount", {
    name: "Cedar Cash",
    ledgerPartyId: otherMemberCode,
  });
  await create("ledgerTransfer", {
    fromPartyId: guest.id,
    toPartyId: memberCode,
    amount: 18,
    date: day(-1),
    notes: "Contribution to the invented shared dinner.",
  });
  const locations = [];
  for (const name of [
    "Cedar Kitchen",
    "Cedar Pantry",
    "Cedar Workshop",
    "Cedar Raised Beds",
    "Cedar Wardrobe",
    "Cedar Hall Closet",
  ])
    locations.push(
      await create("location", {
        name,
        parentId: BASE_HOME_SHORTCODE,
        notes:
          "Synthetic household location.\nStored here for connected exploration.",
      }),
    );
  const pantry = locations[1]!;
  const garden = locations[3]!;
  const wardrobe = locations[4]!;
  await create("location", {
    name: "Cedar Pantry Upper Shelf",
    parentId: pantry.id,
  });
  await create("location", {
    name: "Cedar Wardrobe Shoe Rack",
    parentId: wardrobe.id,
  });

  const spending: CreatedEntity[] = [];
  for (const [name, emoji] of [
    ["Cedar Groceries", "🥕"],
    ["Cedar Garden", "🌱"],
    ["Cedar Maintenance", "🔧"],
    ["Cedar Clothing", null],
  ] as const)
    spending.push(await create("spendingCategory", { name, emoji }));
  const seedCategory = await create("productCategory", {
    name: "Cedar Seeds and Starts",
    emoji: "🌱",
    parentId: taxonomyShortcode("supplies"),
  });
  const projects: CreatedEntity[] = [];
  for (const [index, name] of [
    "Cedar Pantry Restock",
    "Cedar Autumn Garden",
    "Cedar Workshop Maintenance",
    "Cedar Wardrobe Refresh",
    "Cedar Seasonal Inspections",
    "Cedar Guest Weekend",
    "Cedar Finished Shelf Repair",
    "Cedar Future Kitchen Refresh",
  ].entries())
    projects.push(
      await create("project", {
        name,
        emoji: index % 2 ? null : "🧰",
        status: (["planning", "not_started", "in_progress", "done"] as const)[
          index % 4
        ],
        locations: [locations[index % locations.length]!.id],
        dates: { start: day(-60), end: day(30) },
        notes:
          "Invented project with connected supplies, purchases, and work.\nSecond line exercises multiline facts.",
      }),
    );

  const vendors: CreatedEntity[] = [];
  const vendorAccounts: CreatedEntity[] = [];
  for (const [index, [name, website]] of (
    [
      ["Cedar Market", "https://cedar-market.example"],
      ["Sprout Example Nursery", "https://sprout-nursery.example"],
      ["Bench Example Tools", "https://bench-tools.example"],
      ["Thread Example Outfitters", "https://thread-outfitters.example"],
    ] as const
  ).entries()) {
    const vendor = await create("vendor", {
      name,
      website,
      defaultSpendingCategoryId: spending[index]!.id,
    });
    vendors.push(vendor);
    vendorAccounts.push(
      await create("vendorAccount", {
        vendorId: vendor.id,
        ledgerPartyId: memberCode,
      }),
    );
  }
  // The visiting member's own orders, paid from their own cash: settlement
  // from another member's account conflicts with the order (settlement-conflicts).
  const visitorVendorAccounts: CreatedEntity[] = [];
  for (const vendor of vendors)
    visitorVendorAccounts.push(
      await create("vendorAccount", {
        vendorId: vendor.id,
        ledgerPartyId: otherMemberCode,
      }),
    );

  // Brand and seller roles share the same Vendor identity.
  const [, seedBrand, toolBrand, clothingBrand] = vendors;
  assert(seedBrand, "Exploration nursery fixture is missing");
  assert(toolBrand, "Exploration tool supplier fixture is missing");
  assert(clothingBrand, "Exploration clothing supplier fixture is missing");
  const foodBrand = await create("vendor", { name: "Cedar Example Foods" });
  const deviceBrand = await create("vendor", { name: "Example Devices" });
  async function seedPantry() {
    const ingredients: CreatedEntity[] = [];
    const oats = await create("ingredient", {
      name: "Rolled oats",
      usuallyOnHand: true,
    });
    const oatProducts = [];
    const brandIds = new Map<string, string>();
    for (const [i, item] of oatPackages.entries()) {
      const brandId =
        brandIds.get(item.brand) ??
        (await create("vendor", { name: item.brand })).id;
      brandIds.set(item.brand, brandId);
      const product = await create("product", {
        name: item.name,
        brandId,
        ingredientId: oats.id,
        categoryId: taxonomyShortcode("food"),
        price: item.price,
        stockTracked: true,
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: item.ounces, unit: "oz" },
            source: "Package net weight",
          },
        ],
        labelNutrition: {
          servingGrams: item.servingGrams,
          nutrients: item.nutrients,
          source: item.source,
          formulation: "formulation" in item ? item.formulation : undefined,
        },
      });
      oatProducts.push(product);
      if (restock[i])
        await create("inventory", {
          productId: product.id,
          locationId: pantry.id,
          amount: { value: restock[i].quantity, unit: "each" },
        });
    }
    const granola = await create("ingredient", {
      name: "Crunchy granola",
    });
    for (const flavor of ["Maple", "Cinnamon", "Almond", "Vanilla"]) {
      await create("product", {
        name: `Cedar Crunch ${flavor}`,
        brandId: foodBrand.id,
        ingredientId: granola.id,
        categoryId: taxonomyShortcode("food"),
        price: 6,
        // A serving is known, but no package mass is available to price a gram.
        ...(flavor === "Maple"
          ? {
              labelNutrition: {
                servingGrams: 45,
                nutrients: {
                  kcal: 210,
                  protein: 6,
                  carbs: 30,
                  fat: 7,
                  fiber: 3,
                },
                source: "Invented maple granola label",
              },
            }
          : {}),
      });
    }
    ingredients.push(oats);
    const foodProducts = [oatProducts[0]!];
    for (const name of [
      "Carrots",
      "Red lentils",
      "Brown rice",
      "Lettuce",
      "Basil",
      "Chickpeas",
      "Tomatoes",
    ]) {
      const index = ingredients.length;
      const ingredient = await create("ingredient", {
        name,
        usuallyOnHand: index % 2 === 0,
      });
      ingredients.push(ingredient);
      const product = await create("product", {
        name: `Cedar ${name} package`,
        brandId: foodBrand.id,
        ingredientId: ingredient.id,
        categoryId: taxonomyShortcode("food"),
        price: 3 + index,
        stockTracked: true,
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 120 + index * 10, protein: 4, carbs: 20, fat: 2 },
          source: "Invented package label",
        },
      });
      foodProducts.push(product);
      await create("inventory", {
        productId: product.id,
        locationId: pantry.id,
        amount: { value: 500 + index * 100, unit: "g" },
      });
    }
    return { ingredients, foodProducts, oats, oatProducts, granola };
  }
  const { ingredients, foodProducts, oats, oatProducts, granola } =
    await seedPantry();
  const tool = await create("product", {
    name: "Cedar Cordless Drill",
    brandId: toolBrand.id,
    model: "EX-12",
    categoryId: taxonomyShortcode("tools"),
    price: 85,
    notes: "Invented tool for the maintenance story.",
  });
  const phone = await create("product", {
    name: "Cedar Test Phone",
    brandId: deviceBrand.id,
    categoryId: taxonomyShortcode("electronics"),
    price: 250,
  });
  const phoneDevice = await create("device", {
    name: "Cedar Exploration Phone",
    platform: "ios",
    productId: phone.id,
    ledgerPartyId: memberCode,
  });
  await create("deviceInstall", {
    deviceId: phoneDevice.id,
    installationId: "synthetic-household-ios",
    bundle: "release",
    automaticWork: false,
    remotePaused: true,
  });
  const macDevice = await create("device", {
    name: "Cedar Exploration Mac",
    platform: "macos",
    ledgerPartyId: memberCode,
  });
  await create("deviceInstall", {
    deviceId: macDevice.id,
    installationId: "synthetic-household-macos",
    bundle: "dev",
    automaticWork: false,
    remotePaused: true,
  });
  await create("inventory", {
    productId: tool.id,
    locationId: locations[2]!.id,
    amount: { value: 1, unit: "each" },
  });
  const clothing: CreatedEntity[] = [];
  for (const name of [
    "Cedar Cotton Field Shirt",
    "Cedar Garden Boots",
    "Cedar Wool Layer With a Particularly Long Descriptive Name for Narrow Detail Screens",
  ])
    clothing.push(
      await create("product", {
        name,
        brandId: clothingBrand.id,
        categoryId: taxonomyShortcode("apparel"),
        notes:
          "Invented wardrobe piece.\nCare instructions: air dry and store on the upper shelf.",
      }),
    );
  for (const product of clothing)
    await create("inventory", {
      productId: product.id,
      locationId: wardrobe.id,
      amount: { value: 1, unit: "each" },
      ownershipMode: "explicit",
      ownerLedgerPartyId: memberCode,
    });

  const tasks = [];
  for (let index = 0; index < 32; index += 1)
    tasks.push(
      await create("task", {
        name:
          index === 0
            ? "Cedar Inspect Drill Battery"
            : `Cedar ${faker.word.verb()} household work ${index + 1}`,
        status: (["not_started", "later", "in_progress", "done"] as const)[
          index % 4
        ],
        projectId: projects[index % projects.length]!.id,
        subjectProductId:
          index % 2 ? foodProducts[index % foodProducts.length]!.id : tool.id,
        due: { start: day(index - 8), end: null },
        trade: "other",
      }),
    );
  await create("task", {
    name: "Cedar Inspect Drill Charger",
    parentTaskId: tasks[0]!.id,
    status: "not_started",
  });

  const seedProducts: CreatedEntity[] = [];
  for (const [index, name] of ["Lettuce", "Basil", "Carrots"].entries()) {
    const plant = await create("plant", {
      name: `Cedar ${name} cultivar`,
      gardenGuideKey: (["lettuce", "basil", "carrot"] as const)[index],
      ingredientId: ingredients[([4, 5, 1] as const)[index]!]!.id,
      notes: "Invented variety for the connected garden story.",
    });
    const seeds = await create("product", {
      name: `Cedar ${name} seed packet`,
      brandId: seedBrand.id,
      growsPlantId: plant.id,
      categoryId: seedCategory.id,
      price: 4,
    });
    seedProducts.push(seeds);
    await create("inventory", {
      productId: seeds.id,
      locationId: garden.id,
      amount: { value: 1, unit: "each" },
    });
    for (const [cycle, status] of (
      ["planned", "growing", "finished"] as const
    ).entries()) {
      const sowingDate = day(
        status === "planned" ? 3 : status === "growing" ? -14 : -55,
      );
      const gardenTask = await create("task", {
        name: `Cedar Sow ${name} ${status}`,
        projectId: projects[1]!.id,
        subjectProductId: seeds.id,
        due: { start: sowingDate, end: null },
        status: status === "planned" ? "not_started" : "done",
        trade: "other",
      });
      const planting = await create("planting", {
        plantId: plant.id,
        sourceProductId: seeds.id,
        locationId: garden.id,
        taskId: gardenTask.id,
        status,
        outcome:
          status === "finished" ? (index === 2 ? "failed" : "succeeded") : null,
        quantity: "Six starts",
        plannedWindow: "Autumn",
        season:
          status === "planned"
            ? null
            : {
                start: sowingDate,
                end: status === "finished" ? day(-7) : null,
              },
      });
      await create("gardenEntry", {
        locationId: garden.id,
        plantingIds: [planting.id],
        kind: status === "finished" && index !== 2 ? "harvest" : "note",
        harvestAmount: status === "finished" && index !== 2 ? "250 g" : null,
        observedOn: status === "finished" ? day(-7) : day(-cycle * 3),
        notes:
          status === "finished" && index === 2
            ? "Crop failed after an invented dry spell."
            : status === "planned"
              ? "Bed prepared; awaiting sowing."
              : "Leaves healthy.\nWatered the bed and checked soil moisture.",
      });
    }
  }

  // Cookbook creation has no generic create command; use the import repository
  // and its provenance writer rather than inventing a second stored shape.
  const bundle = syntheticBundle("Cedar Weeknight Cookbook");
  const book = await upsertCookbook(
    db,
    upsertCookbookInput.parse({
      name: "Cedar Weeknight Cookbook",
      rawJson: bundle.cookbook,
      report: bundle.report,
      sourceLabel: "synthetic.cookbook",
      bundleManifest: bundle.manifest,
    }),
    context.actorContext,
  );
  const recipes: CreatedEntity[] = [
    await createRecipe(
      db,
      buildEntity("recipe", {
        name: "Cedar Weeknight Cookbook carrots",
        sections: [
          {
            ingredients: [
              {
                type: "ingredient",
                ingredientId: ingredients[1]!.id,
                recipeId: null,
                amounts: [{ value: 1, unit: "each" }],
              },
            ],
            instructions: [{ instruction: "Slice the carrot." }],
          },
        ],
      }),
      context.actorContext,
      { sourceType: "Book", sourceData: null, cookbookId: book.entityId },
    ),
  ];
  const savoryIngredients = ingredients.slice(1);
  for (let index = 0; index < 11; index += 1) {
    recipes.push(
      await create("recipe", {
        name:
          [
            "Breakfast oats",
            "Cedar Carrot and Lentil Pot",
            "Cedar Garden Rice Bowl",
          ][index] ?? `Cedar Weeknight Bowl ${index + 1}`,
        servings: 2,
        notes: "Invented recipe with pantry ingredients.",
        sections: [
          {
            ingredients:
              index === 0
                ? [
                    {
                      type: "ingredient" as const,
                      ingredientId: oats.id,
                      recipeId: null,
                      amounts: [{ value: 96, unit: "g" }],
                    },
                  ]
                : [0, 1].map((offset) => ({
                    type: "ingredient" as const,
                    ingredientId:
                      savoryIngredients[
                        (index - 1 + offset) % savoryIngredients.length
                      ]!.id,
                    recipeId: null,
                    amounts: [{ value: 100, unit: "g" }],
                  })),
            instructions: [
              {
                instruction:
                  index === 0
                    ? "Simmer the oats in water until creamy. Reserve half for tomorrow."
                    : "Combine the ingredients and cook until tender.",
              },
            ],
          },
        ],
      }),
    );
  }
  for (let index = 0; index < 16; index += 1) {
    const meal = await create("meal", {
      name: `Cedar ${index % 2 ? "Garden Supper" : "Pantry Lunch"} ${index + 1}`,
      date: day(index - 8),
      recipes: [
        {
          recipeId: recipes[index % recipes.length]!.id,
          scale: index % 3 === 0 ? 2 : 1,
        },
      ],
    });
    if (index < 8)
      await saveMealFood(
        db,
        saveMealFoodInput.parse({
          mealId: meal.id,
          ledgerPartyId: index % 2 ? guest.id : memberCode,
          sourceKind: "product",
          productId: foodProducts[index % foodProducts.length]!.id,
          amount: { value: 100, unit: "g" },
        }),
        context.actorContext,
      );
  }

  const breakfast = await create("meal", {
    name: "Oatmeal for two mornings",
    date: day(-1),
    mealType: "breakfast",
    recipes: [{ recipeId: recipes[1]!.id, scale: 1 }],
  });
  const nextDay = await create("meal", {
    name: "Leftover oatmeal with granola",
    date: day(0),
    mealType: "breakfast",
    mealKind: "leftovers",
  });
  const [batch] = (
    await getMealPreparations(db, {
      mealId: parseShortcodeFor("meal", breakfast.id),
    })
  ).preparations;
  assert(batch, "Missing oatmeal batch");
  await saveMealRecipePreparation(
    db,
    {
      mealRecipeId: batch.mealRecipeId,
      actualYieldGrams: 440,
      changes: [breakfast, nextDay].map(({ id }) => ({
        action: "set" as const,
        mealId: parseShortcodeFor("meal", id),
        ledgerPartyId: memberCode,
        amount: { value: 220, unit: "g" },
      })),
    },
    context.actorContext,
  );
  await saveMealFood(
    db,
    saveMealFoodInput.parse({
      mealId: nextDay.id,
      ledgerPartyId: memberCode,
      sourceKind: "ingredient",
      ingredientId: granola.id,
      amount: { value: 15, unit: "g" },
    }),
    context.actorContext,
  );
  const products = [...foodProducts, tool, phone, ...clothing, ...seedProducts];
  for (let index = 0; index < 32; index += 1) {
    const category = (["household", "tools", "apparel", "supplies"] as const)[
      index % 4
    ]!;
    const brand = await create("vendor", { name: faker.company.name() });
    const product = await create("product", {
      name: `Cedar ${faker.commerce.productName()} ${index + 1}`,
      brandId: brand.id,
      categoryId: taxonomyShortcode(category),
      price: faker.number.int({ min: 5, max: 120 }),
      model: null,
    });
    products.push(product);
    await create("inventory", {
      productId: product.id,
      locationId: locations[index % locations.length]!.id,
      amount: { value: faker.number.int({ min: 1, max: 8 }), unit: "each" },
    });
  }
  async function seedPurchases() {
    const purchases = [];
    for (let index = 0; index < 20; index += 1) {
      const vendorIndex = index % vendors.length;
      const project = projects[vendorIndex]!;
      const purchaseDate = day(index - 20);
      const purchase = await create("purchase", {
        vendorId: vendors[vendorIndex]!.id,
        vendorAccountId: (index % 2 ? visitorVendorAccounts : vendorAccounts)[
          vendorIndex
        ]!.id,
        defaultProjectId: project.id,
        spendingCategoryId: spending[vendorIndex]!.id,
        orderId: `CEDAR-DEMO-${String(index + 1).padStart(3, "0")}`,
        date: purchaseDate,
        statedTotal: 24,
        defaultTrade: "other",
      });
      purchases.push(purchase);
      for (let line = 0; line < 2; line += 1) {
        const domainProducts = [foodProducts, seedProducts, [tool], clothing][
          vendorIndex
        ]!;
        const item = index === 0 ? restock[line] : undefined;
        const product = item
          ? oatProducts[line]!
          : domainProducts[
              (Math.floor(index / vendors.length) * 2 + line) %
                domainProducts.length
            ]!;
        await create("expense", {
          name: item?.title ?? `Cedar supply line ${index + 1}.${line + 1}`,
          purchaseId: purchase.id,
          projectId: project.id,
          productId: product.id,
          productQuantity: item?.quantity ?? 1,
          cost: item?.cost ?? 12,
          date: purchaseDate,
          trade: "other",
          beneficiaries: [
            { partyId: memberCode, weight: 1 },
            { partyId: item ? otherMemberCode : guest.id, weight: 1 },
          ],
          funders: [
            { partyId: index % 2 ? otherMemberCode : memberCode, weight: 1 },
          ],
        });
      }
      await create("financialTransaction", {
        accountId: index % 2 ? cash.id : account.id,
        purchaseId: purchase.id,
        kind: "purchase",
        status: index % 3 ? "posted" : "expected",
        postedDate: index % 3 ? shiftPlainDate(purchaseDate, 1) : null,
        transactionDate: purchaseDate,
        amount: 24,
        merchant: [
          "Cedar Market",
          "Sprout Example Nursery",
          "Bench Example Tools",
          "Thread Example Outfitters",
        ][vendorIndex],
      });
    }
    return purchases;
  }
  const purchases = await seedPurchases();
  const carrier = await create("vendor", { name: "Cedar Example Parcel" });
  const carrierCode = parseShortcodeFor("vendor", carrier.id);
  await recordShipmentEvidence(
    db,
    {
      source: {
        kind: "tracking_page",
        url: "https://tracking.example/cedar-package",
        externalKey: "cedar-demo-package",
        capturedAt: new Date().toISOString(),
        content:
          "Synthetic parcel: collected, then delivered to Cedar Household.",
      },
      purchaseId: parseShortcodeFor("purchase", purchases[0]!.id),
      shipments: [
        {
          shipmentId: null,
          sourceShipmentKey: "cedar-package-one",
          distinctPackageEvidence: null,
          carrierId: carrierCode,
          carrierName: "Cedar Example Parcel",
          trackingNumber: "CEDAR-DEMO-PARCEL",
          extraTrackingNumbers: [],
          purpose: "incoming",
          observations: [
            {
              sourceEventKey: "pickup",
              kind: "carrier_possession",
              timeBasis: "stated_event",
              time: { kind: "date", value: day(-18) },
              rawStatus: "Collected from seller",
              location: "Example origin depot",
              carrierId: carrierCode,
              carrierName: "Cedar Example Parcel",
              trackingNumber: "CEDAR-DEMO-PARCEL",
            },
            {
              sourceEventKey: "delivery",
              kind: "delivered",
              timeBasis: "stated_event",
              time: { kind: "date", value: day(-15) },
              rawStatus: "Delivered",
              location: "Example destination",
              carrierId: carrierCode,
              carrierName: "Cedar Example Parcel",
              trackingNumber: "CEDAR-DEMO-PARCEL",
            },
          ],
        },
      ],
    },
    context.actorContext,
  );
  await create("expense", {
    name: "Cedar Planned Workshop Supplies",
    cost: 35,
    future: true,
    date: day(20),
    projectId: projects[2]!.id,
    trade: "other",
  });

  const memberId = (
    await pool.query<{ id: string }>(
      'SELECT id FROM "LedgerParty" WHERE shortcode = $1',
      [memberCode],
    )
  ).rows[0]!.id;
  const vendorId = (
    await pool.query<{ id: string }>(
      'SELECT id FROM "Vendor" WHERE shortcode = $1',
      [vendors[0]!.id],
    )
  ).rows[0]!.id;
  const bodyText = `Cedar Market. Order CEDAR-DEMO-001. Ordered ${day(-20)}. Total 24 USD. Pantry restock. ${restock.map((item) => `${item.quantity} x ${item.title} at USD ${item.price}`).join(". ")}. Invented receipt for development.`;
  const checksum = createHash("sha256").update(bodyText).digest("hex");
  const mailId = crypto.randomUUID();
  const contentObjectKey = orderMailContentKey(mailId, crypto.randomUUID());
  const encodedContent = await encodeOrderMailContent({
    bodyText,
    bodyHtml: null,
    snippet: null,
  });
  const contentUpload = await fetch(
    `${storage.storageOrigin}/${encodeURIComponent(storage.bucket)}/${contentObjectKey}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/gzip" },
      body: new Uint8Array(encodedContent),
    },
  );
  if (!contentUpload.ok) {
    throw new Error(
      `Household email content storage failed: ${contentUpload.status} ${await contentUpload.text()}`,
    );
  }
  const [mail] = await getDb(db)
    .insert(schema.orderMail)
    .values({
      id: mailId,
      ledgerPartyId: parseEntityId("ledgerParty", memberId),
      vendorId: parseEntityId("vendor", vendorId),
      rawChecksum: checksum,
      contentObjectKey,
      hasRetainedText: true,
      hasRetainedBody: true,
    })
    .returning();
  if (!mail) throw new Error("Household email evidence was not saved");
  await getDb(db)
    .insert(schema.orderMailEvent)
    .values({
      orderMailId: mail.id,
      event: "placed",
      orderId: "CEDAR-DEMO-001",
      amount: 24,
      currency: "USD",
      sourceKey: `classified:${checksum}:0`,
    });
  const emailId = parseEntityId("email", crypto.randomUUID());
  await appendEmailIdentity(db, {
    where: eq(schema.email.id, emailId),
    values: () => ({
      id: emailId,
      ledgerPartyId: parseEntityId("ledgerParty", memberId),
      orderMailId: mail.id,
      mailboxId: "synthetic-household-mailbox",
      messageId: "synthetic-household-order-001",
      sender: "Cedar Market <orders@example.test>",
      subject: "Cedar Market synthetic receipt",
      receivedAt: householdDateTime(day(-20), 15 * 60),
      checksum,
      classification: "uncertain",
      classificationVersion: "synthetic-household/v1",
      status: "pending",
    }),
  });

  const purchaseId = (
    await pool.query<{ id: string }>(
      'SELECT id FROM "Purchase" WHERE shortcode = $1',
      [purchases[0]!.id],
    )
  ).rows[0]!.id;
  const mappedShopOrder = await mapShopOrder({
    id: "synthetic-cedar-shop-order-001",
    source: "shopify",
    shopify_order_id: "90001",
    shopify_shop_id: "90002",
    placed_at: householdDateTime(day(-20), 15 * 60).toISOString(),
    currency: "USD",
    status: "complete",
    delivery_status: "delivered",
    seller: {
      name: "Cedar Market",
      domain: "cedar-market.example",
    },
    totals: [{ type: "total", amount: 2400 }],
    line_items: restock.map(({ title, price, quantity, cost }) => ({
      item: { title, price: price * 100 },
      quantity: { total: quantity },
      totals: [{ type: "total", amount: cost * 100 }],
    })),
  });
  await insertWithShortcode(db, "shopOrder", {
    ...mappedShopOrder.row,
    ledgerPartyId: parseEntityId("ledgerParty", memberId),
    vendorId: parseEntityId("vendor", vendorId),
    linkedPurchaseId: parseEntityId("purchase", purchaseId),
    lastSyncedAt: new Date(),
  });

  await seedHouseholdPhotos(db, context, userId, storage, clothing, readImage);
}

async function seedHouseholdPhotos(
  db: Database,
  context: KernelContext,
  userId: string,
  storage: HouseholdStorage,
  clothing: readonly CreatedEntity[],
  readImage: FixtureImageReader,
) {
  const run = await startPhotoInventoryRun(db, {
    actorUserId: testUserId(userId),
    notes:
      "Cedar Wardrobe Photo Pass — synthetic pending work; no provider dispatch.",
  });
  const failedRun = await startPhotoInventoryRun(db, {
    actorUserId: testUserId(userId),
    notes: "Cedar Failed Photo Pass — invented failure state.",
  });
  await markRunFailed(db, {
    runId: failedRun.id,
    failureCode: "agent_failed",
    detail: "Synthetic fixture failure: photo processing did not complete.",
  });
  for (const [index, label] of (
    ["shirt", "boots", "label"] as const
  ).entries()) {
    const bytes = await readImage(label);
    const key = `${storage.keyPrefix}/household/${label}.png`;
    const upload = await fetch(
      `${storage.storageOrigin}/${encodeURIComponent(storage.bucket)}/${key}`,
      {
        method: "PUT",
        headers: { "Content-Type": "image/png" },
        body: new Uint8Array(bytes),
      },
    );
    if (!upload.ok)
      throw new Error(
        `Household image storage failed: ${upload.status} ${await upload.text()}`,
      );
    const image = await createUploadedImageRecord(db, {
      key,
      filename: `synthetic-household-${label}.png`,
      contentType: "image/png",
      size: bytes.length,
      width: bytes.readUInt32BE(16),
      height: bytes.readUInt32BE(20),
      detectedContentType: "image/png",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      renderStatus: "verified",
      storageStatus: "available",
      verifiedAt: new Date(),
    });
    await attachExistingImageToEntity(
      db,
      {
        imageId: parseShortcodeFor("image", image.shortcode),
        targetId: clothing[index === 2 ? 0 : index]!.id,
        purpose: index === 2 ? "label" : "item",
      },
      context.actorContext,
    );
    await getDb(db)
      .insert(schema.photoRunImage)
      .values({
        runId: parseEntityId("run", run.id),
        imageId: parseEntityId("image", image.id),
        workKey: image.shortcode,
        position: index,
        state: "pending",
        targetFingerprint: `synthetic-household-${label}`,
      });
    // One finished description job, so the Image job list has a household row.
    if (index === 0) {
      await getDb(db)
        .update(schema.imageProcessingJob)
        .set({
          runId: parseEntityId("run", run.id),
          state: "ready",
          attempts: 1,
          completedAt: new Date(),
        })
        .where(
          and(
            eq(
              schema.imageProcessingJob.imageId,
              parseEntityId("image", image.id),
            ),
            eq(schema.imageProcessingJob.kind, "describe_image"),
          ),
        );
    }
  }
  // This retained attachment deliberately has no bytes: it exercises the
  // unavailable-photo placeholder alongside Products with no attachment at all.
  // Attach refuses bytes already verified missing, so the record is attached
  // while unverified and then marked missing, as a later verification would.
  const missing = await createUploadedImageRecord(db, {
    key: `${storage.keyPrefix}/household/missing.png`,
    filename: "synthetic-household-missing.png",
    contentType: "image/png",
    size: 100,
    storageStatus: "unverified",
    renderStatus: "unverified",
  });
  const missingImageId = parseShortcodeFor("image", missing.shortcode);
  await attachExistingImageToEntity(
    db,
    { imageId: missingImageId, targetId: clothing[2]!.id },
    context.actorContext,
  );
  await getDb(db)
    .update(schema.image)
    .set({ storageStatus: "missing" })
    .where(eq(schema.image.shortcode, missing.shortcode));
}
