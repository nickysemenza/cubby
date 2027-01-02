import { groceries, gardenCrops, dishes, menu } from "./kitchen";
import { resolveDatabaseRuntime } from "~/server/db/database-runtime";
import { getCoordinatorHostEnv, withCfEnv } from "~/server/cf-env";
import { parseBackgroundJobMessage } from "~/server/worker/background-jobs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { systemActor } from "@cubby/schemas/context";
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
import {
  saveWardrobeLookInput,
  setProductFitInput,
} from "@cubby/schemas/wardrobe";
import {
  saveWardrobeLook,
  setWardrobeProductFit,
} from "~/domains/inventory/server/repo/wardrobe-write";
import { upsertOutingSet } from "~/domains/outing/server/repo/outing";
import { z } from "zod";
import type { Pool } from "pg";
import { drizzleSchema as schema } from "~/server/db/drizzle-schema";
import type { Database } from "~/server/db";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import { getDb } from "~/server/db/helpers/core";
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
import { IMAGE_DESCRIPTION_PROCESSOR_REVISION } from "~/domains/image-processing/server/repo/processor-policy";
import { markRunFailed } from "~/domains/run/server/repo/run-control";
import { startPhotoInventoryRun } from "~/domains/photo-import/server/repo/run/photo-run";
import { attachProductComponents } from "~/domains/product/server/repo/product-components";
import { bindShortcodeResolver } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { seedBaseWorld, BASE_HOME_SHORTCODE } from "../factories/base-world";
import {
  buildEntity,
  type CreatableEntity,
  type EntityOverrides,
} from "../factories/build";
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
  createFixtureWithContext,
  type CreatedEntity,
  type KernelContext,
} from "./context";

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
type HouseholdStorage = z.infer<typeof storageOptions>;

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
    url.pathname = "/postgres";
    assertSimulatorAdminUrl(url.href);
    return;
  }
  if (!isTestDatabaseUrl(url.href))
    throw new Error(
      "Connected household seeding requires a guarded dev/native database or a PostgreSQL test lease",
    );
}

const SEED_CONCURRENCY = 8;
const NON_MONEY_OVERLAP_CONCURRENCY = 6;
const MONEY_CONCURRENCY = 2;

const SETTLED_DERIVED_JOB_KINDS = new Set([
  "derived_drain",
  "derived_snapshot",
  "derived_target_sweep",
  "derived_catch_up",
  "derived_quality",
  "derived_conversions",
]);

type BufferedQueueMessage = {
  body: unknown;
  delaySeconds?: number;
};

type QueueLike = {
  send?: (body: unknown, options?: { delaySeconds?: number }) => Promise<void>;
  sendBatch?: (messages: Iterable<BufferedQueueMessage>) => Promise<void>;
};

async function settleFixtureWrites(writes: readonly Promise<unknown>[]) {
  const results = await Promise.allSettled(writes);
  const errors = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(
      errors,
      "Multiple household fixture writes failed",
    );
}

const runTasks = <R>(
  tasks: readonly (() => Promise<R>)[],
  limit = SEED_CONCURRENCY,
) => mapConcurrently(tasks, limit, (task) => task());

/**
 * Buffer `BACKGROUND_QUEUE` messages during seeding and the final derived
 * frontier drain so the dev Worker does not run 100+ redundant mid-seed
 * `derived_drain` invocations against the same database. After the frontier
 * settles, drop already-settled derived refresh messages and forward unique
 * remaining provider/background messages.
 */
async function withBufferedBackgroundQueue<T>(
  run: () => Promise<T>,
): Promise<T> {
  const hostEnv = getCoordinatorHostEnv();
  const realQueue = hostEnv?.BACKGROUND_QUEUE as QueueLike | undefined;
  if (!hostEnv || !realQueue) return run();

  const buffered: BufferedQueueMessage[] = [];
  const bufferingQueue: QueueLike = {
    send: async (body, options) => {
      buffered.push({
        body,
        ...(options?.delaySeconds !== undefined
          ? { delaySeconds: options.delaySeconds }
          : {}),
      });
    },
    sendBatch: async (messages) => {
      for (const message of messages) buffered.push(message);
    },
  };
  const proxiedEnv = new Proxy(hostEnv, {
    get(target, prop) {
      if (prop === "BACKGROUND_QUEUE") return bufferingQueue;
      return Reflect.get(target, prop, target);
    },
  });

  const result = await withCfEnv(proxiedEnv, run);

  const seen = new Set<string>();
  const toForward: BufferedQueueMessage[] = [];
  for (const message of buffered) {
    const parsed = parseBackgroundJobMessage(message.body);
    if (parsed && SETTLED_DERIVED_JOB_KINDS.has(parsed.kind)) continue;
    const key = JSON.stringify([message.body, message.delaySeconds ?? 0]);
    if (seen.has(key)) continue;
    seen.add(key);
    toForward.push(message);
  }
  if (toForward.length > 0) {
    if (typeof realQueue.sendBatch === "function") {
      for (let offset = 0; offset < toForward.length; offset += 100) {
        await realQueue.sendBatch(toForward.slice(offset, offset + 100));
      }
    } else if (typeof realQueue.send === "function") {
      for (const message of toForward) {
        await realQueue.send(
          message.body,
          message.delaySeconds !== undefined
            ? { delaySeconds: message.delaySeconds }
            : undefined,
        );
      }
    }
  }
  return result;
}

/** New declared tables must have actual rows; read-only external catalogs report
 * their owning runtime rather than pretending to create a database record. */
async function readHouseholdCoverage(
  pool: Pool,
): Promise<z.infer<typeof coverageRow>[]> {
  const dbEntities: {
    entity: (typeof entitySchema.options)[number];
    table: string;
    softDelete: boolean;
  }[] = [];
  for (const entity of entitySchema.options) {
    const declaration = entityManifest[entity];
    if (declaration.dbTable) {
      dbEntities.push({
        entity,
        table: declaration.dbTable,
        softDelete: declaration.softDelete,
      });
    }
  }

  const counts = new Map<(typeof entitySchema.options)[number], number>();
  if (dbEntities.length > 0) {
    // Table identifiers come only from the generated manifest, never caller input.
    const unionQuery = dbEntities
      .map(
        ({ table, softDelete }, index) =>
          `SELECT ${index}::int AS idx, count(*)::int AS count FROM "${table.replaceAll('"', '""')}"${softDelete ? ' WHERE "deletedAt" IS NULL' : ""}`,
      )
      .join(" UNION ALL ");
    const result = await pool.query<{ idx: number; count: number }>(unionQuery);
    for (const row of result.rows) {
      const entry = dbEntities[row.idx];
      if (entry) counts.set(entry.entity, row.count);
    }
  }

  return entitySchema.options.map((entity) => {
    const declaration = entityManifest[entity];
    if (!declaration.dbTable) {
      return coverageRow.parse({
        entity,
        count: 0,
        status: entity === "usda-food" ? "external" : "missing",
        reason:
          entity === "usda-food"
            ? "Synthetic USDA release is seeded by the dev/E2E Worker, not PostgreSQL."
            : "No household seed case for this declared external entity.",
      });
    }
    const count = counts.get(entity) ?? 0;
    return coverageRow.parse({
      entity,
      count,
      status: count ? "seeded" : "missing",
      reason: count ? null : "No household seed case for this declared entity.",
    });
  });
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
  if (!["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname))
    throw new Error("Household image storage must use a local test/dev origin");
  const scenarioDb = buildScenarioDatabase(pool);
  const now = new Date();
  await getDb(scenarioDb)
    .insert(schema.user)
    .values({
      id: systemActor().userId,
      name: "System",
      email: "system@example.test",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();
  await pool.query(
    "CREATE TABLE IF NOT EXISTS cubby_household_fixture (version integer PRIMARY KEY, state text NOT NULL)",
  );
  const marker = await pool.query<{ version: number; state: string }>(
    "SELECT version, state FROM cubby_household_fixture",
  );
  if (marker.rows.length) {
    if (
      marker.rows.length === 1 &&
      marker.rows[0]?.version === LOCAL_FIXTURE_VERSION &&
      marker.rows[0].state === "complete"
    )
      return;
    throw new Error(
      "Partial or outdated synthetic household; reset the ephemeral database before reseeding",
    );
  }
  await pool.query(
    "INSERT INTO cubby_household_fixture VALUES ($1, 'seeding')",
    [LOCAL_FIXTURE_VERSION],
  );
  try {
    await withBufferedBackgroundQueue(async () => {
      const derivedRefreshModule = import("~/server/testing/derived-refresh");
      await seedConnectedHousehold(pool, userId, options, readImage);
      const { drainDerivedRefreshFrontier } = await derivedRefreshModule;
      // Settle static search through its real Job; provider work stays queued for the Worker.
      await drainDerivedRefreshFrontier(scenarioDb);
    });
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
      [LOCAL_FIXTURE_VERSION],
    );
  } catch (error) {
    // The initial seeding marker already refuses retries. Preserve the original
    // domain/storage failure if recording the failed state also loses its connection.
    await pool
      .query(
        "UPDATE cubby_household_fixture SET state = 'failed' WHERE version = $1",
        [LOCAL_FIXTURE_VERSION],
      )
      .catch(() => {});
    throw error;
  }
}

const LOCATION_NAMES = [
  "Kitchen",
  "Pantry",
  "Workshop",
  "Raised beds",
  "Wardrobe",
  "Hall closet",
] as const;

const SPENDING_CATEGORIES = [
  ["Groceries", "🥕"],
  ["Garden", "🌱"],
  ["Maintenance", "🔧"],
  ["Clothing", null],
] as const;

const PROJECT_SPECS = [
  {
    name: "Pantry restock",
    status: "in_progress",
    locationIndex: 1,
    notes: "Top up breakfast staples and label the open containers.",
  },
  {
    name: "Plant the kitchen garden",
    status: "in_progress",
    locationIndex: 3,
    costEstimate: 120,
    costEstimateUpper: 160,
    notes:
      "Succession sow lettuce and carrots. Keep basil close to the kitchen.",
  },
  {
    name: "Workshop maintenance",
    status: "in_progress",
    locationIndex: 2,
    notes: "Check the drill, organize fasteners and replace worn bits.",
  },
  {
    name: "Wardrobe refresh",
    status: "in_progress",
    locationIndex: 4,
    notes: "Mend the field shirt and waterproof boots before the rainy season.",
  },
  {
    name: "Prepare the house for winter",
    status: "not_started",
    locationIndex: 0,
    notes: "Check smoke alarms, filters and exterior seals.",
  },
  {
    name: "Host a weekend with Rowan",
    status: "planning",
    locationIndex: 0,
    notes:
      "Plan dinner, make up the guest bed and stock breakfast ingredients.",
  },
  {
    name: "Repair the pantry shelf",
    status: "done",
    locationIndex: 1,
    notes:
      "Reattached the pantry shelf with new brackets. Paint touch-up is complete.",
  },
  {
    name: "Refresh the kitchen",
    status: "planning",
    locationIndex: 0,
    notes: "Choose a washable wall paint and replace the under-cabinet light.",
  },
] as const;

const CORE_VENDORS = [
  ["Neighborhood Market", "https://neighborhood-market.example"],
  ["Greenhouse Nursery", "https://greenhouse-nursery.example"],
  ["Corner Hardware", "https://corner-hardware.example"],
  ["Fieldwork Clothing", "https://fieldwork-clothing.example"],
] as const;

const CLOTHING_ITEMS = [
  {
    name: "Cotton field shirt",
    price: 42,
    garmentType: "Shirt",
    color: "Olive",
    colorFamily: "Green",
    size: "M",
    fit: "Regular",
  },
  {
    name: "Garden boots",
    price: 65,
    garmentType: "Boot",
    color: "Black",
    colorFamily: "Black",
    size: "9",
  },
  {
    name: "Merino wool overshirt with reinforced elbow patches and inside pockets",
    price: 88,
    garmentType: "Shirt",
    color: "Navy",
    colorFamily: "Navy",
    size: "L",
    fit: "Relaxed",
  },
] as const;

const TASK_NAMES = [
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
] as const;

const HOUSEHOLD_SUPPLIES = [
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

const GARDEN_CYCLES = ["planned", "growing", "finished"] as const;
const GRANOLA_FLAVORS = ["Maple", "Cinnamon", "Almond", "Vanilla"] as const;
const ON_HAND_GROCERIES = new Set([
  "Carrots",
  "Red lentils",
  "Brown rice",
  "Chickpeas",
]);

type PrepareCreate = <E extends CreatableEntity>(
  entity: E,
  overrides?: EntityOverrides<E>,
) => () => Promise<CreatedEntity>;

function makePreparer(context: KernelContext): PrepareCreate {
  return <E extends CreatableEntity>(
    entity: E,
    overrides: EntityOverrides<E> = {},
  ) => {
    const input = buildEntity(entity, overrides);
    return () => createFixtureWithContext(context, entity, input);
  };
}

async function seedConnectedHousehold(
  pool: Pool,
  userId: string,
  storage: HouseholdStorage,
  readImage: FixtureImageReader,
) {
  const referenceDate = storage.referenceDate ?? householdLocalDate();
  const day = (offset: number) => shiftPlainDate(referenceDate, offset);
  const db = buildScenarioDatabase(pool);
  const context = buildKernelContext(db, testUserId(userId));
  const prepare = makePreparer(context);

  await seedBaseWorld(resolveDatabaseRuntime(db).client);

  // Layer 0: identity rows, bank statement import, and cookbook provenance.
  const otherUserId = testUserId("synthetic-household-visiting-member");
  const guestTask = prepare("ledgerParty", {
    name: "Rowan",
    kind: "guest",
    notes: "Visits for shared dinners and the occasional weekend.",
  });
  const bundle = syntheticBundle("Weeknights at Home");
  const [member, guest, otherMember, , book] = await Promise.all([
    pool
      .query<{ shortcode: string }>(
        'SELECT shortcode FROM "LedgerParty" WHERE "userId" = $1 AND kind = \'member\' AND "deletedAt" IS NULL LIMIT 1',
        [userId],
      )
      .then(
        (existing) =>
          existing.rows[0] ??
          insertWithShortcode(db, "ledgerParty", {
            name: "Alex Morgan",
            kind: "member",
            userId: testUserId(userId),
          }),
      ),
    guestTask(),
    // User-backed member identity includes an auth row outside the entity kernel.
    getDb(db)
      .insert(schema.user)
      .values({
        id: otherUserId,
        name: "Jamie Chen",
        email: "visitor@household.example.test",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .then(() =>
        insertWithShortcode(db, "ledgerParty", {
          name: "Jamie Chen",
          kind: "member",
          userId: otherUserId,
        }),
      ),
    recordSourceTransactionRecords(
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
    ),
    // Cookbook creation has no generic create command; use the import repository
    // and its provenance writer rather than inventing a second stored shape.
    upsertCookbook(
      db,
      upsertCookbookInput.parse({
        name: "Weeknights at Home",
        rawJson: bundle.cookbook,
        report: bundle.report,
        sourceLabel: "synthetic.cookbook",
        bundleManifest: bundle.manifest,
      }),
      context.actorContext,
    ),
  ]);
  const memberCode = parseShortcodeFor("ledgerParty", member.shortcode);
  const otherMemberCode = parseShortcodeFor(
    "ledgerParty",
    otherMember.shortcode,
  );

  // Layer 1: top-level independent entities.
  const uniqueOatBrands = [...new Set(oatPackages.map((item) => item.brand))];
  const layer1Tasks: (() => Promise<CreatedEntity>)[] = [
    prepare("financialAccount", {
      name: "Everyday checking",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: memberCode,
    }),
    prepare("financialAccount", {
      name: "Jamie’s cash",
      ledgerPartyId: otherMemberCode,
    }),
    prepare("ledgerTransfer", {
      fromPartyId: guest.id,
      toPartyId: memberCode,
      amount: 3.5,
      date: day(-1),
      notes: "Rowan’s share of the oats and carrots for the weekend.",
    }),
    ...LOCATION_NAMES.map((name) =>
      prepare("location", { name, parentId: BASE_HOME_SHORTCODE }),
    ),
    ...SPENDING_CATEGORIES.map(([name, emoji]) =>
      prepare("spendingCategory", { name, emoji }),
    ),
    prepare("productCategory", {
      name: "Seeds and starts",
      emoji: "🌱",
      parentId: taxonomyShortcode("supplies"),
    }),
    prepare("place", {
      name: "Riverside Hall",
      kind: "venue",
      city: "Portland",
      region: "OR",
    }),
    prepare("artist", { name: "The Quiet Tides" }),
    prepare("vendor", { name: "Orchard Kitchen" }),
    prepare("vendor", { name: "Harbor Electronics" }),
    prepare("vendor", { name: "Parcel Post" }),
    ...uniqueOatBrands.map((name) => prepare("vendor", { name })),
    prepare("ingredient", { name: "Rolled oats", usuallyOnHand: true }),
    prepare("ingredient", { name: "Crunchy granola" }),
    ...groceries.map(([name]) =>
      prepare("ingredient", {
        name,
        usuallyOnHand: ON_HAND_GROCERIES.has(name),
      }),
    ),
    prepare("device", {
      name: "Kitchen laptop",
      platform: "macos",
      ledgerPartyId: memberCode,
    }),
  ];
  const layer1 = await runTasks(layer1Tasks);
  let cursor = 0;
  const account = layer1[cursor++]!;
  const cash = layer1[cursor++]!;
  cursor += 1; // ledgerTransfer
  const locations = layer1.slice(cursor, cursor + LOCATION_NAMES.length);
  cursor += LOCATION_NAMES.length;
  const spending = layer1.slice(cursor, cursor + SPENDING_CATEGORIES.length);
  cursor += SPENDING_CATEGORIES.length;
  const seedCategory = layer1[cursor++]!;
  const venue = layer1[cursor++]!;
  const artist = layer1[cursor++]!;
  const foodBrand = layer1[cursor++]!;
  const deviceBrand = layer1[cursor++]!;
  const carrier = layer1[cursor++]!;
  const oatBrandEntities = layer1.slice(
    cursor,
    cursor + uniqueOatBrands.length,
  );
  cursor += uniqueOatBrands.length;
  const oats = layer1[cursor++]!;
  const granola = layer1[cursor++]!;
  const groceryIngredients = layer1.slice(cursor, cursor + groceries.length);
  cursor += groceries.length;
  const macDevice = layer1[cursor]!;

  const pantry = locations[1]!;
  const garden = locations[3]!;
  const wardrobe = locations[4]!;
  const oatBrandIdByName = new Map(
    uniqueOatBrands.map((name, i) => [name, oatBrandEntities[i]!.id]),
  );
  const ingredients = new Map<string, CreatedEntity>([
    ["Rolled oats", oats],
    ...groceries.map(([name], i) => [name, groceryIngredients[i]!] as const),
  ]);
  const ingredientFor = (name: string) => {
    const ingredient = ingredients.get(name);
    assert(ingredient, `Missing ingredient: ${name}`);
    return ingredient.id;
  };

  // Layer 2: sub-locations, top-level projects, core vendors, pantry products,
  // phone product, laptop install, plants, and recipes.
  const cookbookRecipeInput = buildEntity("recipe", {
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
  });
  const layer2Tasks: (() => Promise<CreatedEntity>)[] = [
    prepare("location", { name: "Upper shelf", parentId: pantry.id }),
    prepare("location", { name: "Shoe rack", parentId: wardrobe.id }),
    ...PROJECT_SPECS.map((spec, index) =>
      prepare("project", {
        name: spec.name,
        emoji: index % 2 ? null : "🧰",
        ...("costEstimate" in spec
          ? {
              costEstimate: spec.costEstimate,
              costEstimateUpper: spec.costEstimateUpper,
            }
          : {}),
        status: spec.status,
        locations: [locations[spec.locationIndex]!.id],
        dates: { start: day(-60 + index * 4), end: day(14 + index * 7) },
        notes: spec.notes,
      }),
    ),
    ...CORE_VENDORS.map(([name, website], index) =>
      prepare("vendor", {
        name,
        website,
        defaultSpendingCategoryId: spending[index]!.id,
      }),
    ),
    ...oatPackages.map((item) =>
      prepare("product", {
        name: item.name,
        brandId: oatBrandIdByName.get(item.brand)!,
        ingredientId: oats.id,
        categoryId: taxonomyShortcode("food"),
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
      }),
    ),
    ...GRANOLA_FLAVORS.map((flavor) =>
      prepare("product", {
        name: `${flavor} oat clusters`,
        brandId: foodBrand.id,
        ingredientId: granola.id,
        categoryId: taxonomyShortcode("food"),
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
      }),
    ),
    ...groceries.map(
      ([
        name,
        label,
        _price,
        weight,
        _remaining,
        servingGrams,
        kcal,
        protein,
        carbs,
        fat,
        fiber,
      ]) =>
        prepare("product", {
          name: `${label}, ${weight} g`,
          brandId: foodBrand.id,
          ingredientId: ingredientFor(name),
          categoryId: taxonomyShortcode("food"),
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
        }),
    ),
    prepare("product", {
      name: "Harbor S4 phone",
      brandId: deviceBrand.id,
      categoryId: taxonomyShortcode("electronics"),
    }),
    prepare("deviceInstall", {
      deviceId: macDevice.id,
      installationId: "synthetic-household-macos",
      bundle: "dev",
      automaticWork: false,
      remotePaused: true,
    }),
    ...gardenCrops.map((crop) =>
      prepare("plant", {
        name: crop.name,
        gardenGuideKey: crop.crop,
        ingredientId: ingredientFor(crop.ingredient),
        notes: crop.note,
      }),
    ),
    () =>
      createRecipe(db, cookbookRecipeInput, context.actorContext, {
        sourceType: "Book",
        sourceData: null,
        cookbookId: book.entityId,
      }),
    ...dishes.map((dish) =>
      prepare("recipe", {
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
    ),
  ];
  const layer2 = await runTasks(layer2Tasks);
  cursor = 2; // sub-locations
  const projects = layer2.slice(cursor, cursor + PROJECT_SPECS.length);
  cursor += PROJECT_SPECS.length;
  const vendors = layer2.slice(cursor, cursor + CORE_VENDORS.length);
  cursor += CORE_VENDORS.length;
  const oatProducts = layer2.slice(cursor, cursor + oatPackages.length);
  cursor += oatPackages.length;
  const granolaProducts = layer2.slice(cursor, cursor + GRANOLA_FLAVORS.length);
  cursor += GRANOLA_FLAVORS.length;
  const groceryProducts = layer2.slice(cursor, cursor + groceries.length);
  cursor += groceries.length;
  const phone = layer2[cursor++]!;
  cursor += 1; // macDevice install
  const plants = layer2.slice(cursor, cursor + gardenCrops.length);
  cursor += gardenCrops.length;
  const recipes = layer2.slice(cursor, cursor + 1 + dishes.length);

  // Brand and seller roles share the same Vendor identity.
  const [, seedBrand, toolBrand, clothingBrand] = vendors;
  assert(seedBrand, "Exploration nursery fixture is missing");
  assert(toolBrand, "Exploration tool supplier fixture is missing");
  assert(clothingBrand, "Exploration clothing supplier fixture is missing");
  const foodProducts = [oatProducts[0]!, ...groceryProducts];
  const supplyBrandIds = [
    foodBrand.id,
    foodBrand.id,
    toolBrand.id,
    seedBrand.id,
    clothingBrand.id,
    toolBrand.id,
  ];

  // Layer 3: sub-projects, outing, vendor accounts, remaining products,
  // pantry inventory, phone device, and meals.
  const layer3Tasks: (() => Promise<CreatedEntity>)[] = [
    prepare("project", {
      name: "Sow lettuce and carrots",
      parentProjectId: projects[1]!.id,
      status: "in_progress",
      locations: [garden.id],
      dates: { start: day(-7), end: day(14) },
      costEstimate: 25,
      estimateMode: "included",
    }),
    prepare("project", {
      name: "Add a drip line",
      parentProjectId: projects[1]!.id,
      status: "in_progress",
      locations: [garden.id],
      dates: { start: day(-7), end: day(14) },
      costEstimate: 40,
      estimateMode: "extra",
    }),
    prepare("outing", {
      name: "The Quiet Tides at Riverside Hall",
      kind: "concert",
      startDate: day(-3),
      placeId: venue.id,
      projectId: projects[5]!.id,
    }),
    ...vendors.map((vendor) =>
      prepare("vendorAccount", {
        vendorId: vendor.id,
        ledgerPartyId: memberCode,
      }),
    ),
    // The visiting member's own orders, paid from their own cash: settlement
    // from another member's account conflicts with the order (settlement-conflicts).
    ...vendors.map((vendor) =>
      prepare("vendorAccount", {
        vendorId: vendor.id,
        ledgerPartyId: otherMemberCode,
      }),
    ),
    prepare("product", {
      name: "12V cordless drill",
      brandId: toolBrand.id,
      model: "DR-12",
      categoryId: taxonomyShortcode("tools"),
      notes:
        "Keep the battery charged before starting the pantry shelf repair.",
    }),
    ...CLOTHING_ITEMS.map(({ price: _price, ...garment }) =>
      prepare("product", {
        ...garment,
        brandId: clothingBrand.id,
        categoryId: taxonomyShortcode("apparel"),
        notes: "Care instructions: air dry and store on the upper shelf.",
      }),
    ),
    ...gardenCrops.map((crop, index) =>
      prepare("product", {
        name: `${crop.name} ${crop.crop} seeds`,
        brandId: seedBrand.id,
        growsPlantId: plants[index]!.id,
        categoryId: seedCategory.id,
      }),
    ),
    ...HOUSEHOLD_SUPPLIES.map(([name, category, locationIndex]) =>
      prepare("product", {
        name,
        brandId: supplyBrandIds[locationIndex]!,
        categoryId: taxonomyShortcode(category),
        model: null,
      }),
    ),
    ...restock.map((item, i) =>
      prepare("inventory", {
        productId: oatProducts[i]!.id,
        locationId: pantry.id,
        amount: { value: item.quantity, unit: "each" },
      }),
    ),
    ...groceries.map(([, , , , remaining], i) =>
      prepare("inventory", {
        productId: groceryProducts[i]!.id,
        locationId: pantry.id,
        amount: { value: remaining, unit: "g" },
      }),
    ),
    prepare("device", {
      name: "Alex’s phone",
      platform: "ios",
      productId: phone.id,
      ledgerPartyId: memberCode,
    }),
    ...menu.map(([name, mealType, recipeIndex], index) =>
      prepare("meal", {
        name,
        mealType,
        date: day(index - 8),
        recipes: [
          {
            recipeId: recipes[recipeIndex]!.id,
            scale: index === 1 || index === 5 ? 2 : 1,
          },
        ],
      }),
    ),
    prepare("meal", {
      name: "Oatmeal for two mornings",
      date: day(-1),
      mealType: "breakfast",
      recipes: [{ recipeId: recipes[1]!.id, scale: 1 }],
    }),
    prepare("meal", {
      name: "Leftover oatmeal with granola",
      date: day(0),
      mealType: "breakfast",
      mealKind: "leftovers",
    }),
  ];
  const layer3 = await runTasks(layer3Tasks);
  cursor = 2; // child projects
  const outing = layer3[cursor++]!;
  const vendorAccounts = layer3.slice(cursor, cursor + vendors.length);
  cursor += vendors.length;
  const visitorVendorAccounts = layer3.slice(cursor, cursor + vendors.length);
  cursor += vendors.length;
  const tool = layer3[cursor++]!;
  const clothing = layer3.slice(cursor, cursor + CLOTHING_ITEMS.length);
  cursor += CLOTHING_ITEMS.length;
  const seedProducts = layer3.slice(cursor, cursor + gardenCrops.length);
  cursor += gardenCrops.length;
  const supplyProducts = layer3.slice(
    cursor,
    cursor + HOUSEHOLD_SUPPLIES.length,
  );
  cursor += HOUSEHOLD_SUPPLIES.length;
  cursor += restock.length + groceries.length; // pantry inventory
  const phoneDevice = layer3[cursor++]!;
  const menuMeals = layer3.slice(cursor, cursor + menu.length);
  cursor += menu.length;
  const breakfast = layer3[cursor++]!;
  const nextDay = layer3[cursor]!;

  const hardwareProducts: CreatedEntity[] = [];
  const gardenProducts: CreatedEntity[] = [...seedProducts];
  const wardrobeProducts: CreatedEntity[] = [...clothing];
  for (const [index, [, , locationIndex]] of HOUSEHOLD_SUPPLIES.entries()) {
    const product = supplyProducts[index]!;
    if (locationIndex === 2 || locationIndex === 5)
      hardwareProducts.push(product);
    if (locationIndex === 3) gardenProducts.push(product);
    if (locationIndex === 4) wardrobeProducts.push(product);
  }

  const catalogPriceByCode = new Map<string, number>([
    ...oatPackages.map((item, i) => [oatProducts[i]!.id, item.price] as const),
    ...granolaProducts.map((p) => [p.id, 6] as const),
    ...groceries.map(
      ([, , price], i) => [groceryProducts[i]!.id, price] as const,
    ),
    [phone.id, 250] as const,
    [tool.id, 85] as const,
    ...CLOTHING_ITEMS.map((item, i) => [clothing[i]!.id, item.price] as const),
    ...seedProducts.map((p) => [p.id, 4] as const),
    ...HOUSEHOLD_SUPPLIES.map(
      ([, , , price], i) => [supplyProducts[i]!.id, price] as const,
    ),
  ]);

  // Layer 4+: run the non-money graph (inventory, tasks, garden, meals, photos,
  // wishlist) concurrently with the money-lock-serialized purchase ledger lane.
  const nonMoneyLane = async () => {
    const gardenCycleSowingDates = GARDEN_CYCLES.map((status) =>
      day(status === "planned" ? 3 : status === "growing" ? -14 : -55),
    );
    const step4ATasks: (() => Promise<unknown>)[] = [
      () =>
        upsertOutingSet(
          db,
          {
            outingId: parseShortcodeFor("outing", outing.id),
            set: outingSetInput.parse({
              date: day(-3),
              artists: [{ artistId: artist.id }],
            }),
          },
          context.actorContext,
        ),
      prepare("deviceInstall", {
        deviceId: phoneDevice.id,
        installationId: "synthetic-household-ios",
        bundle: "release",
        automaticWork: false,
        remotePaused: true,
      }),
      prepare("inventory", {
        productId: tool.id,
        locationId: locations[2]!.id,
        amount: { value: 1, unit: "each" },
      }),
      ...clothing.map((product) =>
        prepare("inventory", {
          productId: product.id,
          locationId: wardrobe.id,
          amount: { value: 1, unit: "each" },
          ownershipMode: "explicit",
          ownerLedgerPartyId: memberCode,
        }),
      ),
      ...seedProducts.map((seeds) =>
        prepare("inventory", {
          productId: seeds.id,
          locationId: garden.id,
          amount: { value: 1, unit: "each" },
        }),
      ),
      ...HOUSEHOLD_SUPPLIES.map(([, , locationIndex], index) =>
        prepare("inventory", {
          productId: supplyProducts[index]!.id,
          locationId: locations[locationIndex]!.id,
          amount: { value: index % 7 === 0 ? 2 : 1, unit: "each" },
        }),
      ),
      ...TASK_NAMES.map((name, index) =>
        prepare("task", {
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
      ),
      ...gardenCrops.flatMap((crop, index) =>
        GARDEN_CYCLES.map((status, cycle) =>
          prepare("task", {
            name: `Sow ${crop.name} ${crop.crop} in the ${["new row", "middle row", "first row"][cycle]}`,
            projectId: projects[1]!.id,
            subjectProductId: seedProducts[index]!.id,
            due: { start: gardenCycleSowingDates[cycle]!, end: null },
            status: status === "planned" ? "not_started" : "done",
            trade: "other",
          }),
        ),
      ),
      ...menuMeals.slice(0, 8).map(
        (meal, index) => () =>
          saveMealFood(
            db,
            saveMealFoodInput.parse({
              mealId: meal.id,
              ledgerPartyId: index === 5 ? guest.id : memberCode,
              sourceKind: "product",
              productId: foodProducts[[6, 7, 4, 5, 1, 7, 4, 6][index]!]!.id,
              amount: {
                value: [65, 100, 45, 4, 55, 95, 35, 80][index],
                unit: "g",
              },
            }),
            context.actorContext,
          ),
      ),
      async () => {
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
      },
      prepare("wishlistItem", {
        productId: clothing[0]!.id,
        ledgerPartyId: memberCode,
        tags: ["outerwear", "fall"],
        note: "Medium, olive colorway for fall.",
      }),
      prepare("wishlistItem", {
        productId: clothing[1]!.id,
        ledgerPartyId: otherMemberCode,
        tags: ["outerwear", "gift"],
        note: "Birthday idea — check waterproof lining.",
      }),
      prepare("wishlistItem", {
        productId: clothing[2]!.id,
        ledgerPartyId: memberCode,
        tags: ["sale"],
        note: "Picked up during the weekend sale.",
        boughtAt: householdDateTime(day(-5), 14 * 60),
      }),
      async () => {
        const kit = await prepare("product", {
          name: "Starter tool kit",
          categoryId: taxonomyShortcode("tools"),
          model: null,
        })();
        const parts = ["Adjustable wrench", "Combination screwdriver"].map(
          (name) =>
            supplyProducts[
              HOUSEHOLD_SUPPLIES.findIndex(([supply]) => supply === name)
            ]!,
        );
        const resolve = bindShortcodeResolver("product");
        await attachProductComponents(
          db,
          await resolve.one(db, kit.id),
          (
            await resolve.all(
              db,
              parts.map(({ id }) => id),
            )
          ).map((productId) => ({ productId, quantity: 1 })),
          context.actorContext,
        );
        for (const [productId, price, seenOn] of [
          ...[...catalogPriceByCode.entries()].map(
            ([id, amount]) => [id, amount, day(-10)] as const,
          ),
          [kit.id, 45, day(-10)] as const,
          [parts[0]!.id, 38, day(-3)] as const,
          [parts[1]!.id, 22, day(-3)] as const,
          [oatProducts[0]!.id, 6, day(-3)] as const,
        ] as const)
          await prepare("price", {
            productId,
            vendorId: vendors[0]!.id,
            seenOn,
            price,
            amount: { value: 1, unit: "each" },
            sourceUrl: "https://example.com/listing",
          })();
      },
      () =>
        seedHouseholdPhotos(db, context, userId, storage, clothing, readImage),
    ];

    const step4AResults = await runTasks(
      step4ATasks,
      NON_MONEY_OVERLAP_CONCURRENCY,
    );
    // The wardrobe writers require the member's stock to exist first.
    const fieldShirt = parseShortcodeFor("product", clothing[0]!.id);
    const gardenBoots = parseShortcodeFor("product", clothing[1]!.id);
    await saveWardrobeLook(
      db,
      context.actorContext,
      saveWardrobeLookInput.parse({
        actionId: crypto.randomUUID(),
        name: "Rainy garden morning",
        productIds: [fieldShirt, gardenBoots],
      }),
    );
    await setWardrobeProductFit(
      db,
      context.actorContext,
      setProductFitInput.parse({
        actionId: crypto.randomUUID(),
        productId: fieldShirt,
        verdict: "fits",
      }),
    );
    const tasksOffset =
      2 + 1 + clothing.length + seedProducts.length + HOUSEHOLD_SUPPLIES.length;
    const tasks = step4AResults.slice(
      tasksOffset,
      tasksOffset + TASK_NAMES.length,
    ) as CreatedEntity[];
    const gardenTasksOffset = tasksOffset + TASK_NAMES.length;
    const gardenTasks = step4AResults.slice(
      gardenTasksOffset,
      gardenTasksOffset + gardenCrops.length * GARDEN_CYCLES.length,
    ) as CreatedEntity[];

    const step4BTasks: (() => Promise<CreatedEntity>)[] = [
      prepare("task", {
        name: "Check the drill charger cable",
        parentTaskId: tasks[0]!.id,
        status: "not_started",
      }),
      ...gardenCrops.flatMap((crop, index) =>
        GARDEN_CYCLES.map((status, cycle) => {
          const gardenTask = gardenTasks[index * GARDEN_CYCLES.length + cycle]!;
          return prepare("planting", {
            plantId: plants[index]!.id,
            sourceProductId: seedProducts[index]!.id,
            locationId: garden.id,
            taskId: gardenTask.id,
            status,
            outcome:
              status === "finished"
                ? index === 2
                  ? "failed"
                  : "succeeded"
                : null,
            quantity: crop.quantity,
            plannedWindow: "After the last frost",
            season:
              status === "planned"
                ? null
                : {
                    start: gardenCycleSowingDates[cycle]!,
                    end: status === "finished" ? day(-7) : null,
                  },
          });
        }),
      ),
    ];
    const step4BResults = await runTasks(
      step4BTasks,
      NON_MONEY_OVERLAP_CONCURRENCY,
    );
    const plantings = step4BResults.slice(1);

    const step4CTasks = gardenCrops.flatMap((crop, index) =>
      GARDEN_CYCLES.map((status, cycle) => {
        const planting = plantings[index * GARDEN_CYCLES.length + cycle]!;
        return prepare("gardenEntry", {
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
      }),
    );
    await runTasks(step4CTasks, NON_MONEY_OVERLAP_CONCURRENCY);
  };

  const moneyLane = async () => {
    const products = await getDb(db)
      .select({
        code: schema.product.shortcode,
        name: schema.product.name,
      })
      .from(schema.product);
    const catalogByCode = new Map<string, (typeof products)[number]>(
      products.map((p) => [p.code, p]),
    );
    const purchaseSpecs = Array.from({ length: 20 }, (_, index) => {
      const vendorIndex = index % vendors.length;
      const project = projects[vendorIndex]!;
      const purchaseDate = day(index - 20);
      const domainProducts = [
        foodProducts,
        gardenProducts,
        hardwareProducts,
        wardrobeProducts,
      ][vendorIndex]!;
      const receiptLines = [0, 1].map((line) => {
        const item = index === 0 ? restock[line] : undefined;
        const productIndex =
          (Math.floor(index / vendors.length) * 2 + line) %
          domainProducts.length;
        const product = item
          ? oatProducts[line]!
          : domainProducts[productIndex]!;
        const catalog = catalogByCode.get(product.id);
        const catalogPrice = catalogPriceByCode.get(product.id);
        assert(
          catalog && catalogPrice != null,
          "Receipt product needs a price",
        );
        const quantity = item?.quantity ?? 1;
        return {
          product,
          name: item?.title ?? catalog.name,
          quantity,
          cost: item?.cost ?? catalogPrice * quantity,
        };
      });
      const receiptTotal = receiptLines.reduce(
        (sum, line) => sum + line.cost,
        0,
      );
      return {
        index,
        vendorIndex,
        project,
        purchaseDate,
        receiptLines,
        receiptTotal,
      };
    });

    const purchaseTasks = purchaseSpecs.map((spec) =>
      prepare("purchase", {
        vendorId: vendors[spec.vendorIndex]!.id,
        vendorAccountId: (spec.index % 2
          ? visitorVendorAccounts
          : vendorAccounts
        )[spec.vendorIndex]!.id,
        defaultProjectId: spec.project.id,
        spendingCategoryId: spending[spec.vendorIndex]!.id,
        orderId: `ORDER-${String(spec.index + 1).padStart(3, "0")}`,
        date: spec.purchaseDate,
        statedTotal: spec.receiptTotal,
        defaultTrade: "other",
      }),
    );
    const purchases = await runTasks(purchaseTasks, MONEY_CONCURRENCY);

    const lineAndTransactionTasks: (() => Promise<CreatedEntity>)[] = [
      ...purchaseSpecs.flatMap((spec) => {
        const purchase = purchases[spec.index]!;
        return [
          ...spec.receiptLines.map((item) =>
            prepare("expense", {
              name: item.name,
              purchaseId: purchase.id,
              projectId: spec.project.id,
              productId: item.product.id,
              productQuantity: item.quantity,
              cost: item.cost,
              date: spec.purchaseDate,
              trade: "other",
              beneficiaries: [
                { partyId: memberCode, weight: 1 },
                {
                  partyId: spec.index === 16 ? guest.id : otherMemberCode,
                  weight: 1,
                },
              ],
              funders: [
                {
                  partyId: spec.index % 2 ? otherMemberCode : memberCode,
                  weight: 1,
                },
              ],
            }),
          ),
          prepare("financialTransaction", {
            accountId: spec.index % 2 ? cash.id : account.id,
            purchaseId: purchase.id,
            kind: "purchase",
            status: spec.index < 18 ? "posted" : "expected",
            postedDate:
              spec.index < 18 ? shiftPlainDate(spec.purchaseDate, 1) : null,
            transactionDate: spec.purchaseDate,
            amount: spec.receiptTotal,
            merchant: CORE_VENDORS[spec.vendorIndex]![0],
          }),
        ];
      }),
      prepare("expense", {
        name: "Replacement shelf brackets and screws",
        cost: 35,
        future: true,
        date: day(20),
        projectId: projects[2]!.id,
        trade: "other",
      }),
    ];
    await runTasks(lineAndTransactionTasks, MONEY_CONCURRENCY);

    const carrierCode = parseShortcodeFor("vendor", carrier.id);
    const [memberRow, vendorRow, purchaseRow] = await Promise.all([
      pool.query<{ id: string }>(
        'SELECT id FROM "LedgerParty" WHERE shortcode = $1',
        [memberCode],
      ),
      pool.query<{ id: string }>(
        'SELECT id FROM "Vendor" WHERE shortcode = $1',
        [vendors[0]!.id],
      ),
      pool.query<{ id: string }>(
        'SELECT id FROM "Purchase" WHERE shortcode = $1',
        [purchases[0]!.id],
      ),
    ]);
    const memberId = memberRow.rows[0]!.id;
    const vendorId = vendorRow.rows[0]!.id;
    const purchaseId = purchaseRow.rows[0]!.id;

    await settleFixtureWrites([
      recordShipmentEvidence(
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
      ),
      (async () => {
        const bodyText = `Neighborhood Market. Order ORDER-001. Ordered ${day(-20)}. Total 24 USD. Pantry restock. ${restock.map((item) => `${item.quantity} x ${item.title} at USD ${item.price}`).join(". ")}. Thanks for shopping with us.`;
        const checksum = createHash("sha256").update(bodyText).digest("hex");
        const mailId = crypto.randomUUID();
        const contentObjectKey = orderMailContentKey(
          mailId,
          crypto.randomUUID(),
        );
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
      })(),
      (async () => {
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
      })(),
    ]);
  };

  await settleFixtureWrites([nonMoneyLane(), moneyLane()]);
}

async function seedHouseholdPhotos(
  db: Database,
  context: KernelContext,
  userId: string,
  storage: HouseholdStorage,
  clothing: readonly CreatedEntity[],
  readImage: FixtureImageReader,
) {
  const [run, failedRun] = await Promise.all([
    startPhotoInventoryRun(db, {
      actorUserId: testUserId(userId),
      notes: "Wardrobe photos awaiting review.",
    }),
    startPhotoInventoryRun(db, {
      actorUserId: testUserId(userId),
      notes: "Wardrobe labels — photo processing failed.",
    }),
  ]);

  const labels = ["shirt", "boots", "label"] as const;
  const [, uploadedImages, missing] = await Promise.all([
    markRunFailed(db, {
      runId: failedRun.id,
      failureCode: "agent_failed",
      detail: "Synthetic fixture failure: photo processing did not complete.",
    }),
    Promise.all(
      labels.map(async (label) => {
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
        return { label, image };
      }),
    ),
    // This retained attachment deliberately has no bytes: it exercises the
    // unavailable-photo placeholder alongside Products with no attachment at all.
    // Attach refuses bytes already verified missing, so the record is attached
    // while unverified and then marked missing, as a later verification would.
    createUploadedImageRecord(db, {
      key: `${storage.keyPrefix}/household/missing.png`,
      filename: "synthetic-household-missing.png",
      contentType: "image/png",
      size: 100,
      storageStatus: "unverified",
      renderStatus: "unverified",
    }),
  ]);

  // Attach shirt + label sequentially on clothing[0] to keep gallery ordering deterministic,
  // while attaching boots on clothing[1] and missing on clothing[2] in parallel.
  const shirt = uploadedImages[0]!;
  const boots = uploadedImages[1]!;
  const label = uploadedImages[2]!;
  await Promise.all([
    (async () => {
      await attachExistingImageToEntity(
        db,
        {
          imageId: parseShortcodeFor("image", shirt.image.shortcode),
          targetId: clothing[0]!.id,
          purpose: "item",
        },
        context.actorContext,
      );
      await attachExistingImageToEntity(
        db,
        {
          imageId: parseShortcodeFor("image", label.image.shortcode),
          targetId: clothing[0]!.id,
          purpose: "label",
        },
        context.actorContext,
      );
    })(),
    attachExistingImageToEntity(
      db,
      {
        imageId: parseShortcodeFor("image", boots.image.shortcode),
        targetId: clothing[1]!.id,
        purpose: "item",
      },
      context.actorContext,
    ),
    (async () => {
      await attachExistingImageToEntity(
        db,
        {
          imageId: parseShortcodeFor("image", missing.shortcode),
          targetId: clothing[2]!.id,
        },
        context.actorContext,
      );
      await getDb(db)
        .update(schema.image)
        .set({ storageStatus: "missing" })
        .where(eq(schema.image.shortcode, missing.shortcode));
    })(),
  ]);

  await Promise.all([
    getDb(db)
      .insert(schema.photoRunImage)
      .values(
        uploadedImages.map(({ label: imageLabel, image }, index) => ({
          runId: parseEntityId("run", run.id),
          imageId: parseEntityId("image", image.id),
          workKey: image.shortcode,
          position: index,
          state: "pending" as const,
          targetFingerprint: `synthetic-household-${imageLabel}`,
        })),
      ),
    // One finished description job, so the Image job list has a household row.
    getDb(db)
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
            parseEntityId("image", shirt.image.id),
          ),
          eq(schema.imageProcessingJob.kind, "describe_image"),
          eq(
            schema.imageProcessingJob.processorRevision,
            IMAGE_DESCRIPTION_PROCESSOR_REVISION,
          ),
        ),
      ),
  ]);
}
