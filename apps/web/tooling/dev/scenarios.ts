import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { linkMealRestaurant } from "~/domains/meal/server/repo/link-restaurant";
import { decideStatement } from "~/domains/transaction-import/server/repo/statement-decisions";
import { readDemoHousehold } from "cubby/demo-household";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { seedImageExecutionReceipts } from "~/domains/image-processing/server/testing/image-execution.fixtures";
import { resolveDatabaseRuntime } from "~/server/db/database-runtime";
import { createImageProcessingJob } from "~/domains/image-processing/server/repo/image-processing";
import { IMAGE_DESCRIPTION_PROCESSOR_REVISION } from "~/domains/image-processing/server/repo/processor-policy";
import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { markRunFailed } from "~/domains/run/server/repo/run-control";
import { startPhotoInventoryRun } from "~/domains/photo-import/server/repo/run/photo-run";
import { drizzleSchema as schema } from "~/server/db/drizzle-schema";
import { and, eq } from "drizzle-orm";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { initiateUploadWithoutEntityResponseSchema } from "@cubby/schemas/image";
import { testUserId } from "@cubby/schemas/testing";
import { request } from "@playwright/test";
import type { Pool } from "pg";
import { DEV_USER_EMAIL, DEV_USER_PASSWORD } from "./state";
import type { LocalFixturePack } from "./fixtures";
import { type CreatableEntity, type EntityOverrides } from "../factories/build";
import { createEntity } from "../factories/create";
import { DEV_FAKER_SEED, fakerFromSeed } from "../factories/faker";
import {
  buildKernelContext,
  buildScenarioDatabase,
} from "../scenarios/context";

/** Optional packs use the entity kernel, keeping the existing E2E corpus stable. */
export async function seedLocalFixturePack(
  pool: Pool,
  userId: string,
  pack: Exclude<LocalFixturePack, "core">,
  baseURL: string,
): Promise<void> {
  const context = buildKernelContext(
    buildScenarioDatabase(pool),
    testUserId(userId),
  );
  const faker = fakerFromSeed(DEV_FAKER_SEED);
  const create = <E extends CreatableEntity>(
    entity: E,
    overrides: EntityOverrides<E> = {},
  ) => createEntity(context, entity, overrides, { faker });
  switch (pack) {
    case "performance":
    case "performance-production": {
      const { seedPerformanceCorpus } =
        await import("../scenarios/performance");
      await seedPerformanceCorpus(context.db, testUserId(userId), {
        scale: pack === "performance" ? "default" : "production",
      });
      return;
    }
    case "demo-household": {
      const story = await readDemoHousehold();
      const recipes = new Map<string, string>();
      for (const recipe of story.recipes) {
        const ingredient = await create("ingredient", {
          name: recipe.ingredient,
        });
        const record = await create("recipe", {
          name: recipe.name,
          servings: recipe.servings,
          sections: [
            {
              ingredients: [
                {
                  type: "ingredient",
                  ingredientId: ingredient.id,
                  recipeId: null,
                  amounts: [{ value: recipe.grams, unit: "g" }],
                },
              ],
              instructions: [{ instruction: recipe.instruction }],
            },
          ],
        });
        recipes.set(recipe.id, record.id);
      }
      const places = new Map<string, string>();
      for (const restaurant of story.restaurants) {
        const place = await create("place", {
          name: restaurant.name,
          kind: "restaurant",
          latitude: restaurant.latitude,
          longitude: restaurant.longitude,
        });
        places.set(restaurant.id, place.id);
      }
      for (const meal of story.meals) {
        const recipe = meal.recipe && recipes.get(meal.recipe);
        await create("meal", {
          name: meal.name,
          date: meal.day,
          mealType: meal.slot,
          mealKind: meal.restaurant ? "eating_out" : "cooked",
          recipes: recipe
            ? [{ recipeId: parseShortcodeFor("recipe", recipe) }]
            : [],
        });
      }
      const cardLabel = "Demo household card";
      const providerAccountId = "demo-household-card";
      const account = await create("financialAccount", {
        name: cardLabel,
        identity: { kind: "credit_card", network: "visa" },
        sourceAliases: [
          {
            source: "synthetic-bank",
            alias: cardLabel,
            externalAccountId: providerAccountId,
          },
        ],
      });
      const charges = [
        ...story.charges,
        ...story.visits.map((visit) => ({
          ...visit,
          postedOn: visit.day,
          currency: "USD",
        })),
      ];
      const chargeDays = charges.map(({ postedOn }) => postedOn).sort();
      const imported = await recordSourceTransactionRecords(
        context.db,
        recordSourceTransactionRecordsInput.parse({
          import: {
            source: "synthetic-bank",
            label: "Demo household card export",
            fingerprint: "demo-household-card-export-v2",
            dateKind: "posted",
            rowCountDeclared: charges.length,
            coverage: {
              account: providerAccountId,
              from: chargeDays[0],
              to: chargeDays.at(-1),
              visibility: "all",
            },
          },
          rows: charges.map((charge, index) => ({
            rowPosition: index + 1,
            accountDescriptor: cardLabel,
            providerAccountId,
            statementDate: charge.postedOn,
            providerAmount: -charge.amount,
            providerData: { currency: charge.currency },
            merchant: story.restaurants.find(
              ({ id }) => id === charge.restaurant,
            )?.name,
            rawDescription: charge.description,
            providerStatus: "posted",
          })),
          complete: true,
        }),
        context.actorContext,
      );
      assert.ok(imported.batchId, "Demo statement has no import batch");
      const database = resolveDatabaseRuntime(context.db).client;
      for (const [index, visit] of story.visits.entries()) {
        const restaurant = story.restaurants.find(
          ({ id }) => id === visit.restaurant,
        );
        const placeId = places.get(visit.restaurant);
        assert.ok(restaurant && placeId, `No place for ${visit.name}`);
        const [charge] = await database
          .select({ shortcode: schema.sourceTransactionRecord.shortcode })
          .from(schema.sourceTransactionRecord)
          .where(
            and(
              eq(schema.sourceTransactionRecord.batchId, imported.batchId),
              eq(
                schema.sourceTransactionRecord.rowPosition,
                story.charges.length + index + 1,
              ),
            ),
          );
        assert.ok(charge, `No statement row for ${visit.name}`);

        const vendor = await create("vendor", { name: restaurant.name });
        const purchase = await create("purchase", {
          vendorId: vendor.id,
          date: visit.day,
          displayLabel: visit.name,
          statedTotal: visit.amount,
          defaultTrade: "other",
        });
        await create("expense", {
          purchaseId: purchase.id,
          name: visit.name,
          date: visit.day,
          cost: visit.amount,
          costType: "services",
        });
        const booked = await decideStatement(
          context.db,
          context.actorContext,
          statementDecisionInput.parse({
            observationId: charge.shortcode,
            accountId: account.id,
            application: {
              action: "book",
              kindOverride: "purchase",
              booking: { purchaseId: purchase.id, vendorId: vendor.id },
            },
          }),
        );
        assert.equal(booked.status, "applied", booked.gaps.join(", "));

        const meal = await create("meal", {
          name: visit.name,
          date: visit.day,
          mealType: visit.slot,
          mealKind: "eating_out",
        });
        await linkMealRestaurant(context.db, context.actorContext, {
          idempotencyKey: `demo-visit-${visit.restaurant}`,
          mealId: parseShortcodeFor("meal", meal.id),
          place: {
            kind: "existing",
            placeId: parseShortcodeFor("place", placeId),
          },
          sourceTransactionRecordId: parseShortcodeFor(
            "sourceTransactionRecord",
            charge.shortcode,
          ),
        });
      }
      return;
    }
    case "recipes": {
      const ingredient = await create("ingredient", {
        name: "Synthetic rolled oats",
      });
      await create("recipe", {
        name: "Synthetic breakfast oats",
        meta: { url: "https://example.com/recipes/oats" },
        servings: 2,
        sections: [
          {
            ingredients: [
              {
                type: "ingredient",
                ingredientId: ingredient.id,
                recipeId: null,
                amounts: [{ value: 100, unit: "g" }],
              },
            ],
            instructions: [
              { instruction: "Simmer the oats in water until tender." },
            ],
          },
        ],
      });
      return;
    }
    case "garden": {
      const location = await create("location", {
        name: "Synthetic raised bed",
        type: "room",
        parentId: null,
      });
      const plant = await create("plant", {
        name: "Synthetic leafy lettuce",
        gardenGuideKey: "lettuce",
      });
      await create("planting", {
        plantId: plant.id,
        locationId: location.id,
        status: "planned",
        plannedWindow: "Autumn",
        quantity: "Six starts",
      });
      return;
    }
    case "calendar": {
      const today = new Date().toISOString().slice(0, 10);
      const project = await create("project", {
        name: "Synthetic seasonal maintenance",
        dates: { start: today, end: today },
      });
      await create("task", {
        name: "Synthetic calendar inspection",
        trade: "other",
        due: { start: today, end: null },
        projectId: project.id,
      });
      await create("expense", {
        name: "Synthetic planned supplies",
        cost: 12.5,
        date: today,
        future: true,
        trade: "other",
        costType: "materials",
        projectId: project.id,
      });
      return;
    }
    case "purchase": {
      const vendor = await create("vendor", {
        name: "Synthetic Fixture Shop",
        website: "https://example.com",
      });
      const purchase = await create("purchase", {
        vendorId: vendor.id,
        orderId: "SYNTHETIC-ORDER-001",
        date: "2026-09-01",
        statedTotal: 24,
        pendingImageIds: [],
      });
      await create("expense", {
        name: "Synthetic purchase line",
        cost: 24,
        date: "2026-09-01",
        trade: "other",
        costType: "materials",
        purchaseId: purchase.id,
      });
      return;
    }
    case "runs": {
      const { seedRunPatterns } = await import("../scenarios/runs");
      await seedRunPatterns(context);
      return;
    }
    case "problems": {
      await seedLocalProblemWork(pool, userId, baseURL);
      await create("product", {
        name: "Synthetic incomplete product",
        model: null,
        barcode: null,
        notes: null,
        expectedQuantity: null,
        ingredientId: null,
        categoryId: null,
      });
      await create("expense", {
        name: "Synthetic unlinked expense",
        cost: 8,
        date: "2026-09-01",
        trade: "other",
        costType: "materials",
      });
      return;
    }
    case "images": {
      const client = await request.newContext({
        baseURL,
        extraHTTPHeaders: { Origin: baseURL },
      });
      try {
        const login = await client.post("/api/auth/sign-in/email", {
          data: { email: DEV_USER_EMAIL, password: DEV_USER_PASSWORD },
        });
        if (!login.ok())
          throw new Error(`Local image fixture auth failed: ${login.status()}`);
        const bytes = await readFile(
          new URL(
            "../../tests/e2e/fixtures/synthetic-wardrobe-shirt.png",
            import.meta.url,
          ),
        );
        const init = await client.post("/api/operations/image.uploadImage", {
          data: {
            operation: "image.uploadImage",
            input: {
              filename: "synthetic-fixture-shirt.png",
              contentType: "image/png",
              size: bytes.length,
            },
          },
        });
        if (!init.ok())
          throw new Error(
            `Local image upload initiation failed: ${init.status()} ${await init.text()}`,
          );
        const upload = initiateUploadWithoutEntityResponseSchema.parse(
          (await init.json()).data,
        );
        if (new URL(upload.uploadUrl).origin !== new URL(baseURL).origin)
          throw new Error("Local image upload escaped the local origin");
        const stored = await client.put(upload.uploadUrl, {
          data: bytes,
          headers: { "Content-Type": "image/png" },
        });
        if (!stored.ok())
          throw new Error(
            `Local image storage failed: ${stored.status()} ${await stored.text()}`,
          );
        const final = await client.post("/api/operations/image.markUploaded", {
          data: {
            operation: "image.markUploaded",
            input: { id: upload.imageId },
          },
        });
        if (!final.ok())
          throw new Error(
            `Local image finalization failed: ${final.status()} ${await final.text()}`,
          );
      } finally {
        await client.dispose();
      }
      return;
    }
  }
}

/** Durable synthetic history and unqueued pending work preserve the default
 * processing pause. Seeding never dispatches providers or changes maintenance settings. */
async function seedLocalProblemWork(
  pool: Pool,
  userId: string,
  baseURL: string,
): Promise<void> {
  const db = buildScenarioDatabase(pool);
  const database = resolveDatabaseRuntime(db).client;
  const bytes = await readFile(
    new URL(
      "../../tests/e2e/fixtures/synthetic-wardrobe-shirt.png",
      import.meta.url,
    ),
  );
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  for (const state of ["failed", "pending"] as const) {
    const note =
      state === "failed"
        ? LOCAL_PROBLEM_FAILED_NOTE
        : LOCAL_PROBLEM_PENDING_NOTE;
    const run = await startPhotoInventoryRun(db, {
      actorUserId: testUserId(userId),
      notes: note,
    });
    await database
      .update(schema.run)
      .set({ status: "running", startedAt: new Date() })
      .where(eq(schema.run.id, run.id));
    const key = `${process.env.R2_KEY_PREFIX ?? "cubby-local"}/fixtures/problems-${state}-${randomUUID()}.png`;
    const bucket = process.env.R2_BUCKET_NAME ?? "cubby-local";
    const upload = await fetch(
      `${baseURL}/__local-storage/s3/${encodeURIComponent(bucket)}/${key}`,
      { method: "PUT", headers: { "Content-Type": "image/png" }, body: bytes },
    );
    if (!upload.ok)
      throw new Error(
        `Problem fixture source upload failed: ${upload.status} ${await upload.text()}`,
      );
    const source = await createUploadedImageRecord(db, {
      key,
      filename: `synthetic-problems-${state}.png`,
      contentType: "image/png",
      size: bytes.length,
      width: 640,
      height: 640,
      detectedContentType: "image/png",
      sha256,
      renderStatus: "verified",
      storageStatus: "available",
      verifiedAt: new Date(),
    });
    const jobId = await createImageProcessingJob(db, {
      imageId: parseEntityId("image", source.id),
      kind: "describe_image",
      sourceContentHash: sha256,
      processorRevision: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
      runId: run.id,
    });
    if (!jobId)
      throw new Error(
        "Problem fixture image is not an uploaded current source",
      );
    if (state === "failed") {
      const reason =
        "Synthetic provider failure: fixture image analysis did not complete";
      await database
        .update(schema.imageProcessingJob)
        .set({
          state: "failed",
          attempts: 1,
          lastError: reason,
          completedAt: new Date(),
        })
        .where(eq(schema.imageProcessingJob.id, jobId));
      await seedImageExecutionReceipts(db, {
        id: randomUUID(),
        jobId,
        number: 1,
        state: "failed",
        executor: {
          kind: "cloud",
          deviceId: null,
          name: "Synthetic fixture provider",
          platform: "cloud",
          appVersion: null,
          osVersion: null,
        },
        diagnostics: {
          provider: "synthetic",
          model: "synthetic-vision",
          inputAvailability: "Stored local synthetic PNG",
        },
        result: {
          kind: "describe_image",
          status: "failed",
          retryable: true,
          reason,
        },
        error: reason,
        completedAt: new Date(),
      });
      const terminal = await markRunFailed(db, {
        runId: run.id,
        failureCode: "agent_failed",
        detail: reason,
      });
      if (!terminal.failed)
        throw new Error(
          "Problem fixture run failed to reach its terminal state",
        );
    }
  }
  await assertLocalProblemWork(pool);
}

const LOCAL_PROBLEM_FAILED_NOTE = "Synthetic failed photo processing fixture";
const LOCAL_PROBLEM_PENDING_NOTE = "Synthetic pending photo processing fixture";

/** Verifies the durable work states and the real source-image contract. */
async function assertLocalProblemWork(pool: Pool): Promise<void> {
  const runs = await pool.query<{
    notes: string;
    status: string;
    failureCode: string | null;
    endedAt: Date | null;
  }>(
    `SELECT notes, status, "failureCode", "endedAt" FROM "Run" WHERE notes IN ($1, $2) AND "deletedAt" IS NULL`,
    [LOCAL_PROBLEM_FAILED_NOTE, LOCAL_PROBLEM_PENDING_NOTE],
  );
  assert.equal(
    runs.rows.length,
    2,
    "Problems pack must contain explicit failed and pending Runs",
  );
  const failed = runs.rows.find(
    (row) => row.notes === LOCAL_PROBLEM_FAILED_NOTE,
  );
  const pending = runs.rows.find(
    (row) => row.notes === LOCAL_PROBLEM_PENDING_NOTE,
  );
  assert.ok(failed);
  assert.equal(failed.status, "failed");
  assert.equal(failed.failureCode, "agent_failed");
  assert.ok(failed.endedAt, "Failed Run must have terminal timing");
  assert.ok(pending);
  assert.equal(pending.status, "running");
  assert.equal(pending.endedAt, null, "Pending Run must remain open");
  const jobs = await pool.query<{
    state: string;
    source_matches: boolean;
    source_available: boolean;
    lastError: string | null;
  }>(
    `SELECT j.state, j."sourceContentHash" = i.sha256 AS source_matches,
      i.status = 'UPLOADED' AND i."storageStatus" = 'available' AND i."renderStatus" = 'verified' AS source_available,
      j."lastError"
     FROM "ImageProcessingJob" j JOIN "Image" i ON i.id = j."imageId"
     JOIN "Run" r ON r.id = j."runId" WHERE r.notes IN ($1, $2)`,
    [LOCAL_PROBLEM_FAILED_NOTE, LOCAL_PROBLEM_PENDING_NOTE],
  );
  assert.equal(
    jobs.rows.length,
    2,
    "Problems pack must contain failed and pending image jobs",
  );
  assert.deepEqual(jobs.rows.map((row) => row.state).sort(), [
    "failed",
    "pending",
  ]);
  assert.ok(
    jobs.rows.every((row) => row.source_matches && row.source_available),
  );
  assert.match(
    jobs.rows.find((row) => row.state === "failed")?.lastError ?? "",
    /Synthetic provider failure/,
  );
}
