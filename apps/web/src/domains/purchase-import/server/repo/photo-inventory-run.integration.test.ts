import {
  imageId as parseImageId,
  runEntityId as parseRunId,
  runShortcode,
  shortcode,
} from "@cubby/schemas/identifiers";
import {
  coordinatorModelFor,
  importRunAgentIdentity,
} from "@cubby/schemas/import-run-agent";
import { PHOTO_RUN_IMAGE_LIMIT } from "@cubby/schemas/values/client-constants";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { productionPhotoImportCommitPorts } from "~/domains/photo-import/server/repo/photo-import-commit";
import {
  finalizePhotoRun,
  startPhotoInventoryCoordinator,
  startPhotoInventoryRun,
} from "~/domains/photo-import/server/repo/run/photo-run";
import { loadPhotoRun } from "~/domains/photo-import/server/repo/run/run-state";
import { readRun } from "~/domains/run/server/repo/run";
import {
  controlRun,
  loadRunScope,
} from "~/domains/run/server/repo/run-control";
import { loadRunDetail } from "~/domains/run/server/repo/run-detail";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { imageProcessingJob } from "~/server/db/image-processing-schema";
import {
  aiUsage,
  image,
  run as runTable,
  photoRunImage,
} from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { createMcpServer } from "~/server/mcp/server";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";
import { createImageFixture } from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";
import { seedRunFinding } from "~/server/testing/run-finding.fixtures";

import { coordinatorRetired } from "./run-retirement";

describe("photo import finalize", () => {
  const ctx = withTestDb();
  let backgroundQueue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    backgroundQueue = captureBackgroundQueue();
  });
  afterEach(() => {
    backgroundQueue.restore();
  });

  const createMember = () =>
    insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Finalize test member",
      kind: "member",
      userId: ctx.actor.userId,
    });

  const startRun = async () => {
    await createMember();
    const run = await startPhotoInventoryRun(ctx.db, {
      actorUserId: ctx.actor.userId,
    });
    return { ...run, publicId: runShortcode.parse(run.publicId) };
  };

  it("gives the agent a bounded run and owner read through MCP", async () => {
    const run = await startRun();
    const server = createMcpServer();
    const entityKernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const response = await callMcpTool(
      server,
      "run_read",
      { action: "run_context", input: { runId: run.publicId } },
      kernelRequestContext(entityKernel),
      { entityKernel },
    );

    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      runId: run.publicId,
      images: [],
      ledgerPartyId: expect.stringMatching(/^LPY-/),
    });
  });

  // An MCP client follows a run by its targets' outcomes: two photos that
  // share a filename must stay distinguishable, and no storage uuid (a
  // finding's row id) may cross the MCP boundary.
  it("reports each target's outcome by its public code over MCP", async () => {
    const run = await startRun();
    const photos = [];
    for (const position of [0, 1]) {
      const photo = await createImageFixture(ctx.db, `status-${position}`, {
        filename: "IMG_0001.jpg",
        sha256: String(position + 4).repeat(64),
      });
      photos.push(photo);
      await getDb(ctx.db)
        .insert(photoRunImage)
        .values({
          runId: run.id,
          imageId: parseImageId.parse(photo.id),
          position,
          state: position === 0 ? "completed" : "skipped",
          skipReason: position === 0 ? null : "Too blurry to identify",
          targetFingerprint: String(position + 6).repeat(64),
        });
    }
    const [party] = await getDb(ctx.db)
      .select({ id: runTable.ledgerPartyId })
      .from(runTable)
      .where(eq(runTable.id, run.id));
    const finding = await seedRunFinding(ctx.db, {
      runId: run.id,
      ledgerPartyId: party!.id!,
      entityId: run.id,
      entityKind: "run",
      kind: "synthetic_note",
      summary: "Synthetic status finding",
      evidenceFingerprint: "f".repeat(64),
    });
    const server = createMcpServer();
    const entityKernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const response = await callMcpTool(
      server,
      "run_read",
      { action: "work_snapshot", input: { runId: run.publicId } },
      kernelRequestContext(entityKernel),
      { entityKernel },
    );

    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      targets: [
        { targetShortcode: photos[0]!.shortcode, state: "completed" },
        {
          targetShortcode: photos[1]!.shortcode,
          state: "skipped",
          warning: "Too blurry to identify",
        },
      ],
      reportedWork: [{ id: finding.id, summary: "Synthetic status finding" }],
    });
    const { reportedWork, ...rest } = z
      .looseObject({ reportedWork: z.array(z.looseObject({ id: z.string() })) })
      .parse(response.structuredContent);
    const withoutHandles = {
      ...rest,
      reportedWork: reportedWork.map(({ id: _id, ...item }) => item),
    };
    expect(JSON.stringify(withoutHandles)).not.toMatch(
      /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/iu,
    );
  });

  // Every page stays in the coordinator's context for the rest of the run, so
  // a large run must be readable in bounded pages without URLs or timings.
  it("pages the agent's photo context in capture order", async () => {
    const run = await startRun();
    for (const position of [0, 1, 2]) {
      const photo = await createImageFixture(ctx.db, `page-${position}`, {
        status: "UPLOADED",
        sha256: String(position).repeat(64),
      });
      await getDb(ctx.db)
        .insert(photoRunImage)
        .values({
          runId: run.id,
          imageId: parseImageId.parse(photo.id),
          position,
          state: "pending",
          targetFingerprint: String(position).repeat(64),
        });
    }
    const server = createMcpServer();
    const entityKernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const page = async (cursor?: string) => {
      const response = await callMcpTool(
        server,
        "run_read",
        {
          action: "run_context",
          input: {
            runId: run.publicId,
            pageSize: 2,
            resultDetail: "full",
            cursor,
          },
        },
        kernelRequestContext(entityKernel),
        { entityKernel },
      );
      expect(response.isError).not.toBe(true);
      return z
        .object({
          totalImages: z.number(),
          nextCursor: z.string().nullable(),
          images: z.array(z.looseObject({ position: z.number().nullable() })),
        })
        .parse(response.structuredContent);
    };

    const first = await page();
    expect(first).toMatchObject({ totalImages: 3 });
    expect(first.images.map((image) => image.position)).toEqual([0, 1]);
    expect(Object.keys(first.images[0] ?? {}).sort()).toEqual([
      "capturedAt",
      "capturedAtOffsetMinutes",
      "describe",
      "description",
      "id",
      "position",
      "recognizedText",
      "targetState",
    ]);
    const last = await page(first.nextCursor ?? undefined);
    expect(last).toMatchObject({ totalImages: 3, nextCursor: null });
    expect(last.images.map((image) => image.position)).toEqual([2]);
  });

  /** Bytes/hash never touch real R2 — the same seam the commit integration
   * test uses to keep `verifyStagedImages`'s PENDING branch offline. */
  const pendingImagePorts = (sha256: string, size: number) => ({
    ...productionPhotoImportCommitPorts,
    getObject: async () => new Response(new Uint8Array(size)),
    upload: async () => {},
    deleteObject: async () => {},
    inspect: async () => ({
      contentType: "image/png",
      width: 16,
      height: 16,
      detectedContentType: "image/png",
      sha256,
      renderStatus: "verified" as const,
      storageStatus: "available" as const,
      verifiedAt: new Date(),
    }),
  });

  it("starts grouping only after a photo is finalized", async () => {
    const run = await startRun();
    await expect(
      startPhotoInventoryCoordinator(ctx.db, {
        publicId: run.publicId,
        actorUserId: ctx.actor.userId,
      }),
    ).rejects.toThrow("Upload and finalize photos");
  });

  it("starts a fresh run with the same photo inputs and independent pending targets", async () => {
    const original = await startRun();
    const photo = await createImageFixture(ctx.db, "replay-input", {
      status: "UPLOADED",
      sha256: "e".repeat(64),
    });
    await getDb(ctx.db)
      .insert(photoRunImage)
      .values({
        runId: original.id,
        imageId: parseImageId.parse(photo.id),
        position: 0,
        state: "completed",
        targetFingerprint: "e".repeat(64),
      });
    await getDb(ctx.db)
      .update(runTable)
      .set({
        status: "completed",
        startedAt: new Date("2026-09-20T08:00:00.000Z"),
        endedAt: new Date("2026-09-20T14:38:55.500Z"),
      })
      .where(eq(runTable.id, original.id));
    expect((await readRun(ctx.db, original.publicId))?.wallTime).toBe("6h 39m");
    await getDb(ctx.db).insert(aiUsage).values({
      runId: original.id,
      feature: "purchase_import_agent",
      provider: "fixture",
      model: "fixture-model",
      operation: "agent.photo_inventory",
      durationMs: 3_200,
    });
    expect((await loadRunDetail(ctx.db, original.publicId)).agentModelMs).toBe(
      3_200,
    );

    const restarted = await controlRun(ctx.db, ctx.actor, {
      runPublicId: original.publicId,
      action: "restart",
    });
    expect(restarted).toMatchObject({
      created: true,
      dispatchPurpose: "photo_inventory",
    });
    if (!("successorRunId" in restarted)) throw new Error("Missing new run");
    const [newRun] = await getDb(ctx.db)
      .select({
        predecessorRunId: runTable.predecessorRunId,
        dispatchEventId: runTable.dispatchEventId,
      })
      .from(runTable)
      .where(eq(runTable.id, parseRunId.parse(restarted.successorRunId)));
    expect(newRun?.predecessorRunId).toBe(original.id);
    expect(newRun?.dispatchEventId).toBeTruthy();
    const targets = await getDb(ctx.db)
      .select({
        runId: photoRunImage.runId,
        imageId: photoRunImage.imageId,
        state: photoRunImage.state,
      })
      .from(photoRunImage)
      .where(eq(photoRunImage.imageId, parseImageId.parse(photo.id)));
    expect(targets).toEqual(
      expect.arrayContaining([
        { runId: original.id, imageId: photo.id, state: "completed" },
        {
          runId: restarted.successorRunId,
          imageId: photo.id,
          state: "pending",
        },
      ]),
    );
  });

  it("finalizes a staged image: creates a target, activates it, and schedules processing", async () => {
    const run = await startRun();
    const sha256 = "a".repeat(64);
    const staged = await createImageFixture(ctx.db, "wardrobe-photo-1", {
      status: "PENDING",
      size: 16,
      sha256,
      width: 16,
      height: 16,
      renderStatus: null,
      storageStatus: "unverified",
      verifiedAt: new Date(),
    });

    const result = await finalizePhotoRun(
      ctx.db,
      {
        runId: run.publicId,
        images: [
          {
            imageId: staged.shortcode,
            position: 0,
            sha256,
            width: 16,
            height: 16,
          },
        ],
      },
      ctx.actor,
      pendingImagePorts(sha256, 16),
    );

    expect(result.finalized).toEqual([staged.shortcode]);
    expect(result.alreadyFinalized).toEqual([]);
    // A real submission id, not merely "some string" — production values
    // are minted as `'IPS-' || <hex uuid>`.
    expect(result.submissionId).toMatch(/^IPS-[0-9A-F]{32}$/u);

    const [imageRow] = await getDb(ctx.db)
      .select({ status: image.status, source: image.source })
      .from(image)
      .where(eq(image.id, staged.id));
    // Activation flips PENDING -> UPLOADED; `source` was "unknown" (the
    // fixture default) and finalize claims it for the household.
    expect(imageRow).toEqual({ status: "UPLOADED", source: "own" });

    const targets = await getDb(ctx.db)
      .select({
        state: photoRunImage.state,
        position: photoRunImage.position,
        targetFingerprint: photoRunImage.targetFingerprint,
      })
      .from(photoRunImage)
      .where(eq(photoRunImage.imageId, parseImageId.parse(staged.id)));
    expect(targets).toEqual([
      { state: "pending", position: 0, targetFingerprint: sha256 },
    ]);

    const jobs = await getDb(ctx.db)
      .select({ kind: imageProcessingJob.kind })
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.imageId, parseImageId.parse(staged.id)));
    expect(jobs.map((job) => job.kind).sort()).toEqual([
      "describe_image",
      "identify_image",
      "subject_lift",
    ]);
  });

  it("replays the same chunk as a no-op: alreadyFinalized, no duplicate target", async () => {
    const run = await startRun();
    const sha256 = "b".repeat(64);
    const staged = await createImageFixture(ctx.db, "wardrobe-photo-2", {
      status: "PENDING",
      size: 16,
      sha256,
      width: 16,
      height: 16,
      renderStatus: null,
      storageStatus: "unverified",
      verifiedAt: new Date(),
    });
    const input = {
      runId: run.publicId,
      images: [
        {
          imageId: staged.shortcode,
          position: 0,
          sha256,
          width: 16,
          height: 16,
        },
      ],
    };

    const first = await finalizePhotoRun(
      ctx.db,
      input,
      ctx.actor,
      pendingImagePorts(sha256, 16),
    );
    expect(first.finalized).toEqual([staged.shortcode]);

    const replay = await finalizePhotoRun(
      ctx.db,
      input,
      ctx.actor,
      pendingImagePorts(sha256, 16),
    );
    expect(replay.finalized).toEqual([]);
    expect(replay.alreadyFinalized).toEqual([staged.shortcode]);

    const targets = await getDb(ctx.db)
      .select({ id: photoRunImage.id })
      .from(photoRunImage)
      .where(eq(photoRunImage.imageId, parseImageId.parse(staged.id)));
    expect(targets).toHaveLength(1);
  });

  // Review and the grouping agent stop reading a Run at the limit, so a photo
  // past it must be refused at finalize rather than uploaded and never seen.
  it("refuses photos past the per-run limit", async () => {
    const run = await startRun();
    const filled = await Promise.all(
      Array.from({ length: PHOTO_RUN_IMAGE_LIMIT }, (_, index) =>
        createImageFixture(ctx.db, `limit-${index}`, { status: "UPLOADED" }),
      ),
    );
    await getDb(ctx.db)
      .insert(photoRunImage)
      .values(
        filled.map((photo, position) => ({
          runId: run.id,
          imageId: parseImageId.parse(photo.id),
          position,
          state: "pending" as const,
          targetFingerprint: `limit-${position}`,
        })),
      );
    const sha256 = "d".repeat(64);
    const extra = await createImageFixture(ctx.db, "limit-extra", {
      status: "PENDING",
      size: 16,
      sha256,
      width: 16,
      height: 16,
      renderStatus: null,
      storageStatus: "unverified",
      verifiedAt: new Date(),
    });

    await expect(
      finalizePhotoRun(
        ctx.db,
        {
          runId: run.publicId,
          images: [
            {
              imageId: extra.shortcode,
              position: 0,
              sha256,
              width: 16,
              height: 16,
            },
          ],
        },
        ctx.actor,
        pendingImagePorts(sha256, 16),
      ),
    ).rejects.toThrow(`holds at most ${PHOTO_RUN_IMAGE_LIMIT} photos`);
  });

  it("refuses a completed run", async () => {
    const run = await startRun();
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "completed" })
      .where(eq(runTable.shortcode, run.publicId));

    await expect(
      finalizePhotoRun(
        ctx.db,
        {
          runId: run.publicId,
          images: [
            {
              imageId: shortcode("IMG-4K7M"),
              position: 0,
              sha256: "c".repeat(64),
              width: 1,
              height: 1,
            },
          ],
        },
        ctx.actor,
      ),
    ).rejects.toThrow("fenced in status completed");
  });

  // The coordinator host admits a Run only through its agent scope and
  // retirement fence; a household owner keeps the member as the acting user.
  it("preserves the member's photo coordinator for an explicitly shared household owner", async () => {
    await createMember();
    const household = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic shared photo household",
      kind: "household",
    });
    const started = await startPhotoInventoryRun(ctx.db, {
      actorUserId: ctx.actor.userId,
      ledgerPartyId: household.id,
    });
    const scope = await loadRunScope(ctx.db, started.id);
    expect(scope).toMatchObject({
      actorUserId: ctx.actor.userId,
      ledgerPartyId: household.id,
      public: {
        purpose: "photo_inventory",
        agentId: importRunAgentIdentity(started.id, "photo_inventory"),
      },
    });
    expect(await coordinatorRetired(ctx.db, started.id)).toBe(false);
  });

  it("refuses a non-photo-inventory run", async () => {
    const party = await createMember();
    const otherRun = await insertWithShortcode(ctx.db, "run", {
      purpose: "account_sync",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Finalize test actor",
      actorEmail: "finalize-test-actor@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      trigger: "manual",
      agentSessionId: "finalize-test-non-photo-run",
    });

    await expect(
      finalizePhotoRun(
        ctx.db,
        {
          runId: runShortcode.parse(otherRun.shortcode),
          images: [
            {
              imageId: shortcode("IMG-4K7M"),
              position: 0,
              sha256: "d".repeat(64),
              width: 1,
              height: 1,
            },
          ],
        },
        ctx.actor,
      ),
    ).rejects.toThrow("account_sync forbids photo_commit");
  });

  it("refuses photo-only run_read actions on a purchase_repair Run with typed errors", async () => {
    const party = await createMember();
    const repairRun = await insertWithShortcode(ctx.db, "run", {
      purpose: "purchase_repair",
      coordinatorModel: coordinatorModelFor("purchase_repair"),
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Repair test actor",
      actorEmail: "repair-test-actor@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      trigger: "manual",
      agentSessionId: "photo-read-test-purchase-repair-run",
    });
    const repairCode = runShortcode.parse(repairRun.shortcode);
    const server = createMcpServer();
    const entityKernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );

    for (const args of [
      { action: "run_context", input: { runId: repairCode } },
      { action: "run_context", input: { runId: repairCode, remaining: true } },
      { action: "proposals", input: { runId: repairCode } },
    ]) {
      const response = await callMcpTool(
        server,
        "run_read",
        args,
        kernelRequestContext(entityKernel),
        { entityKernel },
      );
      expect(response.isError).toBe(true);
      expect(response.structuredContent).toBeUndefined();
      expect(response._meta).toMatchObject({
        "cubby/error": {
          code: "BAD_REQUEST",
          reason: "RUN_CONTROL_UNSUPPORTED",
          message: expect.stringContaining(
            `run_read.${args.action} only supports photo_inventory Runs (got purchase_repair)`,
          ),
        },
      });
      const text = JSON.stringify(response);
      expect(text).toContain("run_read.repair_context");
      expect(text).toContain("run_read.work_snapshot");
      expect(text).not.toContain("photo_commit");
    }

    const missing = await callMcpTool(
      server,
      "run_read",
      {
        action: "run_context",
        input: { runId: runShortcode.parse("RUN-4K7M") },
      },
      kernelRequestContext(entityKernel),
      { entityKernel },
    );
    expect(missing.isError).toBe(true);
    expect(missing._meta).toMatchObject({
      "cubby/error": {
        code: "NOT_FOUND",
        reason: "RUN_NOT_FOUND",
      },
    });

    // Write-side loader keeps its photo_commit capability guard unchanged.
    await expect(loadPhotoRun(ctx.db, repairCode)).rejects.toThrow(
      "forbids photo_commit",
    );
  });
});
