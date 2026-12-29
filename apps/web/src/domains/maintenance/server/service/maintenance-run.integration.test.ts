import {
  imageId,
  type LedgerPartyId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { importRunAgentIdentity } from "@cubby/schemas/import-run-agent";
import { runStepDeclaration } from "@cubby/schemas/run-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import {
  countImagesStaleMetadata,
  createUploadedImageRecord,
  getImageMetadataExtractionRow,
} from "~/domains/image/server/repo/image";
import { applyImageMetadataExtraction } from "~/domains/image/server/repo/image-metadata";
import { extractImageMetadata } from "~/domains/image/server/service/image-metadata";
import type { ExtractImageMetadataPorts } from "~/domains/image/server/service/image-metadata-extraction.service";
import { startAgentRunFixture } from "~/domains/purchase-import/server/service/import-run.fixtures";
import { readRunSteps } from "~/domains/run/server/repo/run-step";
import {
  advanceStepRun as advanceStepRunImplementation,
  retryRunStep,
  type StepPlan,
} from "~/domains/run/server/service/step-run";
import * as usdaRelease from "~/domains/usda-release/server/service/client";
import { runScheduledJobNow } from "~/domains/work/server/service/run-scheduled-job-now";
import { householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import * as cfEnv from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { image, run } from "~/server/db/schema";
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
import { parseBackgroundJobMessage } from "~/server/worker/background-jobs";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";

import {
  maintenanceStepDrivers,
  RETIRE_COORDINATORS_AFTER_MS,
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

  it("keeps the retirement count and cursor when a later batch fails and retries", async () => {
    const db = getDb(ctx.db);
    await db.execute(sql`DELETE FROM "SearchDocument"`);
    const ids: string[] = [];
    for (const name of ["Synthetic first orphan", "Synthetic second orphan"]) {
      const { entityId } = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name }),
        ctx.actor,
      );
      await refreshSearchDocument(ctx.db, "product", entityId);
      await db.execute(sql`DELETE FROM "Product" WHERE id = ${entityId}::uuid`);
      ids.push(entityId);
    }
    const [first, later] = ids.toSorted();
    await db.execute(sql`
      UPDATE "SearchDocument" SET body = 'Synthetic retirement failure'
      WHERE "entityId" = ${later}::uuid
    `);
    await db.execute(sql`
      ALTER TABLE "SearchDocument" ADD CONSTRAINT synthetic_retirement_failure
      CHECK (body <> 'Synthetic retirement failure' OR "deletedAt" IS NULL) NOT VALID
    `);

    const id = await startPass();
    const drivers = only("derived-refresh", {
      searchCleanup: { pageSize: 1, maxBatches: 10 },
    });
    const params = { runId: id, attempt: await attemptOf(id) };
    await expect(
      advanceStepRun(ctx.db, params, drivers),
    ).resolves.toMatchObject({
      kind: "continue",
    });
    const checkpoint = {
      done: 1,
      pages: 1,
      cursor: { entityKind: "product", entityId: first },
    };
    expect((await readRunSteps(ctx.db, id))[0]).toMatchObject(checkpoint);

    await expect(
      advanceStepRun(ctx.db, params, drivers),
    ).rejects.toHaveProperty(
      "cause.constraint",
      "synthetic_retirement_failure",
    );
    expect((await readRunSteps(ctx.db, id))[0]).toMatchObject(checkpoint);
    await db.execute(sql`
      ALTER TABLE "SearchDocument" DROP CONSTRAINT synthetic_retirement_failure
    `);
    await drive(id, drivers);
    expect((await readRunSteps(ctx.db, id))[0]).toMatchObject({
      state: "done",
      done: 2,
      cursor: null,
    });
    const retired = await db.execute<{ entityId: string }>(sql`
      SELECT "entityId"::text AS "entityId" FROM "SearchDocument"
      WHERE "deletedAt" IS NOT NULL ORDER BY "SearchDocument"."entityId"
    `);
    expect(retired.rows.map((row) => row.entityId)).toEqual([first, later]);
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
    expect(
      queue.messages.filter(
        (message) =>
          "kind" in message &&
          message.kind === "run_step" &&
          message.purpose === "maintenance",
      ),
    ).toHaveLength(1);

    const getByName = vi.fn();
    const coordinatorBinding = vi
      .spyOn(cfEnv, "getPurchaseImportRunAgentNamespace")
      .mockReturnValue(fromPartial({ getByName }));
    try {
      const id = await runIdOf(first.runId);
      await drive(id, only("coordinators", {}));
      expect((await readRunSteps(ctx.db, id))[0]).toMatchObject({
        state: "done",
        done: 0,
        failed: 0,
      });
      expect(coordinatorBinding).toHaveBeenCalledTimes(1);
      expect(getByName).not.toHaveBeenCalled();
    } finally {
      coordinatorBinding.mockRestore();
    }
  });

  it("retires settled terminal coordinators older than 30 days across maintenance pages while protecting recent, needs_review, and researching Runs", async () => {
    expect(RETIRE_COORDINATORS_AFTER_MS).toBe(30 * 24 * 60 * 60 * 1000);
    const DAY_MS = 24 * 60 * 60 * 1000;
    const member: { id: LedgerPartyId } = await insertWithShortcode(
      ctx.db,
      "ledgerParty",
      {
        name: "Synthetic maintenance coordinator owner",
        kind: "member",
        userId: ctx.actor.userId,
      },
    );
    const seedAgentRun = async (
      status:
        | "completed"
        | "failed"
        | "cancelled"
        | "dispatch_failed"
        | "needs_review"
        | "running",
      ageDays: number,
    ) => {
      const started = await startAgentRunFixture(ctx.db, {
        ledgerPartyId: member.id,
      });
      await getDb(ctx.db)
        .update(run)
        .set({
          status,
          updatedAt: new Date(Date.now() - ageDays * DAY_MS),
        })
        .where(eq(run.id, started.id));
      return started.id;
    };

    const eligible = [
      await seedAgentRun("completed", 35),
      await seedAgentRun("failed", 34),
      await seedAgentRun("cancelled", 33),
      await seedAgentRun("dispatch_failed", 32),
      await seedAgentRun("completed", 31),
    ];
    const recent = await seedAgentRun("completed", 29);
    const needsReview = await seedAgentRun("needs_review", 45);
    const active = await seedAgentRun("running", 45);

    // Start the pass before attaching the researching Email so the pass-launch
    // orphan reaper does not clear it before the coordinators step runs.
    const id = await startPass();
    const holdingStarted = await startAgentRunFixture(ctx.db, {
      ledgerPartyId: member.id,
    });
    const holdingResearch = holdingStarted.id;
    await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: member.id,
      mailboxId: "synthetic-maintenance-mailbox",
      messageId: "synthetic-maintenance-researching",
      checksum: "b".repeat(64),
      status: "researching",
      runId: holdingResearch,
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "completed",
        updatedAt: new Date(Date.now() - 45 * DAY_MS),
      })
      .where(eq(run.id, holdingResearch));

    const destroyed = new Set<string>();
    const called: string[] = [];
    const coordinatorBinding = vi
      .spyOn(cfEnv, "getPurchaseImportRunAgentNamespace")
      .mockReturnValue(
        fromPartial({
          getByName: (agentId: string) => ({
            retire: async () => {
              called.push(agentId);
              if (destroyed.has(agentId)) return { disposed: true };
              destroyed.add(agentId);
              return { disposed: false };
            },
          }),
        }),
      );
    try {
      const kinds = await drive(
        id,
        only("coordinators", { pageSize: { coordinators: 2 } }),
      );
      // 5 eligible Runs at page size 2 drain across 3 maintenance step pages.
      expect(kinds).toEqual(["continue", "continue", "continue", "finished"]);
      expect((await readRunSteps(ctx.db, id))[0]).toMatchObject({
        state: "done",
        done: eligible.length,
        failed: 0,
      });
      for (const runId of eligible) {
        expect(await readRun(runId)).toMatchObject({
          retirementReason: "settled",
          retiredAt: expect.any(Date),
        });
      }
      for (const untouched of [recent, needsReview, active, holdingResearch]) {
        expect((await readRun(untouched))?.retiredAt).toBeNull();
      }
      expect([...new Set(called)]).toEqual(
        eligible.map((runId) => importRunAgentIdentity(runId, "mail_import")),
      );
    } finally {
      coordinatorBinding.mockRestore();
    }
  });

  it("keeps draining coordinator pages when one coordinator fails", async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const member: { id: LedgerPartyId } = await insertWithShortcode(
      ctx.db,
      "ledgerParty",
      {
        name: "Synthetic maintenance failure owner",
        kind: "member",
        userId: ctx.actor.userId,
      },
    );
    const seedCompleted = async (ageDays: number) => {
      const started = await startAgentRunFixture(ctx.db, {
        ledgerPartyId: member.id,
      });
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "completed",
          updatedAt: new Date(Date.now() - ageDays * DAY_MS),
        })
        .where(eq(run.id, started.id));
      return started.id;
    };

    const failing = await seedCompleted(36);
    const healthyFirstPage = await seedCompleted(35);
    const healthySecondPage = await seedCompleted(34);
    const failingAgent = importRunAgentIdentity(failing, "mail_import");

    const coordinatorBinding = vi
      .spyOn(cfEnv, "getPurchaseImportRunAgentNamespace")
      .mockReturnValue(
        fromPartial({
          getByName: (agentId: string) => ({
            retire: async () => {
              if (agentId === failingAgent)
                throw new Error("Synthetic maintenance DO failure");
              return { disposed: true };
            },
          }),
        }),
      );
    try {
      const id = await startPass();
      await drive(id, only("coordinators", { pageSize: { coordinators: 2 } }));
      const [step] = await readRunSteps(ctx.db, id);
      expect(step).toMatchObject({
        state: "failed",
        done: 2,
        failed: 1,
      });
      expect(step?.errors).toEqual([
        expect.objectContaining({
          ref: `run:${failing}`,
          message: expect.stringContaining("Synthetic maintenance DO failure"),
        }),
      ]);
      expect((await readRun(failing))?.retiredAt).toBeNull();
      expect((await readRun(healthyFirstPage))?.retiredAt).toBeInstanceOf(Date);
      expect((await readRun(healthySecondPage))?.retiredAt).toBeInstanceOf(
        Date,
      );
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

  it("keeps failed EXIF refs after the first publication hits a busy write gate", async () => {
    const first = await seedImage("busy-retry-first");
    const second = await seedImage("busy-retry-second");
    const objects = new Map<string, Uint8Array | null>([
      [first.key, null],
      [second.key, null],
    ]);
    const { ports } = storage(objects);
    const id = await startPass();
    const drivers = only("exif", { metadata: ports });
    await drive(id, drivers);
    objects.clear();

    let refused = false;
    const busy = only("exif", {
      metadata: {
        ...ports,
        apply: async () => {
          refused = true;
          const error = new Error("Synthetic busy write gate");
          error.name = "QueuedHouseholdGateBusyError";
          throw error;
        },
      },
    });
    await retryRunStep(ctx.db, id, "exif");
    await drive(id, busy);
    expect(refused).toBe(true);
    const [step] = await readRunSteps(ctx.db, id);
    expect(step?.failed).toBe(0);
    expect(new Set(step?.meta?.retryRefs)).toEqual(
      new Set([first, second].map(({ id }) => `image:${id}`)),
    );
    await getDb(ctx.db).execute(sql`
      UPDATE "RunStep" SET meta = meta - 'capacityUntil'
      WHERE "runId" = ${id} AND key = ${runStepDeclaration("maintenance", "exif")!.key}
    `);
    await drive(id, drivers);
    for (const entry of [first, second]) {
      expect(await imageRow(entry.id)).toMatchObject({
        metadataOutcome: null,
        metadataRevision: expect.any(Number),
      });
    }
    expect((await readRunSteps(ctx.db, id))[0]).toMatchObject({
      state: "done",
      done: 2,
      failed: 0,
    });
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

  // Failure mode: Run now answered "started" while the queued job found the
  // date's nightly pass already admitted and created nothing.
  it.each([
    {
      nightlyDates: [householdLocalDate(new Date())],
      triggers: ["scheduled", "manual"],
    },
    { nightlyDates: [], triggers: ["manual"] },
  ])(
    "starts one manual pass from Run now across clicks and redelivery: $triggers",
    async ({ nightlyDates, triggers }) => {
      const setCompleted = (id: RunId) =>
        getDb(ctx.db)
          .update(run)
          .set({ status: "completed" })
          .where(eq(run.id, id));
      const passes = () =>
        getDb(ctx.db)
          .select({ id: run.id, trigger: run.trigger })
          .from(run)
          .where(eq(run.purpose, "maintenance"))
          .orderBy(run.createdAt);
      for (const householdDate of nightlyDates) {
        const nightly = await launchMaintenanceRun(ctx.db, ctx.actor, {
          householdDate,
        });
        await setCompleted(await runIdOf(nightly.runId));
      }

      const clicks = await Promise.all([
        runScheduledJobNow(ctx.db, ctx.actor, "daily-maintenance"),
        runScheduledJobNow(ctx.db, ctx.actor, "daily-maintenance"),
      ]);
      expect(clicks).toHaveLength(2);
      expect(clicks).toContainEqual({ started: true, reason: "enqueued" });
      expect(clicks).toContainEqual({
        started: false,
        reason: "already_running",
      });
      const started = await passes();
      expect(started.map((pass) => pass.trigger)).toEqual(triggers);

      const jobs = queue.messages.filter(
        (message) => "kind" in message && message.kind === "scheduled_job",
      );
      expect(jobs).toEqual([
        expect.objectContaining({ jobKey: "daily-maintenance", manual: true }),
      ]);
      const job = parseBackgroundJobMessage(jobs[0])!;
      const usda = vi
        .spyOn(usdaRelease, "requestUsdaRelease")
        .mockReturnValue(fromPartial({}));
      try {
        await executeBackgroundJobV4(ctx.db, job);
        await setCompleted(started.at(-1)!.id);
        await executeBackgroundJobV4(ctx.db, job);
      } finally {
        usda.mockRestore();
      }
      expect(await passes()).toEqual(started);
    },
  );

  it("refuses Run now for maintenance outside a member's own session", async () => {
    await expect(
      runScheduledJobNow(
        ctx.db,
        { ...ctx.actor, agentId: "pi:synthetic" },
        "daily-maintenance",
      ),
    ).rejects.toThrow("requires the member's own session");
    expect(queue.messages).toEqual([]);
  });
});
