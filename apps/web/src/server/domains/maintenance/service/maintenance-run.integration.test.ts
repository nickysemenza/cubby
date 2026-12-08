import { imageId, type RunId } from "@cubby/schemas/identifiers";
import { runStepDeclaration } from "@cubby/schemas/run-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import * as cfEnv from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { answer, ask, image, run } from "~/server/db/schema";
import {
  countImagesStaleMetadata,
  createUploadedImageRecord,
  getImageMetadataExtractionRow,
} from "~/server/domains/image/repo/image";
import { applyImageMetadataExtraction } from "~/server/domains/image/repo/image-metadata";
import { extractImageMetadata } from "~/server/domains/image/service/image-metadata";
import type { ExtractImageMetadataPorts } from "~/server/domains/image/service/image-metadata-extraction.service";
import { readRunSteps } from "~/server/domains/run/repo/run-step";
import {
  advanceStepRun as advanceStepRunImplementation,
  retryRunStep,
  type StepPlan,
} from "~/server/domains/run/service/step-run";
import { refreshSearchDocument } from "~/server/generic/search/repo/search-document";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  captureBackgroundQueue,
  withTestRunExecution,
} from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  maintenanceStepDrivers,
  type MaintenancePorts,
} from "./maintenance-run";
import { launchMaintenanceRun } from "./maintenance.service";

const advanceStepRun = (
  ...args: Parameters<typeof advanceStepRunImplementation>
) =>
  withTestRunExecution(
    args[0],
    args[1].runId,
    () => advanceStepRunImplementation(...args),
    { generation: args[1].attempt },
  );

/** A JPEG with no APP1 segment: extraction succeeds with no metadata. */
const BARE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

/** Storage stand-in keyed by object key: bytes, a 404, or a thrown read. */
function storage(objects: Map<string, Uint8Array | null | Error>) {
  const reads: string[] = [];
  const ports: ExtractImageMetadataPorts = {
    getRow: getImageMetadataExtractionRow,
    getBytes: async (key) => {
      reads.push(key);
      const object = objects.get(key);
      if (object instanceof Error) throw object;
      return object === undefined ? BARE_JPEG : object;
    },
    extract: extractImageMetadata,
    apply: applyImageMetadataExtraction,
  };
  return { ports, reads };
}

describe("maintenance Run", () => {
  const ctx = withTestDb();
  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => {
    queue.restore();
  });

  const attemptOf = async (id: RunId) =>
    z
      .object({ attempt: z.number() })
      .parse(
        (await getDb(ctx.db).select().from(run).where(eq(run.id, id)))[0]
          ?.progress,
      ).attempt;

  const readRun = async (id: RunId) =>
    (await getDb(ctx.db).select().from(run).where(eq(run.id, id)))[0];

  const runIdOf = async (shortcode: string) => {
    const [row] = await getDb(ctx.db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.shortcode, shortcode));
    if (!row) throw new Error(`No Run ${shortcode}`);
    return row.id;
  };

  async function startPass() {
    const launched = await launchMaintenanceRun(ctx.db, ctx.actor, "manual");
    return runIdOf(launched.runId);
  }

  async function drive(id: RunId, drivers: StepPlan, limit = 30) {
    const params = { runId: id, attempt: await attemptOf(id) };
    const kinds: string[] = [];
    for (let page = 0; page < limit; page++) {
      const advance = await advanceStepRun(ctx.db, params, drivers);
      kinds.push(advance.kind);
      if (advance.kind !== "continue") break;
    }
    return kinds;
  }

  const only = (
    key: keyof ReturnType<typeof maintenanceStepDrivers>,
    ports: MaintenancePorts,
  ): StepPlan => [
    {
      declaration: runStepDeclaration("maintenance", key)!,
      driver: maintenanceStepDrivers(ports)[key],
    },
  ];

  const seedImage = async (name: string, sha256?: string) => {
    const row = await createUploadedImageRecord(ctx.db, {
      key: `tests/maintenance/${name}-${crypto.randomUUID()}.jpg`,
      filename: `${name}.jpg`,
      contentType: "image/jpeg",
      size: 512,
    });
    if (sha256)
      await getDb(ctx.db)
        .update(image)
        .set({ sha256 })
        .where(eq(image.id, row.id));
    return { id: imageId.parse(row.id), key: row.key };
  };

  const imageRow = async (id: string) =>
    (
      await getDb(ctx.db)
        .select()
        .from(image)
        .where(eq(image.id, imageId.parse(id)))
    )[0];

  it("gives an EXIF 404 a terminal outcome so the next row proceeds", async () => {
    const missing = await seedImage("missing");
    const present = await seedImage("present");
    const { ports } = storage(new Map([[missing.key, null]]));
    const id = await startPass();

    await drive(id, only("exif", { metadata: ports, pageSize: { exif: 1 } }));

    expect(await imageRow(missing.id)).toMatchObject({
      metadataOutcome: "original_missing",
      metadataError: `R2 object not found: ${missing.key} (404)`,
      metadataRevision: null,
    });
    expect((await imageRow(present.id))?.metadataRevision).not.toBeNull();
    expect(await countImagesStaleMetadata(ctx.db)).toBe(0);
    const [step] = await readRunSteps(ctx.db, id);
    expect(step).toMatchObject({
      state: "failed",
      done: 1,
      failed: 1,
      left: 0,
    });
    expect(step?.errors).toEqual([
      expect.objectContaining({
        message: `R2 object not found: ${missing.key} (404)`,
        ref: `image:${missing.id}`,
      }),
    ]);
    expect(await readRun(id)).toMatchObject({ status: "needs_review" });
  });

  // Documents of records removed before their derived triggers existed get
  // no mark; the daily step retires them (the retired refresh pass did).
  it("retires search documents whose record no longer exists", async () => {
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic orphaned search item" }),
      ctx.actor,
    );
    await refreshSearchDocument(ctx.db, "product", item.entityId);
    await getDb(ctx.db).execute(sql`
      UPDATE "Product" SET "deletedAt" = now() WHERE id = ${item.entityId}::uuid`);
    await getDb(ctx.db).execute(sql`
      UPDATE "Entity" SET "deletedAt" = now() WHERE id = ${item.entityId}::uuid`);
    const id = await startPass();
    await drive(id, only("derived-refresh", {}));
    const [document] = await getDb(ctx.db).execute(
      sql`
        SELECT "deletedAt" IS NOT NULL AS retired FROM "SearchDocument"
         WHERE "entityId" = ${item.entityId}::uuid`,
      "objects",
    );
    expect(document).toEqual({ retired: true });
  });

  it("returns the active pass instead of starting a second one", async () => {
    const first = await launchMaintenanceRun(ctx.db, ctx.actor, "manual");
    const [again, concurrent] = await Promise.all([
      launchMaintenanceRun(ctx.db, ctx.actor, {
        householdDate: "2026-01-15",
      }),
      launchMaintenanceRun(ctx.db, ctx.actor, "manual"),
    ]);
    expect(first.existing).toBe(false);
    expect(again).toEqual({
      runId: first.runId,
      existing: true,
      waitingForEarlierPass: true,
    });
    expect(concurrent).toEqual({ runId: first.runId, existing: true });
    const passes = await getDb(ctx.db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.purpose, "maintenance"));
    expect(passes).toHaveLength(1);
    const coordinatorBinding = vi
      .spyOn(cfEnv, "getPurchaseImportRunAgentNamespace")
      .mockImplementation(() => {
        throw new Error("Transcript retirement must remain on hold");
      });
    try {
      const id = await runIdOf(first.runId);
      await drive(id, only("coordinators", {}));
      expect((await readRunSteps(ctx.db, id))[0]).toMatchObject({
        state: "done",
        done: 0,
        failed: 0,
      });
      expect(coordinatorBinding).not.toHaveBeenCalled();
    } finally {
      coordinatorBinding.mockRestore();
    }
  });

  // Image provider capacity belongs to child Jobs; the maintenance pass only
  // admits bounded pages, so it cannot retain a second paid-work scheduler.

  it("retries only the failed EXIF refs a step recorded", async () => {
    const missing = await seedImage("retry-missing");
    const broken = await seedImage("retry-broken");
    const fine = await seedImage("retry-fine");
    const objects = new Map<string, Uint8Array | null | Error>([
      [missing.key, null],
      [broken.key, new Error("R2 read failed: 503 Service Unavailable")],
    ]);
    const { ports, reads } = storage(objects);
    const id = await startPass();
    const drivers = only("exif", { metadata: ports });
    await drive(id, drivers);

    expect(await imageRow(broken.id)).toMatchObject({
      metadataOutcome: "extraction_failed",
    });
    expect((await imageRow(broken.id))?.metadataError).toContain(
      "R2 read failed: 503 Service Unavailable",
    );
    // Bounded: three attempts, then terminal.
    expect(reads.filter((key) => key === broken.key)).toHaveLength(3);
    expect((await readRunSteps(ctx.db, id))[0]).toMatchObject({
      state: "failed",
      done: 1,
      failed: 2,
    });

    // A new upload after the pass is not part of this step's retry.
    const later = await seedImage("retry-later");
    objects.clear();
    reads.length = 0;
    await retryRunStep(ctx.db, id, "exif");
    await drive(id, drivers);

    expect([...reads].sort()).toEqual([missing.key, broken.key].sort());
    for (const repaired of [missing, broken])
      expect(await imageRow(repaired.id)).toMatchObject({
        metadataOutcome: null,
        metadataError: null,
      });
    expect((await imageRow(fine.id))?.metadataRevision).not.toBeNull();
    expect((await imageRow(later.id))?.metadataRevision).toBeNull();
    const [step] = await readRunSteps(ctx.db, id);
    expect(step).toMatchObject({ state: "done", done: 3, failed: 0 });
    expect(step?.meta?.retryRefs).toEqual([]);
    expect(await readRun(id)).toMatchObject({ status: "completed" });
  });

  // A repeated cron invocation carries the same household date. It must not end the
  // pass it just launched, and it must not start a second full pass after that one.
  it("admits one nightly pass per household date, whatever became of it", async () => {
    const date = { householdDate: "2026-01-15" };
    const first = await launchMaintenanceRun(ctx.db, ctx.actor, date);
    expect(first.existing).toBe(false);
    const id = await resolveOrThrow(ctx.db, "run", first.runId);
    const setStatus = (set: Partial<typeof run.$inferInsert>) =>
      getDb(ctx.db).update(run).set(set).where(eq(run.id, id));
    const passes = () =>
      getDb(ctx.db)
        .select({ id: run.id, status: run.status })
        .from(run)
        .where(eq(run.purpose, "maintenance"));

    await setStatus({ status: "paused_auth", failureCode: "execution_limit" });
    expect(await launchMaintenanceRun(ctx.db, ctx.actor, date)).toEqual({
      runId: first.runId,
      existing: true,
    });
    expect(await passes()).toEqual([{ id, status: "paused_auth" }]);

    await setStatus({ status: "completed", failureCode: null });
    expect(await launchMaintenanceRun(ctx.db, ctx.actor, date)).toEqual({
      runId: first.runId,
      existing: true,
    });
    expect(await passes()).toEqual([{ id, status: "completed" }]);

    await setStatus({ status: "paused_auth", failureCode: "execution_limit" });
    const next = await launchMaintenanceRun(ctx.db, ctx.actor, {
      householdDate: "2026-01-16",
    });
    expect(next.existing).toBe(false);
    expect(next.runId).not.toBe(first.runId);
  });

  it("admits one pass when the same date's invocations overlap", async () => {
    const date = { householdDate: "2026-01-15" };
    const launches = await Promise.all([
      launchMaintenanceRun(ctx.db, ctx.actor, date),
      launchMaintenanceRun(ctx.db, ctx.actor, date),
    ]);
    expect(new Set(launches.map((entry) => entry.runId)).size).toBe(1);
    expect(launches.filter((entry) => !entry.existing)).toHaveLength(1);
  });

  // Failure mode (review): a pass parked on the AI budget held the one-active
  // slot, so no nightly pass drained the free backlogs while it waited.
  it("ends a budget-paused pass when the nightly launch starts a fresh one", async () => {
    const first = await launchMaintenanceRun(ctx.db, ctx.actor, "manual");
    const firstId = await resolveOrThrow(ctx.db, "run", first.runId);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "paused_auth", failureCode: "execution_limit" })
      .where(eq(run.id, firstId));
    // A member's Run now still sees the paused pass.
    expect(await launchMaintenanceRun(ctx.db, ctx.actor, "manual")).toEqual({
      runId: first.runId,
      existing: true,
    });
    const nightly = await launchMaintenanceRun(ctx.db, ctx.actor, {
      householdDate: "2026-01-15",
    });
    expect(nightly.existing).toBe(false);
    expect(nightly.runId).not.toBe(first.runId);
    const [ended] = await getDb(ctx.db)
      .select({ status: run.status, failureCode: run.failureCode })
      .from(run)
      .where(eq(run.id, firstId));
    expect(ended).toEqual({
      status: "needs_review",
      failureCode: "superseded_by_next_pass",
    });
  });

  it("resumes Stale Runs retention at its stored phase instead of re-running drained phases", async () => {
    const db = getDb(ctx.db);
    const [pending] = await db
      .insert(ask)
      .values({
        feature: "mailbox-triage",
        producer: "model",
        promptVersion: "1",
        inputHash: "syn-runs-step-pending",
        input: { feature: "mailbox-triage", input: { field: "brand" } },
        state: "answered",
        createdAt: new Date(),
      })
      .returning({ id: ask.id });
    await db.insert(answer).values({
      inputHash: "syn-runs-step-pending",
      feature: "mailbox-triage",
      producer: "model",
      promptVersion: "1",
      output: { ok: true },
      askId: pending!.id,
    });
    const fieldOf = async () =>
      (
        await db
          .select({ field: answer.field })
          .from(answer)
          .where(eq(answer.inputHash, "syn-runs-step-pending"))
      )[0]?.field;
    const page = (cursor: unknown) =>
      maintenanceStepDrivers().runs.page(
        fromPartial({ db: ctx.db, step: { cursor } }),
      );
    const state = {
      phase: "retention",
      expireAfter: null,
      expired: 0,
      reconciled: 0,
      answerIdentitiesBackfilled: 0,
      asksPruned: 0,
      answersPruned: 0,
      aiUsageRolledUp: 0,
      runInputsStripped: 0,
      runProgressCompacted: 0,
      gateRetries: 0,
    };

    // Stored past the backfill, the page never re-inspects Answers.
    const resumed = await page({
      ...state,
      retention: { phase: "answers", after: null },
    });
    expect(resumed).toMatchObject({
      kind: "progress",
      cursor: null,
      done: true,
    });
    expect(await fieldOf()).toBeNull();

    // A cursor stored before retention phases existed starts at the backfill.
    const legacy = await page(state);
    expect(legacy).toMatchObject({
      kind: "progress",
      delta: { done: 1 },
      cursor: null,
      done: true,
    });
    expect(await fieldOf()).toBe("brand");
  });
});
