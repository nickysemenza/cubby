import type { ActorContext } from "@cubby/schemas/context";
import {
  imageId,
  imageShortcode,
  runEntityId,
  type DeviceInstallId,
  type LedgerPartyId,
  type RunId,
  type UserId,
} from "@cubby/schemas/identifiers";
import {
  coordinatorModelFor,
  importRunAgentIdentity,
} from "@cubby/schemas/import-run-agent";
import {
  storedPhotoRunInput,
  type PhotoRunDefaults,
  type PhotoRunProcessor,
} from "@cubby/schemas/photo-import-run";
import {
  runPurpose,
  runShortcode,
  runTrigger,
} from "@cubby/schemas/purchase-import";
import { runTargetEntityKind } from "@cubby/schemas/run-fields";
import { PHOTO_RUN_IMAGE_LIMIT } from "@cubby/schemas/values/client-constants";
import { and, count, eq, inArray, sql } from "drizzle-orm";

import { retireCancelledImageProcessingJobs } from "~/domains/image-processing/server/repo/image-processing";
import {
  recordImportSightings,
  resolveDeviceSightingContext,
} from "~/domains/image/server/repo/image-sighting";
import type {
  PhotoImportFinalizeInput,
  PhotoImportFinalizeOutput,
} from "~/domains/photo-import/photo-import.contract";
import {
  photoRunImageOrder,
  withPhotoImportTransaction,
} from "~/domains/photo-import/server/repo/photo-import";
import {
  productionPhotoImportCommitPorts,
  sameStagedRow,
  verifyStagedImages,
  withBoundStagedImages,
  type PhotoImportCommitPorts,
} from "~/domains/photo-import/server/repo/photo-import-commit";
import { finalizeImportedImages } from "~/domains/photo-import/server/repo/photo-import-finalize";
import type {
  RunPurposeLifecycle,
  RunTargetRow,
} from "~/domains/run/server/repo/purpose-lifecycle";
import {
  assertRunActive,
  loadRunScope,
  loadRunScopeByShortcode,
} from "~/domains/run/server/repo/run-control";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  image,
  ledgerParty,
  photoRunImage,
  run as runTable,
  user,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { advancePhotoRunQuietly } from "./lifecycle";
import { schedulePhotoRunImageProcessing } from "./photo-run-schedule";

export {
  startGuardedPhotoCoordinator,
  startPhotoInventoryCoordinator,
} from "./photo-run-coordinator";

export type StartPhotoInventoryRunInput = {
  /** The household member the photos belong to; defaults to the creator's own party. */
  ledgerPartyId?: LedgerPartyId;
  actorUserId: UserId;
  notes?: string;
  defaults?: PhotoRunDefaults;
  /**
   * The per-Run grouping choice and first upload batch. Omitted only by
   * fixtures of the legacy manual flow, which keeps a null `Run.input`.
   */
  grouping?: {
    processor: PhotoRunProcessor;
    clientBatchId: string;
    imageCount: number;
  };
  /** The initiating install (`X-Cubby-Device`); never an executor. */
  deviceId?: DeviceInstallId | null;
};

/** `Run.clientKey` of a photo Run: its first batch id makes createRun replay-safe. */
const photoRunClientKey = (clientBatchId: string) =>
  `photo-run:${clientBatchId}`;

/**
 * A photo-inventory run has no vendor and no upfront targets: the native app
 * bulk-uploads photos into it via `stage`/`finalize`, an agent works the
 * queue afterward. The owning `ledgerParty`
 * and the creating actor can differ (a member photographing a shared or
 * another member's belongings), so the actor snapshot is always the
 * *creator's* own identity, resolved independently of the chosen owner.
 */
export async function startPhotoInventoryRun(
  db: Database,
  input: StartPhotoInventoryRunInput,
) {
  return withTransaction(db, async (tx) => {
    if (input.grouping) {
      const [existing] = await tx
        .select({
          id: runTable.id,
          shortcode: runTable.shortcode,
          actorUserId: runTable.actorUserId,
        })
        .from(runTable)
        .where(
          eq(
            runTable.clientKey,
            photoRunClientKey(input.grouping.clientBatchId),
          ),
        )
        .limit(1);
      if (existing) {
        if (existing.actorUserId !== input.actorUserId)
          throw new Error("This upload batch id belongs to another member");
        return {
          id: existing.id,
          publicId: runShortcode.parse(existing.shortcode),
        };
      }
    }
    const [actor] = await tx
      .select({
        actorUserId: ledgerParty.userId,
        actorName: user.name,
        actorEmail: user.email,
        actorLedgerPartyId: ledgerParty.id,
        actorLedgerPartyShortcode: ledgerParty.shortcode,
        actorLedgerPartyName: ledgerParty.name,
        actorLedgerPartyKind: ledgerParty.kind,
      })
      .from(user)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.userId, user.id),
          eq(ledgerParty.kind, "member"),
          notDeleted(ledgerParty),
        ),
      )
      .where(eq(user.id, input.actorUserId))
      .limit(1);
    if (!actor?.actorUserId)
      throw new Error("Photo inventory actor is not available");

    let ownerLedgerPartyId = actor.actorLedgerPartyId;
    if (
      input.ledgerPartyId &&
      input.ledgerPartyId !== actor.actorLedgerPartyId
    ) {
      const [owner] = await tx
        .select({ id: ledgerParty.id })
        .from(ledgerParty)
        .where(
          and(eq(ledgerParty.id, input.ledgerPartyId), notDeleted(ledgerParty)),
        )
        .limit(1);
      if (!owner)
        throw new Error("Photo inventory owner party is not available");
      ownerLedgerPartyId = owner.id;
    }

    const id = runEntityId.parse(crypto.randomUUID());
    const run = await insertWithShortcode(tx, "run", {
      id,
      ledgerPartyId: ownerLedgerPartyId,
      actorUserId: actor.actorUserId,
      actorName: actor.actorName,
      actorEmail: actor.actorEmail,
      actorLedgerPartyShortcode: actor.actorLedgerPartyShortcode,
      actorLedgerPartyName: actor.actorLedgerPartyName,
      actorLedgerPartyKind: actor.actorLedgerPartyKind,
      vendorId: null,
      vendorAccountId: null,
      purpose: runPurpose.enum.photo_inventory,
      coordinatorModel: coordinatorModelFor("photo_inventory"),
      trigger: runTrigger.enum.manual,
      cause: "member_request",
      notes: input.notes ?? null,
      agentSessionId: importRunAgentIdentity(id, "photo_inventory"),
      deviceId: input.deviceId ?? null,
      clientKey: input.grouping
        ? photoRunClientKey(input.grouping.clientBatchId)
        : null,
      input: input.grouping
        ? {
            kind: "photo_inventory",
            processor: input.grouping.processor,
            defaults: input.defaults ?? {
              stockIntent: "receive",
              locationId: null,
            },
            batches: [
              {
                clientBatchId: input.grouping.clientBatchId,
                imageCount: input.grouping.imageCount,
                positionOffset: 0,
                state: "open",
              },
            ],
          }
        : null,
    });
    return { id: run.id, publicId: run.shortcode };
  });
}

/**
 * Finalize a chunk of bulk-uploaded photos into a photo-inventory run: turn
 * each `stage`d image into a `PhotoRunImage` and activate it, then queue
 * describe/lift processing. Unlike the vendor-scoped run flows this is not
 * owner-fenced (`assertOwnedRun`) — any household member may finalize into a
 * shared photo-inventory run, so `actor` is accepted for parity with sibling
 * mutations but not consulted for authorization.
 */
export async function finalizePhotoRun(
  db: Database,
  input: PhotoImportFinalizeInput,
  actor: ActorContext,
  // Testability seam only: production always uses the default (R2 + real
  // image inspection), the same ports `commitPhotoImport` accepts.
  ports: PhotoImportCommitPorts = productionPhotoImportCommitPorts,
): Promise<PhotoImportFinalizeOutput> {
  const scope = await loadRunScopeByShortcode(db, input.runId);
  if (scope.public.purpose !== "photo_inventory") {
    throw createAppError(
      "RUN_CONTROL_UNSUPPORTED",
      "Import run is not a photo-inventory run",
    );
  }
  assertRunActive(scope.public.status);
  // The upload barrier: a chosen-processor Run takes new photos only inside
  // the named, still-open batch. Checked here for a clear early error, and
  // again atomically where the targets are inserted.
  const [runInput] = await getDb(db)
    .select({ input: runTable.input })
    .from(runTable)
    .where(eq(runTable.id, scope.public.runId))
    .limit(1);
  const photoInput = storedPhotoRunInput.parse(runInput?.input ?? null);
  if (photoInput && !input.clientBatchId)
    throw new Error(
      `Photo run ${input.runId} needs the clientBatchId these photos were admitted under`,
    );
  if (
    photoInput &&
    !photoInput.batches.some(
      (batch) => batch.clientBatchId === input.clientBatchId,
    )
  )
    throw new Error(
      `Upload batch ${input.clientBatchId} was never admitted to ${input.runId}`,
    );

  const detailByShortcode = new Map(
    input.images.map((item) => [
      // SAFETY: widening the branded ImageShortcode to plain string so this
      // map can be looked up by ImportImageRow.shortcode (unbranded) below.
      item.imageId as string,
      { position: item.position, sha256: item.sha256 },
    ]),
  );

  // Same preflight seam `commitPhotoImport` uses: bytes/dimensions are
  // verified outside the transaction so R2 failures never hold locks.
  // `stage` already decided reuse for an exact-hash match, so finalize
  // always allows it.
  const staged = await verifyStagedImages(
    db,
    input.images.map((item) => ({
      imageId: item.imageId,
      sha256: item.sha256,
      width: item.width,
      height: item.height,
    })),
    { reuseAllowed: true },
    ports,
  );

  const finalizeInTransaction = () =>
    withPhotoImportTransaction(db, async (transactionDb) => {
      const imageCodes = staged.map((entry) => entry.row.shortcode);
      const lockedRows = await ports.lockImages(transactionDb, imageCodes);
      const lockedByCode = new Map(
        lockedRows.map((row) => [row.shortcode, row] as const),
      );
      if (lockedByCode.size !== imageCodes.length) {
        throw new Error(
          "One or more staged images disappeared before finalize",
        );
      }
      const lockedStaged = staged.map((entry) => {
        const locked = lockedByCode.get(entry.row.shortcode);
        if (!locked || !sameStagedRow(locked, entry.row)) {
          throw new Error(
            `Staged image ${entry.row.shortcode} changed while it was ` +
              "being finalized",
          );
        }
        return { ...entry, row: locked };
      });

      // Review and the grouping agent read a whole Run at once and stop at
      // the limit, so a photo past it would upload but never be imported.
      // The lock serializes concurrent chunks of the same Run for the count.
      const targeted = new Set(
        (
          await getDb(transactionDb)
            .select({ imageId: photoRunImage.imageId })
            .from(photoRunImage)
            .where(eq(photoRunImage.runId, scope.public.runId))
        ).map((row) => row.imageId),
      );
      const adding = lockedStaged.filter(
        (entry) => !targeted.has(imageId.parse(entry.row.id)),
      ).length;
      // A replay of already-targeted photos is harmless after the seal; new
      // photos need their batch still open at this instant. The guarded
      // write holds the Run row until commit, so a seal or dispatch that
      // races it waits and then sees these targets.
      if (photoInput && adding > 0) {
        const [open] = await getDb(transactionDb)
          .update(runTable)
          .set({ updatedAt: new Date() })
          .where(
            and(
              eq(runTable.id, scope.public.runId),
              sql`${runTable.input} @> ${JSON.stringify({
                batches: [
                  { clientBatchId: input.clientBatchId, state: "open" },
                ],
              })}::jsonb`,
            ),
          )
          .returning({ id: runTable.id });
        if (!open)
          throw new Error(
            `Upload batch ${input.clientBatchId} is sealed; admit a new batch for more photos`,
          );
      }
      if (targeted.size + adding > PHOTO_RUN_IMAGE_LIMIT) {
        throw new Error(
          `Photo run ${input.runId} holds at most ${PHOTO_RUN_IMAGE_LIMIT} photos: ` +
            `it has ${targeted.size} and this upload adds ${adding}. ` +
            "Start a new run for the rest.",
        );
      }

      const inserted = await getDb(transactionDb)
        .insert(photoRunImage)
        .values(
          lockedStaged.map((entry) => {
            const detail = detailByShortcode.get(entry.row.shortcode);
            return {
              runId: scope.public.runId,
              imageId: imageId.parse(entry.row.id),
              position: detail?.position ?? 0,
              state: "pending" as const,
              targetFingerprint: detail?.sha256 ?? entry.integrity.sha256,
            };
          }),
        )
        // Conflicts land on the `(runId, entityId)` unique index — a
        // retried chunk re-selecting an already-targeted image is a no-op,
        // not a failure. The bare form matches every constraint on the
        // table, same as `persistLocalImageAnalysis`'s idempotent upsert.
        .onConflictDoNothing()
        .returning({ entityId: photoRunImage.imageId });
      const insertedIds = new Set(inserted.map((row) => row.entityId));

      await finalizeImportedImages(transactionDb, {
        runId: scope.public.runId,
        pending: lockedStaged.map(({ row, integrity, boundKey }) => ({
          row,
          integrity,
          boundKey,
        })),
        analyses: [],
      });

      const allIds = lockedStaged.map((entry) => entry.row.id);
      await getDb(transactionDb)
        .update(image)
        .set({ source: "own", sourceEvidence: null })
        .where(and(inArray(image.id, allIds), eq(image.source, "unknown")));

      const library = input.images.flatMap((item) => {
        const locked = lockedByCode.get(item.imageId);
        return item.library && locked
          ? [{ imageId: imageId.parse(locked.id), sighting: item.library }]
          : [];
      });
      const sightingContext = library.length
        ? await resolveDeviceSightingContext(
            transactionDb,
            actor.deviceId,
            actor.userId,
          )
        : null;
      if (sightingContext)
        await recordImportSightings(
          transactionDb,
          sightingContext,
          library,
          actor,
        );

      return {
        finalizedIds: lockedStaged
          .filter((entry) => insertedIds.has(imageId.parse(entry.row.id)))
          .map((entry) => entry.row.shortcode),
        alreadyFinalizedIds: lockedStaged
          .filter((entry) => !insertedIds.has(imageId.parse(entry.row.id)))
          .map((entry) => entry.row.shortcode),
      };
    });
  // Verified bytes were copied to server-owned keys; the commit retires the
  // staged objects, a rollback retires the copies.
  const { finalizedIds, alreadyFinalizedIds } = await withBoundStagedImages(
    staged,
    ports,
    finalizeInTransaction,
  );

  // Replayed photos too: job identity makes this a no-op for scheduled work
  // and repairs a finalize whose scheduling never ran.
  const submission = await schedulePhotoRunImageProcessing(
    db,
    scope.public.runId,
    [...finalizedIds, ...alreadyFinalizedIds],
  );
  await advancePhotoRunQuietly(db, scope.public.runId);

  return {
    finalized: finalizedIds.map((code) => imageShortcode.parse(code)),
    alreadyFinalized: alreadyFinalizedIds.map((code) =>
      imageShortcode.parse(code),
    ),
    submissionId: submission.publicId,
  };
}

/** Photo coordination reads only its explicit pending image targets. */
export async function claimPhotoInventoryWork(db: Database, runId: RunId) {
  const scope = await loadRunScope(db, runId);
  if (scope.public.purpose !== "photo_inventory")
    throw new Error("Photo work selection requires a photo inventory run");
  if (scope.public.status === "paused_auth")
    return { kind: "paused_auth" as const };
  if (scope.public.status === "paused_offline")
    return { kind: "paused_offline" as const };
  assertRunActive(scope.public.status);
  const [run] = await getDb(db)
    .select({ notes: runTable.notes })
    .from(runTable)
    .where(eq(runTable.id, scope.public.runId))
    .limit(1);
  const [pending] = await getDb(db)
    .select({ count: count() })
    .from(photoRunImage)
    .where(
      and(
        eq(photoRunImage.runId, scope.public.runId),
        eq(photoRunImage.state, "pending"),
      ),
    );
  return pending?.count
    ? {
        kind: "photo_inventory" as const,
        runId: scope.public.shortcode,
        pendingImages: pending.count,
        notes: run?.notes ?? null,
      }
    : { kind: "none" as const };
}

/** Every photo of the Run in review order; its state decides what a retry carries. */
function photoRunTargets(
  client: DrizzleClient | DrizzleTransaction,
  runId: RunId,
): Promise<RunTargetRow[]> {
  return client
    .select({
      id: photoRunImage.id,
      entityKind: sql<"image">`${runTargetEntityKind.enum.image}`,
      entityId: photoRunImage.imageId,
      entityCode: image.shortcode,
      workKey: photoRunImage.workKey,
      position: photoRunImage.position,
      vendorAccountId: sql<null>`NULL`,
      vendorAccountCode: sql<null>`NULL`,
      vendorAccountLabel: sql<null>`NULL`,
      sourceKind: sql<null>`NULL`,
      sourceExternalKey: sql<null>`NULL`,
      targetFingerprint: photoRunImage.targetFingerprint,
      state: photoRunImage.state,
      outcome: photoRunImage.outcome,
      warning: photoRunImage.skipReason,
      diff: photoRunImage.commitReceipt,
      completedAt: photoRunImage.completedAt,
    })
    .from(photoRunImage)
    .innerJoin(image, eq(image.id, photoRunImage.imageId))
    .where(eq(photoRunImage.runId, runId))
    .orderBy(...photoRunImageOrder());
}

/** A successor reprocesses the carried photos from `pending`. */
export const photoRunLifecycle: RunPurposeLifecycle = {
  targets: photoRunTargets,
  cancelled: async (tx, { runId }) => {
    await retireCancelledImageProcessingJobs(tx, { runId });
  },
  handOff: async (tx, { to, carried }) => {
    if (!carried.length) return;
    await tx.insert(photoRunImage).values(
      carried.map((target) => ({
        runId: to,
        imageId: imageId.parse(target.entityId),
        workKey: target.workKey,
        position: target.position,
        targetFingerprint: target.targetFingerprint,
        state: "pending" as const,
      })),
    );
  },
};
