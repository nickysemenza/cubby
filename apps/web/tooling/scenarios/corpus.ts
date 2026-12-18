import { groceries, gardenCrops, dishes, menu } from "./kitchen";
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
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { appendEmailIdentity } from "~/domains/purchase-money/server/repo/order-evidence";
import {
  encodeOrderMailContent,
  orderMailContentKey,
} from "~/domains/mail/server/repo/order-mail-content-storage";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { mapShopOrder } from "~/domains/shop/server/policy/order";
import { saveMealFoodInput } from "@cubby/schemas/meal";
import { outingSetInput } from "@cubby/schemas/outing-fields";
import { upsertOutingSet } from "~/domains/outing/server/repo/outing";
import { z } from "zod";
import type { Pool } from "pg";
import { drizzleSchema as schema } from "~/server/db/drizzle-schema";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { createSystemUserFixture } from "~/server/testing/repo.fixtures";
import { upsertCookbook } from "~/domains/cookbook/server/repo/cookbook";
import { createRecipe } from "~/domains/recipe/server/repo/crud";
import { oatPackages, restock } from "./breakfast";
import {
  getMealPreparations,
  saveMealRecipePreparation,
} from "~/domains/meal/server/repo/portions";
import { saveMealFood } from "~/domains/meal/server/repo/food";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import {
  attachExistingImageToEntity,
  createUploadedImageRecord,
} from "~/domains/image/server/repo/image";
import { markRunFailed } from "~/domains/run/server/repo/run-control";
import { startPhotoInventoryRun } from "~/domains/photo-import/server/repo/run/photo-run";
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
import { isTestDatabaseUrl } from "../test/test-service-config";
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

/** Only the guarded dev/native targets or a PostgreSQL test lease may seed. */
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
  if (!isTestDatabaseUrl(url.href))
    throw new Error(
      "Connected household seeding requires a guarded dev/native database or a PostgreSQL test lease",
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
      name: "Alex Morgan",
      kind: "member",
      userId: testUserId(userId),
    }));
  const memberCode = parseShortcodeFor("ledgerParty", member.shortcode);
  const guest = await create("ledgerParty", {
    name: "Rowan",
    kind: "guest",
    notes: "Visits for shared dinners and the occasional weekend.",
  });
  // User-backed member identity includes an auth row outside the entity kernel.
  const otherUserId = testUserId("synthetic-household-visiting-member");
  await getDb(db).insert(schema.user).values({
    id: otherUserId,
    name: "Jamie Chen",
    email: "visitor@household.example.test",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const otherMember = await insertWithShortcode(db, "ledgerParty", {
    name: "Jamie Chen",
    kind: "member",
    userId: otherUserId,
  });
  const otherMemberCode = parseShortcodeFor(
    "ledgerParty",
    otherMember.shortcode,
  );
  const account = await create("financialAccount", {
    name: "Everyday checking",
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
        label: "Everyday checking export",
        fingerprint: "everyday-checking-export",
        coverage: {
          account: "Everyday checking",
          from: day(-19),
          to: day(-19),
          visibility: "all",
        },
        dateKind: "posted",
        rowCountDeclared: 1,
      },
      rows: [
        {
          rowPosition: 1,
          accountDescriptor: "Everyday checking",
          statementDate: day(-19),
          providerAmount: -24,
          rawDescription: "NEIGHBORHOOD MARKET",
          providerStatus: "posted",
        },
      ],
      complete: true,
    }),
    context.actorContext,
  );
  const cash = await create("financialAccount", {
    name: "Jamie’s cash",
    ledgerPartyId: otherMemberCode,
  });
  await create("ledgerTransfer", {
    fromPartyId: guest.id,
    toPartyId: memberCode,
    amount: 3.5,
    date: day(-1),
    notes: "Rowan’s share of the oats and carrots for the weekend.",
  });
  const locations: CreatedEntity[] = [];
  for (const name of [
    "Kitchen",
    "Pantry",
    "Workshop",
    "Raised beds",
    "Wardrobe",
    "Hall closet",
  ])
    locations.push(
      await create("location", {
        name,
        parentId: BASE_HOME_SHORTCODE,
      }),
    );
  const pantry = locations[1]!;
  const garden = locations[3]!;
  const wardrobe = locations[4]!;
  await create("location", {
    name: "Upper shelf",
    parentId: pantry.id,
  });
  await create("location", {
    name: "Shoe rack",
    parentId: wardrobe.id,
  });

  const spending: CreatedEntity[] = [];
  for (const [name, emoji] of [
    ["Groceries", "🥕"],
    ["Garden", "🌱"],
    ["Maintenance", "🔧"],
    ["Clothing", null],
  ] as const)
    spending.push(await create("spendingCategory", { name, emoji }));
  const seedCategory = await create("productCategory", {
    name: "Seeds and starts",
    emoji: "🌱",
    parentId: taxonomyShortcode("supplies"),
  });
  const projects: CreatedEntity[] = [];
  for (const [index, name] of [
    "Pantry restock",
    "Plant the kitchen garden",
    "Workshop maintenance",
    "Wardrobe refresh",
    "Prepare the house for winter",
    "Host a weekend with Rowan",
    "Repair the pantry shelf",
    "Refresh the kitchen",
  ].entries())
    projects.push(
      await create("project", {
        name,
        emoji: index % 2 ? null : "🧰",
        ...(index === 1 ? { costEstimate: 120, costEstimateUpper: 160 } : {}),
        status: (
          [
            "in_progress",
            "in_progress",
            "in_progress",
            "in_progress",
            "not_started",
            "planning",
            "done",
            "planning",
          ] as const
        )[index],
        locations: [locations[([1, 3, 2, 4, 0, 0, 1, 0] as const)[index]!]!.id],
        dates: { start: day(-60 + index * 4), end: day(14 + index * 7) },
        notes: [
          "Top up breakfast staples and label the open containers.",
          "Succession sow lettuce and carrots. Keep basil close to the kitchen.",
          "Check the drill, organize fasteners and replace worn bits.",
          "Mend the field shirt and waterproof boots before the rainy season.",
          "Check smoke alarms, filters and exterior seals.",
          "Plan dinner, make up the guest bed and stock breakfast ingredients.",
          "Reattached the pantry shelf with new brackets. Paint touch-up is complete.",
          "Choose a washable wall paint and replace the under-cabinet light.",
        ][index],
      }),
    );

  for (const [name, costEstimate, estimateMode] of [
    ["Sow lettuce and carrots", 25, "included"],
    ["Add a drip line", 40, "extra"],
  ] as const) {
    await create("project", {
      name,
      parentProjectId: projects[1]!.id,
      status: "in_progress",
      locations: [garden.id],
      dates: { start: day(-7), end: day(14) },
      costEstimate,
      estimateMode,
    });
  }

  // One concert during Rowan's weekend: a venue, a billed artist and its set.
  const venue = await create("place", {
    name: "Riverside Hall",
    kind: "venue",
    city: "Portland",
    region: "OR",
  });
  const artist = await create("artist", { name: "The Quiet Tides" });
  const outing = await create("outing", {
    name: "The Quiet Tides at Riverside Hall",
    kind: "concert",
    startDate: day(-3),
    placeId: venue.id,
    projectId: projects[5]!.id,
  });
  await upsertOutingSet(
    db,
    {
      outingId: parseShortcodeFor("outing", outing.id),
      set: outingSetInput.parse({
        date: day(-3),
        artists: [{ artistId: artist.id }],
      }),
    },
    context.actorContext,
  );

  const vendors: CreatedEntity[] = [];
  const vendorAccounts: CreatedEntity[] = [];
  for (const [index, [name, website]] of (
    [
      ["Neighborhood Market", "https://neighborhood-market.example"],
      ["Greenhouse Nursery", "https://greenhouse-nursery.example"],
      ["Corner Hardware", "https://corner-hardware.example"],
      ["Fieldwork Clothing", "https://fieldwork-clothing.example"],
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
  const foodBrand = await create("vendor", { name: "Orchard Kitchen" });
  const deviceBrand = await create("vendor", { name: "Harbor Electronics" });
  async function seedPantry() {
    const ingredients = new Map<string, CreatedEntity>();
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
        name: `${flavor} oat clusters`,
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
                source: "Maple oat clusters · sample label",
              },
            }
          : {}),
      });
    }
    ingredients.set("Rolled oats", oats);
    const foodProducts = [oatProducts[0]!];
    for (const [
      name,
      label,
      price,
      weight,
      remaining,
      servingGrams,
      kcal,
      protein,
      carbs,
      fat,
      fiber,
    ] of groceries) {
      const ingredient = await create("ingredient", {
        name,
        usuallyOnHand: [
          "Carrots",
          "Red lentils",
          "Brown rice",
          "Chickpeas",
        ].includes(name),
      });
      ingredients.set(name, ingredient);
      const product = await create("product", {
        name: `${label}, ${weight} g`,
        brandId: foodBrand.id,
        ingredientId: ingredient.id,
        categoryId: taxonomyShortcode("food"),
        price,
        stockTracked: true,
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: weight, unit: "g" },
            source: "Package net weight",
          },
        ],
        labelNutrition: {
          servingGrams,
          nutrients: { kcal, protein, carbs, fat, fiber },
          source: `${label} · sample label`,
        },
      });
      foodProducts.push(product);
      await create("inventory", {
        productId: product.id,
        locationId: pantry.id,
        amount: { value: remaining, unit: "g" },
      });
    }
    return { ingredients, foodProducts, oatProducts, granola };
  }
  const { ingredients, foodProducts, oatProducts, granola } =
    await seedPantry();
  const ingredientFor = (name: string) => {
    const ingredient = ingredients.get(name);
    assert(ingredient, `Missing ingredient: ${name}`);
    return ingredient.id;
  };
  const tool = await create("product", {
    name: "12V cordless drill",
    brandId: toolBrand.id,
    model: "DR-12",
    categoryId: taxonomyShortcode("tools"),
    price: 85,
    notes: "Keep the battery charged before starting the pantry shelf repair.",
  });
  const phone = await create("product", {
    name: "Harbor S4 phone",
    brandId: deviceBrand.id,
    categoryId: taxonomyShortcode("electronics"),
    price: 250,
  });
  const phoneDevice = await create("device", {
    name: "Alex’s phone",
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
    name: "Kitchen laptop",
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
  for (const [index, name] of [
    "Cotton field shirt",
    "Garden boots",
    "Merino wool overshirt with reinforced elbow patches and inside pockets",
  ].entries())
    clothing.push(
      await create("product", {
        name,
        brandId: clothingBrand.id,
        categoryId: taxonomyShortcode("apparel"),
        price: [42, 65, 88][index],
        notes: "Care instructions: air dry and store on the upper shelf.",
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

  const taskNames = [
    "Inspect the drill battery",
    "Sow the next tray of lettuce",
    "Sort spare screws by size",
    "Patch the field shirt cuff",
    "Test the kitchen smoke alarm",
    "Plan Saturday dinner",
    "Touch up the pantry shelf paint",
    "Measure for an under-cabinet light",
    "Label the open oats canister",
    "Thin the carrot seedlings",
    "Replace the worn drill bit",
    "Waterproof the garden boots",
    "Replace the furnace filter",
    "Wash the guest bed linen",
    "Return the borrowed clamps",
    "Compare kitchen paint samples",
    "Move older cans to the front",
    "Water the basil starts",
    "Vacuum the workshop floor",
    "Sew on the loose coat button",
    "Clean the bathroom extractor grille",
    "Pick up ingredients for dinner",
    "Recycle the damaged shelf board",
    "Check the outlet beside the kettle",
    "Write the pantry shopping list",
    "Harvest lettuce before it bolts",
    "Charge the spare battery",
    "Donate the unworn winter scarf",
    "Check the door weatherstripping",
    "Make room in the hall closet",
    "Photograph the finished shelf",
    "Choose a kitchen cabinet handle",
  ];
  const tasks = [];
  for (const [index, name] of taskNames.entries())
    tasks.push(
      await create("task", {
        name,
        status:
          index % 8 === 6 || (index < 8 && index > 0)
            ? "done"
            : (["not_started", "later", "in_progress"] as const)[index % 3],
        projectId: projects[index === 0 ? 2 : index % projects.length]!.id,
        subjectProductId: [0, 10, 26].includes(index) ? tool.id : undefined,
        due: { start: day(index - 8), end: null },
        trade: "other",
      }),
    );
  await create("task", {
    name: "Check the drill charger cable",
    parentTaskId: tasks[0]!.id,
    status: "not_started",
  });

  const seedProducts: CreatedEntity[] = [];
  for (const [index, crop] of gardenCrops.entries()) {
    const plant = await create("plant", {
      name: crop.name,
      gardenGuideKey: crop.crop,
      ingredientId: ingredientFor(crop.ingredient),
      notes: crop.note,
    });
    const seeds = await create("product", {
      name: `${crop.name} ${crop.crop} seeds`,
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
        name: `Sow ${crop.name} ${crop.crop} in the ${["new row", "middle row", "first row"][cycle]}`,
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
        quantity: crop.quantity,
        plannedWindow: "After the last frost",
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
        harvestAmount: status === "finished" ? crop.harvest : null,
        observedOn: status === "finished" ? day(-7) : day(-cycle * 3),
        notes:
          status === "finished" && index === 2
            ? "The seedlings dried out while we were away. Check the drip line before resowing."
            : status === "planned"
              ? "Loosened the soil and marked the next row."
              : crop.observation,
      });
    }
  }

  // Cookbook creation has no generic create command; use the import repository
  // and its provenance writer rather than inventing a second stored shape.
  const bundle = syntheticBundle("Weeknights at Home");
  const book = await upsertCookbook(
    db,
    upsertCookbookInput.parse({
      name: "Weeknights at Home",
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
        name: "Steamed carrot coins",
        sections: [
          {
            ingredients: [
              {
                type: "ingredient",
                ingredientId: ingredientFor("Carrots"),
                recipeId: null,
                amounts: [{ value: 240, unit: "g" }],
              },
            ],
            instructions: [
              {
                instruction:
                  "Cut the carrots into coins and steam until just tender.",
              },
            ],
          },
        ],
      }),
      context.actorContext,
      { sourceType: "Book", sourceData: null, cookbookId: book.entityId },
    ),
  ];
  for (const dish of dishes) {
    recipes.push(
      await create("recipe", {
        name: dish.name,
        servings: 2,
        sections: [
          {
            ingredients: Object.entries(dish.grams).map(([name, value]) => ({
              type: "ingredient" as const,
              ingredientId: ingredientFor(name),
              recipeId: null,
              amounts: [{ value, unit: "g" }],
            })),
            instructions: [{ instruction: dish.instruction }],
          },
        ],
      }),
    );
  }
  for (const [index, [name, mealType, recipeIndex]] of menu.entries()) {
    const meal = await create("meal", {
      name,
      mealType,
      date: day(index - 8),
      recipes: [
        {
          recipeId: recipes[recipeIndex]!.id,
          scale: index === 1 || index === 5 ? 2 : 1,
        },
      ],
    });
    if (index < 8)
      await saveMealFood(
        db,
        saveMealFoodInput.parse({
          mealId: meal.id,
          ledgerPartyId: index === 5 ? guest.id : memberCode,
          sourceKind: "product",
          productId: foodProducts[[6, 7, 4, 5, 1, 7, 4, 6][index]!]!.id,
          amount: { value: [65, 100, 45, 4, 55, 95, 35, 80][index], unit: "g" },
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
  const hardwareProducts: CreatedEntity[] = [];
  const gardenProducts = [...seedProducts];
  const wardrobeProducts = [...clothing];
  async function seedSupplies() {
    const householdSupplies = [
      ["Glass food containers, set of three", "household", 0, 24],
      ["Beeswax food wraps", "household", 0, 12],
      ["Cotton tea towels, pair", "household", 0, 10],
      ["Stainless steel measuring cups", "household", 0, 18],
      ["Bamboo cutting board", "household", 0, 22],
      ["Dish brush with replacement head", "household", 0, 8],
      ["Dish soap refill, 1 L", "household", 1, 7],
      ["Lidded flour storage jar", "household", 1, 14],
      ["Adjustable wrench", "tools", 2, 16],
      ["Combination screwdriver", "tools", 2, 14],
      ["Wood drill bits, set of six", "tools", 2, 19],
      ["Measuring tape, 5 m", "tools", 2, 12],
      ["Steel shelf brackets, pair", "supplies", 2, 16],
      ["Wood screws, box of fifty", "supplies", 2, 6],
      ["Fine sanding sheets", "supplies", 2, 5],
      ["Painter’s masking tape", "supplies", 2, 7],
      ["Hand trowel", "tools", 3, 15],
      ["Pruning snips", "tools", 3, 18],
      ["Plant labels, pack of twenty", "supplies", 3, 6],
      ["Peat-free seed compost, 10 L", "supplies", 3, 9],
      ["Watering can, 5 L", "household", 3, 20],
      ["Garden twine", "supplies", 3, 4],
      ["Wool hiking socks", "apparel", 4, 14],
      ["Cotton everyday T-shirt", "apparel", 4, 18],
      ["Canvas work apron", "apparel", 4, 28],
      ["Knitted winter scarf", "apparel", 4, 24],
      ["Wooden clothes hangers, set of six", "household", 4, 16],
      ["Clothes repair kit", "supplies", 4, 9],
      ["Rechargeable AA batteries, pack of four", "household", 5, 18],
      ["LED light bulb, warm white", "household", 5, 5],
      ["Furnace filter, 16 × 20 in", "supplies", 5, 15],
      ["Door weatherstrip, 3 m", "supplies", 5, 11],
    ] as const;
    for (const [
      index,
      [name, category, locationIndex, price],
    ] of householdSupplies.entries()) {
      const brandId = [
        foodBrand,
        foodBrand,
        toolBrand,
        seedBrand,
        clothingBrand,
        toolBrand,
      ][locationIndex]!.id;
      const product = await create("product", {
        name,
        brandId,
        categoryId: taxonomyShortcode(category),
        price,
        model: null,
      });
      if (locationIndex === 2 || locationIndex === 5)
        hardwareProducts.push(product);
      if (locationIndex === 3) gardenProducts.push(product);
      if (locationIndex === 4) wardrobeProducts.push(product);
      await create("inventory", {
        productId: product.id,
        locationId: locations[locationIndex]!.id,
        amount: { value: index % 7 === 0 ? 2 : 1, unit: "each" },
      });
    }
  }
  await seedSupplies();
  async function seedPurchases() {
    const products = await getDb(db)
      .select({
        code: schema.product.shortcode,
        name: schema.product.name,
        price: schema.product.price,
      })
      .from(schema.product);
    const catalogByCode = new Map<string, (typeof products)[number]>(
      products.map((p) => [p.code, p]),
    );
    const purchases = [];
    for (let index = 0; index < 20; index += 1) {
      const vendorIndex = index % vendors.length;
      const project = projects[vendorIndex]!;
      const purchaseDate = day(index - 20);
      const domainProducts = [
        foodProducts,
        gardenProducts,
        hardwareProducts,
        wardrobeProducts,
      ][vendorIndex]!;
      const receiptLines = [];
      for (let line = 0; line < 2; line += 1) {
        const item = index === 0 ? restock[line] : undefined;
        const productIndex =
          (Math.floor(index / vendors.length) * 2 + line) %
          domainProducts.length;
        const product = item
          ? oatProducts[line]!
          : domainProducts[productIndex]!;
        const catalog = catalogByCode.get(product.id);
        assert(catalog?.price != null, "Receipt product needs a price");
        const quantity = item?.quantity ?? 1;
        receiptLines.push({
          product,
          name: item?.title ?? catalog.name,
          quantity,
          cost: item?.cost ?? catalog.price * quantity,
        });
      }
      const receiptTotal = receiptLines.reduce(
        (sum, line) => sum + line.cost,
        0,
      );
      const purchase = await create("purchase", {
        vendorId: vendors[vendorIndex]!.id,
        vendorAccountId: (index % 2 ? visitorVendorAccounts : vendorAccounts)[
          vendorIndex
        ]!.id,
        defaultProjectId: project.id,
        spendingCategoryId: spending[vendorIndex]!.id,
        orderId: `ORDER-${String(index + 1).padStart(3, "0")}`,
        date: purchaseDate,
        statedTotal: receiptTotal,
        defaultTrade: "other",
      });
      purchases.push(purchase);
      for (const item of receiptLines) {
        await create("expense", {
          name: item.name,
          purchaseId: purchase.id,
          projectId: project.id,
          productId: item.product.id,
          productQuantity: item.quantity,
          cost: item.cost,
          date: purchaseDate,
          trade: "other",
          beneficiaries: [
            { partyId: memberCode, weight: 1 },
            { partyId: index === 16 ? guest.id : otherMemberCode, weight: 1 },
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
        status: index < 18 ? "posted" : "expected",
        postedDate: index < 18 ? shiftPlainDate(purchaseDate, 1) : null,
        transactionDate: purchaseDate,
        amount: receiptTotal,
        merchant: [
          "Neighborhood Market",
          "Greenhouse Nursery",
          "Corner Hardware",
          "Fieldwork Clothing",
        ][vendorIndex],
      });
    }
    return purchases;
  }
  const purchases = await seedPurchases();
  const carrier = await create("vendor", { name: "Parcel Post" });
  const carrierCode = parseShortcodeFor("vendor", carrier.id);
  await recordShipmentEvidence(
    db,
    {
      source: {
        kind: "tracking_page",
        url: "https://tracking.example/pantry-restock",
        externalKey: "pantry-restock-parcel",
        capturedAt: new Date().toISOString(),
        content:
          "Pantry restock collected from the market and delivered to the front door.",
      },
      purchaseId: parseShortcodeFor("purchase", purchases[0]!.id),
      shipments: [
        {
          shipmentId: null,
          sourceShipmentKey: "pantry-restock-one",
          distinctPackageEvidence: null,
          carrierId: carrierCode,
          carrierName: "Parcel Post",
          trackingNumber: "ORDER-PARCEL",
          extraTrackingNumbers: [],
          purpose: "incoming",
          observations: [
            {
              sourceEventKey: "pickup",
              kind: "carrier_possession",
              timeBasis: "stated_event",
              time: { kind: "date", value: day(-18) },
              rawStatus: "Collected from seller",
              location: "Regional sorting depot",
              carrierId: carrierCode,
              carrierName: "Parcel Post",
              trackingNumber: "ORDER-PARCEL",
            },
            {
              sourceEventKey: "delivery",
              kind: "delivered",
              timeBasis: "stated_event",
              time: { kind: "date", value: day(-15) },
              rawStatus: "Delivered",
              location: "Front door",
              carrierId: carrierCode,
              carrierName: "Parcel Post",
              trackingNumber: "ORDER-PARCEL",
            },
          ],
        },
      ],
    },
    context.actorContext,
  );
  await create("expense", {
    name: "Replacement shelf brackets and screws",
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
  const bodyText = `Neighborhood Market. Order ORDER-001. Ordered ${day(-20)}. Total 24 USD. Pantry restock. ${restock.map((item) => `${item.quantity} x ${item.title} at USD ${item.price}`).join(". ")}. Thanks for shopping with us.`;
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
      orderId: "ORDER-001",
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
      sender: "Neighborhood Market <orders@example.test>",
      subject: "Your pantry order is confirmed",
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
    id: "synthetic-shop-order-001",
    source: "shopify",
    shopify_order_id: "90001",
    shopify_shop_id: "90002",
    placed_at: householdDateTime(day(-20), 15 * 60).toISOString(),
    currency: "USD",
    status: "complete",
    delivery_status: "delivered",
    seller: {
      name: "Neighborhood Market",
      domain: "neighborhood-market.example",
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

  await create("wishlistItem", {
    productId: clothing[0]!.id,
    ledgerPartyId: memberCode,
    tags: ["outerwear", "fall"],
    note: "Medium, olive colorway for fall.",
  });
  await create("wishlistItem", {
    productId: clothing[1]!.id,
    ledgerPartyId: otherMemberCode,
    tags: ["outerwear", "gift"],
    note: "Birthday idea — check waterproof lining.",
  });
  await create("wishlistItem", {
    productId: clothing[2]!.id,
    ledgerPartyId: memberCode,
    tags: ["sale"],
    note: "Picked up during the weekend sale.",
    boughtAt: householdDateTime(day(-5), 14 * 60),
  });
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
    notes: "Wardrobe photos awaiting review.",
  });
  const failedRun = await startPhotoInventoryRun(db, {
    actorUserId: testUserId(userId),
    notes: "Wardrobe labels — photo processing failed.",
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
