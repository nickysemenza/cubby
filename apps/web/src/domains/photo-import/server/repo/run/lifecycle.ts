import type { ActorContext } from "@cubby/schemas/context";
import type { ImageId, ImageShortcode } from "@cubby/schemas/identifiers";
import { runShortcode } from "@cubby/schemas/identifiers";
import {
  photoRunProcessor,
  runPushKind,
  storedPhotoRunInput,
  type PhotoInventoryRunInput,
  type PhotoRunProcessor,
} from "@cubby/schemas/photo-import-run";
import type { runStatus } from "@cubby/schemas/purchase-import";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { z } from "zod";

import {
  hasDueCloudImageJobsForPhotoRun,
  wakeCloudImageJobsAfterCommit,
} from "~/domains/image-processing/server/repo/cloud-image-wake";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import {
  assertPhotoRunReviewer,
  loadProposalRows,
  readPhotoRunReview,
} from "~/domains/photo-import/server/repo/run/proposals";
import {
  loadPhotoRun,
  loadRunImages,
} from "~/domains/photo-import/server/repo/run/run-state";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import type { Database } from "~/server/db";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  image,
  photoGroupProposal,
  photoRunImage,
  run as runTable,
  runPushRegistration,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { createLogger } from "~/server/observability/log";

import {
  AGENT_CONNECTION_REQUIRED,
  EXCLUDED_FAILED_DESCRIPTION_REASON,
  advancePhotoRunProgressWithRepair,
  advancePhotoRunQuietlyWithRepair,
  advancePhotoRunWithRepair,
  advancePhotoRunsForImageWithRepair,
} from "./photo-run-advance";
import { startPhotoInventoryCoordinator } from "./photo-run-coordinator";
import {
  DESCRIPTION_MISSING,
  awaitingDescription,
  derivePhotoRunProgress,
  readPhotoRunProgress,
} from "./photo-run-progress";
import { schedulePhotoRunImageProcessing } from "./photo-run-schedule";

export { EXCLUDED_FAILED_DESCRIPTION_REASON, readPhotoRunProgress };

type RunStatus = z.infer<typeof runStatus>;

const log = createLogger("photo-run-lifecycle");

/** Review and diagnostics share the Run and image roster used for its phase. */
export async function readPhotoRunSnapshot(db: Database, publicId: string) {
  const { run, images, review, roster, proposals, defaults } =
    await readPhotoRunReview(db, publicId);
  return {
    run,
    images,
    review,
    defaults,
    lifecycle: derivePhotoRunProgress(run, roster.ordered, proposals).lifecycle,
  };
}

export async function advancePhotoRun(db: Database, publicId: string) {
  return advancePhotoRunWithRepair(
    db,
    publicId,
    schedulePhotoRunImageProcessing,
  );
}

/** Description settlement advances each active photo Run that references this source. */
export async function advancePhotoRunsForImage(db: Database, imageId: ImageId) {
  return advancePhotoRunsForImageWithRepair(
    db,
    imageId,
    schedulePhotoRunImageProcessing,
  );
}

/** Best-effort advance for hooks whose own work already committed. */
export async function advancePhotoRunQuietly(
  db: Database,
  runId: string | null | undefined,
) {
  return advancePhotoRunQuietlyWithRepair(
    db,
    runId,
    schedulePhotoRunImageProcessing,
  );
}

type PhotoRunTransaction = Parameters<Parameters<typeof withTransaction>[1]>[0];
type PhotoRunInputChange<T> = {
  input: PhotoInventoryRunInput;
  result: T;
  set?: object;
  after?: (tx: PhotoRunTransaction) => Promise<void>;
};

export async function requirePhotoUploadMember(
  db: Database,
  actor: ActorContext,
) {
  requireMemberControl(actor);
  if (!(await currentMemberLedgerParty(db, actor)))
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Photo uploads require a household member",
    );
}

export function assertPhotoUploadOwner(
  run: Pick<
    Awaited<ReturnType<typeof loadPhotoRun>>,
    "actorUserId" | "deletedAt"
  >,
  actor: ActorContext,
) {
  if (run.deletedAt || run.actorUserId !== actor.userId)
    throw createAppError("RUN_NOT_FOUND", "Photo upload Run was not found");
}

export async function requireHostedPhotoGrouping(
  db: Database,
  actorUserId: string,
  processor: PhotoRunProcessor | null,
) {
  if (
    processor === "cubby" &&
    !(await findActivePurchaseAgentGrant(db, actorUserId))
  )
    throw createAppError("RUN_CONTROL_REFUSED", AGENT_CONNECTION_REQUIRED);
}

/**
 * Change a photo Run's input by compare-and-set on the input it read: a
 * concurrent change makes the update miss and the change is recomputed from
 * fresh state (no row lock is held while deciding). `after` runs in the same
 * transaction only when the swap won.
 */
async function updatePhotoRunInput<T>(
  db: Database,
  publicId: string,
  change: (
    run: Awaited<ReturnType<typeof loadPhotoRun>> & {
      input: PhotoInventoryRunInput;
    },
  ) => PhotoRunInputChange<T> | Promise<PhotoRunInputChange<T>>,
  uploadActor?: ActorContext,
): Promise<T> {
  if (uploadActor) await requirePhotoUploadMember(db, uploadActor);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const run = await loadPhotoRun(db, publicId);
    if (uploadActor) assertPhotoUploadOwner(run, uploadActor);
    if (!run.input?.processor)
      throw new Error(
        `Photo run ${publicId} predates per-Run grouping choice; start a new run`,
      );
    const read = run.input;
    const changed = await change({ ...run, input: read });
    if (changed.input === read && !changed.set && !changed.after)
      return changed.result;
    const validated = storedPhotoRunInput.safeParse(changed.input);
    if (!validated.success)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Photo run ${publicId} cannot store this change. A Run accepts at most 500 upload batches. Start a new photo import for additional batches.`,
      );
    const swapped = await withTransaction(db, async (tx) => {
      const [won] = await tx
        .update(runTable)
        .set({ ...changed.set, input: validated.data, updatedAt: new Date() })
        .where(
          // The decision read status and retirement too: a status change or
          // a coordinator retirement between read and write makes it retry.
          and(
            eq(runTable.id, run.id),
            sql`${runTable.input} = ${JSON.stringify(read)}::jsonb`,
            eq(runTable.status, run.status),
            uploadActor ? isNull(runTable.deletedAt) : undefined,
            // Retirement is permanent once set, so only its absence can change.
            run.retiredAt ? undefined : isNull(runTable.retiredAt),
          ),
        )
        .returning({ id: runTable.id });
      if (!won) return false;
      await changed.after?.(tx);
      await recordChange(tx, {
        kind: "source",
        categories: ["run"],
        // Photo Runs are member-started.
        ringFromBackground:
          changed.set !== undefined && "status" in changed.set,
      });
      return true;
    });
    if (swapped) return changed.result;
  }
  throw new Error(`Photo run ${publicId} kept changing; retry the request`);
}

/**
 * A photo Run takes another batch while open, stopped for review, or fully
 * approved (its committed and discarded groups stay frozen). Failed,
 * dispatch-failed, paused and cancelled Runs never reopen this way.
 */
const OPEN_FOR_UPLOAD: ReadonlySet<RunStatus> = new Set([
  "running",
  "needs_review",
  "completed",
]);

/**
 * Admit an upload batch. Replaying a `clientBatchId` returns its stored
 * offset and changes nothing. A new batch on a `cubby` Run starts a new
 * grouping generation: the dispatch generation is cleared (fencing the old
 * coordinator's proposal writes). Unapproved agent groups are dropped for
 * regrouping; member-reviewed, committed and discarded groups and their photos
 * stay intact.
 */
export async function admitPhotoRunBatch(
  db: Database,
  input: { runId: string; clientBatchId: string; imageCount: number },
  uploadActor?: ActorContext,
) {
  const admitted = await updatePhotoRunInput(
    db,
    input.runId,
    async (run) => {
      const existing = run.input.batches.find(
        (batch) => batch.clientBatchId === input.clientBatchId,
      );
      if (existing) {
        if (uploadActor && existing.imageCount !== input.imageCount)
          throw new Error(
            "This upload batch already has a different imageCount",
          );
        return {
          input: run.input,
          result: { positionOffset: existing.positionOffset },
        };
      }
      if (!OPEN_FOR_UPLOAD.has(run.status))
        throw new Error(
          `Photo run ${input.runId} is ${run.status} and cannot take more photos`,
        );
      // Retirement closes the operation ledger used by file uploads.
      // Native uploads into external runs need no coordinator or ledger.
      if (run.retiredAt && (run.input.processor === "cubby" || uploadActor))
        throw new Error(
          `Photo run ${input.runId} has finished and its grouping agent was retired; start a new photo import for these photos`,
        );
      if (uploadActor)
        await requireHostedPhotoGrouping(
          db,
          uploadActor.userId,
          run.input.processor,
        );
      const positionOffset = run.input.batches.reduce(
        (sum, batch) => sum + batch.imageCount,
        0,
      );
      const next: PhotoInventoryRunInput = {
        ...run.input,
        batches: [
          ...run.input.batches,
          {
            clientBatchId: input.clientBatchId,
            imageCount: input.imageCount,
            positionOffset,
            state: "open",
          },
        ],
      };
      const reopen = {
        status: "running",
        failureCode: null,
        endedAt: null,
      };
      const restoreUnresolved = async (tx: PhotoRunTransaction) => {
        await tx
          .update(photoRunImage)
          .set({ state: "pending", updatedAt: new Date() })
          .where(
            and(
              eq(photoRunImage.runId, run.id),
              eq(photoRunImage.state, "unresolved"),
            ),
          );
      };
      if (run.input.processor !== "cubby")
        return {
          input: next,
          result: { positionOffset },
          set: reopen,
          after: restoreUnresolved,
        };
      return {
        input: next,
        result: { positionOffset },
        set: {
          ...reopen,
          dispatchEventId: null,
          coordinatorStartedAt: null,
          dispatchError: null,
        },
        after: async (tx) => {
          await restoreUnresolved(tx);
          await tx
            .delete(photoGroupProposal)
            .where(
              and(
                eq(photoGroupProposal.runId, run.id),
                eq(photoGroupProposal.state, "proposed"),
                or(
                  isNull(photoGroupProposal.origin),
                  ne(photoGroupProposal.origin, "member"),
                ),
              ),
            );
        },
      };
    },
    uploadActor,
  );
  const lifecycle = await advancePhotoRun(db, input.runId);
  return {
    runId: runShortcode.parse(input.runId),
    clientBatchId: input.clientBatchId,
    positionOffset: admitted.positionOffset,
    lifecycle,
  };
}

/**
 * Close one batch (or, without `clientBatchId`, every open batch) after its
 * last finalize chunk or when its remaining photos were given up. Idempotent.
 */
export async function sealPhotoRunBatch(
  db: Database,
  input: { runId: string; clientBatchId?: string | undefined },
  uploadActor?: ActorContext,
) {
  const runId = await updatePhotoRunInput(
    db,
    input.runId,
    (run) => {
      if (
        input.clientBatchId &&
        !run.input.batches.some(
          (batch) => batch.clientBatchId === input.clientBatchId,
        )
      )
        throw new Error(
          `Upload batch ${input.clientBatchId} was never admitted to ${input.runId}`,
        );
      if (
        !run.input.batches.some(
          (batch) =>
            batch.state === "open" &&
            (!input.clientBatchId ||
              batch.clientBatchId === input.clientBatchId),
        )
      )
        return { input: run.input, result: run.id };
      return {
        input: {
          ...run.input,
          batches: run.input.batches.map((batch) =>
            !input.clientBatchId || batch.clientBatchId === input.clientBatchId
              ? { ...batch, state: "sealed" as const }
              : batch,
          ),
        },
        result: run.id,
      };
    },
    uploadActor,
  );
  let repairedAndWoke = false;
  const lifecycle = await advancePhotoRunWithRepair(
    db,
    input.runId,
    async (repairDb, targetRunId, imageCodes) => {
      const submission = await schedulePhotoRunImageProcessing(
        repairDb,
        targetRunId,
        imageCodes,
      );
      repairedAndWoke = submission.wokeCloudJobs;
      return submission;
    },
  );
  if (!repairedAndWoke && (await hasDueCloudImageJobsForPhotoRun(db, runId)))
    await wakeCloudImageJobsAfterCommit(db);
  return {
    runId: runShortcode.parse(input.runId),
    lifecycle,
  };
}

/**
 * Switch who groups the Run. Switching to `external` stops future automatic
 * dispatch; a coordinator already running is not interrupted. Switching to
 * `cubby` clears a recorded dispatch error so the advance retries.
 */
export async function setPhotoRunProcessor(
  db: Database,
  input: { runId: string; processor: PhotoRunProcessor },
) {
  await updatePhotoRunInput(db, input.runId, (run) => ({
    input: { ...run.input, processor: input.processor },
    result: null,
    set: run.dispatchEventId === null ? { dispatchError: null } : {},
  }));
  return advancePhotoRun(db, input.runId);
}

/**
 * Continue without photos whose description failed: each becomes a
 * `skipped` run target with {@link EXCLUDED_FAILED_DESCRIPTION_REASON}. The
 * Image and its bytes are kept, nothing is deleted, and a photo a live
 * proposed group still holds is refused rather than silently pulled out.
 */
export async function excludeFailedPhotoRunImages(
  db: Database,
  input: { runId: string; imageIds: readonly ImageShortcode[] },
) {
  await withTransactionDatabase(db, async (txDb) => {
    const run = await loadPhotoRun(txDb, input.runId);
    const tx = getDb(txDb);
    const [locked] = await tx
      .select({ status: runTable.status })
      .from(runTable)
      .where(and(eq(runTable.id, run.id), notDeleted(runTable)))
      .for("no key update");
    if (locked?.status !== "running")
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "The photo Run is no longer running",
      );

    // Match proposal and approval ordering (Run first). Finalize can
    // already hold an Image while waiting for this Run, so do not wait on
    // an Image lock here. Description completion also holds the Image.
    const codes = [...new Set(input.imageIds)];
    const lockedImages = await tx
      .select({ id: image.id })
      .from(image)
      .where(and(inArray(image.shortcode, codes), notDeleted(image)))
      .orderBy(asc(image.id))
      .for("no key update", { skipLocked: true });
    if (lockedImages.length !== codes.length)
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "A selected photo is unavailable or is being updated. Reload the Run and try again.",
      );

    const [roster, proposals] = await Promise.all([
      loadRunImages(txDb, run.id),
      loadProposalRows(txDb, run.id),
    ]);
    const targets = input.imageIds.map((id) => {
      const target = roster.byCode.get(id);
      if (!target || target.imageDeletedAt)
        throw new Error(`Photo ${id} is not in run ${input.runId}`);
      if (
        target.state !== "pending" ||
        target.descriptionReady ||
        target.cloudDescribe === null ||
        !DESCRIPTION_MISSING.has(target.cloudDescribe)
      )
        throw new Error(
          `Photo ${id} has no failed description to continue without`,
        );
      return target.imageId;
    });
    const held = new Set(targets);
    for (const group of proposals) {
      if (group.state !== "proposed") continue;
      const member = [...group.images, ...group.skip].find(({ imageId }) =>
        held.has(imageId),
      );
      if (member)
        throw new Error(
          `Photo ${roster.byId.get(member.imageId)?.shortcode} is in proposed group ${group.groupKey}; remove it from the group first`,
        );
    }
    await tx
      .update(photoRunImage)
      .set({
        state: "skipped",
        skipReason: EXCLUDED_FAILED_DESCRIPTION_REASON,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(photoRunImage.runId, run.id),
          eq(photoRunImage.state, "pending"),
          inArray(photoRunImage.imageId, targets),
        ),
      );
  });
  return advancePhotoRun(db, input.runId);
}

/**
 * Maintenance backstop for hooks that missed: a running `cubby` photo Run
 * not yet dispatched, a photo Run with an open Live Activity under 12 hours
 * old (whatever its status, so a final end is retried), and an open photo
 * Run with an active alert registration, get one advance per sweep.
 */
export async function advanceWaitingPhotoRuns(db: Database, limit = 10) {
  const rows = await getDb(db)
    .select({ shortcode: runTable.shortcode })
    .from(runTable)
    .where(
      and(
        eq(runTable.purpose, "photo_inventory"),
        notDeleted(runTable),
        or(
          and(
            eq(runTable.status, "running"),
            isNull(runTable.dispatchEventId),
            or(
              isNull(runTable.dispatchError),
              eq(runTable.dispatchError, AGENT_CONNECTION_REQUIRED),
            ),
            sql`${runTable.input}->>'processor' = ${photoRunProcessor.enum.cubby}`,
          ),
          sql`EXISTS (SELECT 1 FROM ${runPushRegistration} WHERE ${runPushRegistration.runId} = ${runTable.id} AND ${runPushRegistration.kind} = ${runPushKind.enum.live_activity} AND ${runPushRegistration.endedAt} IS NULL AND ${runPushRegistration.createdAt} > now() - interval '12 hours')`,
          and(
            inArray(runTable.status, ["running", "needs_review"]),
            sql`EXISTS (SELECT 1 FROM ${runPushRegistration} WHERE ${runPushRegistration.runId} = ${runTable.id} AND ${runPushRegistration.kind} = ${runPushKind.enum.alert} AND ${runPushRegistration.endedAt} IS NULL)`,
          ),
        ),
      ),
    )
    // Vary the priority each minute so the same waiting Runs do not keep
    // displacing ready Runs and Activities that still need their last push.
    .orderBy(
      sql`hashtext(${runTable.id}::text || date_trunc('minute', now())::text)`,
      asc(runTable.id),
    )
    .limit(limit);
  for (const row of rows)
    await advancePhotoRun(db, row.shortcode).catch((error: unknown) =>
      log.error("photo run advance failed", { runId: row.shortcode, error }),
    );
  return rows.length;
}

/** The browser and native clients start the same idempotent coordinator. */
export async function startPhotoGroupingForActor(
  db: Database,
  actorContext: ActorContext,
  actorUserId: string,
  runId: string,
) {
  await assertPhotoRunReviewer(db, actorContext, runId);
  const { run, images } = await readPhotoRunProgress(db, runId);
  const choice = run.input;
  if (choice?.processor === "external")
    throw new Error(
      "This Run uses a Claude/Codex handoff; Cubby does not group its photos",
    );
  if (choice?.processor) {
    await getDb(db)
      .update(runTable)
      .set({ dispatchError: null, updatedAt: new Date() })
      .where(
        and(
          eq(runTable.shortcode, runShortcode.parse(runId)),
          isNull(runTable.dispatchEventId),
          isNotNull(runTable.dispatchError),
        ),
      );
    const {
      run: updatedRun,
      images: updatedImages,
      lifecycle,
    } = await advancePhotoRunProgressWithRepair(
      db,
      runId,
      schedulePhotoRunImageProcessing,
    );
    if (lifecycle.dispatchError) throw new Error(lifecycle.dispatchError);
    return {
      runId: updatedRun.shortcode,
      started: Boolean(updatedRun.dispatchEventId),
      waitingForAnalysis: updatedImages.filter(
        (image) =>
          image.state === "pending" && awaitingDescription(image, true),
      ).length,
    };
  }
  // Legacy Run (no processor choice): the original manual start.
  const grant = await findActivePurchaseAgentGrant(db, actorUserId);
  if (!grant) throw new Error("Connect the Cubby agent before grouping photos");
  const waitingForAnalysis = images.filter(
    (image) => image.state === "pending" && awaitingDescription(image, false),
  ).length;
  if (waitingForAnalysis > 0)
    return { runId, started: false, waitingForAnalysis };
  const started = await startPhotoInventoryCoordinator(db, {
    publicId: runId,
    actorUserId,
  });
  return {
    runId: started.publicId,
    started: started.created,
    waitingForAnalysis: 0,
  };
}
