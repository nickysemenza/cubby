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
import type { StoredImageEmbeddedMetadata } from "@cubby/schemas/image";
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
import { z } from "zod";

import { retireCancelledImageProcessingJobs } from "~/domains/image-processing/server/repo/image-processing";
import { createPendingImageRecords } from "~/domains/image/server/repo/image";
import { applyImageMetadataExtraction } from "~/domains/image/server/repo/image-metadata";
import {
  recordImportSightings,
  resolveDeviceSightingContext,
} from "~/domains/image/server/repo/image-sighting";
import { presignStagedUpload } from "~/domains/image/server/repo/image-storage";
import type {
  PhotoImportFinalizeInput,
  PhotoImportFinalizeOutput,
  PhotoImportStageOutput,
  PhotoRunFinalizeUploadInput,
  PhotoRunStageUploadInput,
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
} from "~/domains/run/server/repo/run-control";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import { deleteStoredObjects, generateImageKey } from "~/server/clients/s3";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  image,
  ledgerParty,
  photoRunImage,
  run as runTable,
  runOperation,
  user,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  advancePhotoRunQuietly,
  assertPhotoUploadOwner,
  requireHostedPhotoGrouping,
  requirePhotoUploadMember,
} from "./lifecycle";
import { schedulePhotoRunImageProcessing } from "./photo-run-schedule";
import { loadPhotoRun } from "./run-state";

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
  /** Preflight hosted grouping for new runs created through member MCP. */
  memberUpload?: boolean;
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
      const clientKey = photoRunClientKey(input.grouping.clientBatchId);
      // The native journal and member MCP both replay by first-batch UUID.
      // Serialize the lookup and insert, including across member accounts.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${clientKey}, 0))`,
      );
      const [existing] = await tx
        .select({
          id: runTable.id,
          shortcode: runTable.shortcode,
          actorUserId: runTable.actorUserId,
          deletedAt: runTable.deletedAt,
          input: runTable.input,
        })
        .from(runTable)
        .where(eq(runTable.clientKey, clientKey))
        .limit(1);
      if (existing) {
        if (existing.actorUserId !== input.actorUserId)
          throw new Error("This upload batch id belongs to another member");
        if (input.memberUpload) {
          if (existing.deletedAt)
            throw createAppError(
              "RUN_NOT_FOUND",
              "Photo upload Run was not found",
            );
          const saved = storedPhotoRunInput.parse(existing.input);
          const firstBatch = saved?.batches[0];
          if (firstBatch?.imageCount !== input.grouping.imageCount)
            throw new Error(
              "This first upload batch already has a different imageCount",
            );
        }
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

    if (input.memberUpload && input.grouping)
      await requireHostedPhotoGrouping(
        db,
        actor.actorUserId,
        input.grouping.processor,
      );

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

const PHOTO_UPLOAD_KIND = "photo_run_upload";
const uploadOperationId = (batchId: string, clientId: string) =>
  `${PHOTO_UPLOAD_KIND}:${batchId}:${clientId}`;
const uploadReceipt = z.object({
  imageId: imageShortcode,
  sha256: z.string(),
  width: z.int(),
  height: z.int(),
});

async function loadUploadReceipts(
  db: Database,
  runId: RunId,
  batchId: string,
  clientIds: readonly string[],
) {
  const rows = await getDb(db)
    .select({
      operationId: runOperation.operationId,
      fingerprint: runOperation.inputFingerprint,
      result: runOperation.result,
    })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        eq(runOperation.kind, PHOTO_UPLOAD_KIND),
        eq(runOperation.state, "completed"),
        inArray(
          runOperation.operationId,
          clientIds.map((id) => uploadOperationId(batchId, id)),
        ),
      ),
    );
  return new Map(
    rows.map((row) => [
      row.operationId,
      { ...uploadReceipt.parse(row.result), fingerprint: row.fingerprint },
    ]),
  );
}

export async function stagePhotoRunUpload(
  db: Database,
  input: PhotoRunStageUploadInput,
  actor: ActorContext,
  presign = presignStagedUpload,
): Promise<PhotoImportStageOutput> {
  await requirePhotoUploadMember(db, actor);
  const clientIds = input.items.map((item) => item.clientId);
  if (new Set(clientIds).size !== clientIds.length)
    throw new Error("Each upload file needs a distinct clientId");

  const staged = await withPhotoImportTransaction(db, async (transactionDb) => {
    const tx = getDb(transactionDb);
    const [run] = await tx
      .select({
        id: runTable.id,
        actorUserId: runTable.actorUserId,
        deletedAt: runTable.deletedAt,
        retiredAt: runTable.retiredAt,
        status: runTable.status,
        input: runTable.input,
      })
      .from(runTable)
      .where(
        and(
          eq(runTable.shortcode, input.runId),
          eq(runTable.purpose, "photo_inventory"),
        ),
      )
      .for("no key update");
    if (!run)
      throw createAppError("RUN_NOT_FOUND", "Photo upload Run was not found");
    assertPhotoUploadOwner(run, actor);
    assertRunActive(run.status);
    if (run.retiredAt)
      throw new Error(
        "This Run has retired. Start a new photo import for these files",
      );
    const batch = storedPhotoRunInput
      .parse(run.input)
      ?.batches.find((batch) => batch.clientBatchId === input.clientBatchId);
    if (batch?.state !== "open")
      throw new Error(
        `Upload batch ${input.clientBatchId} must be admitted and open`,
      );

    const receipts = await loadUploadReceipts(
      transactionDb,
      run.id,
      input.clientBatchId,
      clientIds,
    );
    const newFiles = input.items.filter((item) => {
      const receipt = receipts.get(
        uploadOperationId(input.clientBatchId, item.clientId),
      );
      if (receipt && receipt.fingerprint !== JSON.stringify(item))
        throw new Error(
          `Upload clientId ${item.clientId} already describes a different file`,
        );
      return !receipt;
    });
    // The Run lock serializes staging across batches. A replay retains its original receipt.
    const hashes = new Set(newFiles.map((item) => item.sha256));
    if (hashes.size !== newFiles.length)
      throw new Error("Duplicate photo bytes. Stage each file once.");
    if (hashes.size) {
      const [duplicate] = await tx
        .select({ id: runOperation.operationId })
        .from(runOperation)
        .innerJoin(
          image,
          and(
            eq(
              image.shortcode,
              sql<string>`${runOperation.result}->>'imageId'`,
            ),
            notDeleted(image),
            inArray(image.status, ["PENDING", "UPLOADED"]),
          ),
        )
        .where(
          and(
            eq(runOperation.runId, run.id),
            eq(runOperation.kind, PHOTO_UPLOAD_KIND),
            eq(runOperation.state, "completed"),
            inArray(sql<string>`${runOperation.result}->>'sha256'`, [
              ...hashes,
            ]),
          ),
        )
        .limit(1);
      const [target] = await tx
        .select({ id: photoRunImage.id })
        .from(photoRunImage)
        .innerJoin(
          image,
          and(
            eq(image.id, photoRunImage.imageId),
            notDeleted(image),
            eq(image.status, "UPLOADED"),
          ),
        )
        .where(
          and(
            eq(photoRunImage.runId, run.id),
            inArray(photoRunImage.targetFingerprint, [...hashes]),
          ),
        )
        .limit(1);
      if (duplicate || target)
        throw new Error(
          "Photo already staged in this Run. Reuse its original batch and client ID.",
        );
    }
    const created = await createPendingImageRecords(
      transactionDb,
      newFiles.map((item) => ({
        ...item,
        key: generateImageKey(item.filename),
      })),
    );
    const operations = newFiles.map((item, i) => ({
      runId: run.id,
      operationId: uploadOperationId(input.clientBatchId, item.clientId),
      kind: PHOTO_UPLOAD_KIND,
      inputFingerprint: JSON.stringify(item),
      state: "completed" as const,
      result: {
        imageId: imageShortcode.parse(created[i]!.shortcode),
        sha256: item.sha256,
        width: item.width,
        height: item.height,
      },
    }));
    await insertOperation(tx, operations);
    for (const entry of operations)
      receipts.set(entry.operationId, {
        ...entry.result,
        fingerprint: entry.inputFingerprint,
      });

    const ordered = clientIds.map((clientId) => ({
      clientId,
      imageId: receipts.get(uploadOperationId(input.clientBatchId, clientId))!
        .imageId,
    }));
    const rows = await tx
      .select({
        code: image.shortcode,
        key: image.key,
        contentType: image.contentType,
        status: image.status,
      })
      .from(image)
      .where(
        and(
          inArray(
            image.shortcode,
            ordered.map(({ imageId }) => imageId),
          ),
          notDeleted(image),
        ),
      );
    const byCode = new Map(rows.map((row) => [row.code, row]));
    return ordered.map((item) => {
      const row = byCode.get(item.imageId);
      if (row?.status !== "PENDING" && row?.status !== "UPLOADED")
        throw new Error(
          `Staged photo ${item.imageId} is unavailable. Stage the file with a new clientId`,
        );
      return { ...item, row };
    });
  });

  // Signing happens after the staging receipt commits. A failed or
  // expired presign is refreshed against the same pending image on retry.
  return {
    items: await mapConcurrently(
      staged,
      4,
      async ({ clientId, imageId, row }) =>
        row.status === "UPLOADED"
          ? { kind: "existing", clientId, imageId }
          : {
              kind: "upload",
              clientId,
              imageId,
              key: row.key,
              url: getR2PublicUrl(row.key),
              uploadUrl: await presign(row),
            },
    ),
  };
}

type ReadUploadMetadata = (
  bytes: Uint8Array,
  contentType: string,
) => StoredImageEmbeddedMetadata | null;

async function verifyPhotoRunUploads(
  db: Database,
  images: PhotoRunFinalizeUploadInput["images"],
  ports: PhotoImportCommitPorts,
  readMetadata: ReadUploadMetadata,
) {
  const codes = images.map((item) => item.imageId);
  const rows = await ports.getImages(db, codes);
  const byCode = new Map(rows.map((row) => [row.shortcode, row]));
  if (byCode.size !== codes.length)
    throw new Error("Staged photos are unavailable");

  const replays = images
    .filter(
      (item) =>
        item.expectedCapture && byCode.get(item.imageId)?.status === "UPLOADED",
    )
    .map((item) => item.imageId);
  const stored = replays.length
    ? await getDb(db)
        .select({ code: image.shortcode, metadata: image.embeddedMetadata })
        .from(image)
        .where(inArray(image.shortcode, replays))
    : [];
  const metadata = new Map<string, StoredImageEmbeddedMetadata | null>(
    stored.map((row) => [row.code, row.metadata]),
  );
  const verified: Awaited<ReturnType<typeof verifyStagedImages>> = [];
  // Limit the number of full-size image buffers held by the Worker.
  const concurrency = rows.every((row) => row.size <= 8 * 1024 * 1024) ? 3 : 1;
  try {
    const staged = await mapConcurrently(images, concurrency, async (item) => {
      const row = byCode.get(item.imageId)!;
      const checkCapture = (
        actual: StoredImageEmbeddedMetadata | null | undefined,
      ) => {
        if (
          item.expectedCapture &&
          (!actual?.capturedAt ||
            Date.parse(actual.capturedAt) !==
              Date.parse(item.expectedCapture.capturedAt) ||
            actual.capturedAtOffsetMinutes !==
              item.expectedCapture.capturedAtOffsetMinutes)
        )
          throw new Error(
            `Embedded capture time or UTC offset for ${item.imageId} does not match expectedCapture`,
          );
      };
      if (row.status === "UPLOADED") checkCapture(metadata.get(item.imageId));
      const [entry] = await verifyStagedImages(
        db,
        [item],
        { reuseAllowed: true },
        {
          ...ports,
          getImages: async () => [row],
          inspect: async (bytes, contentType) => {
            const integrity = await ports.inspect(bytes, contentType);
            const capture = readMetadata(bytes, contentType);
            checkCapture(capture);
            metadata.set(item.imageId, capture);
            return integrity;
          },
        },
      );
      if (!entry) throw new Error("Staged photo was not verified");
      verified.push(entry);
      if (entry.integrity.sha256 !== item.sha256)
        throw new Error(`Staged photo ${item.imageId} has a different SHA-256`);
      return entry;
    });
    return { staged, metadata };
  } catch (error) {
    await deleteStoredObjects(
      verified.flatMap(({ boundKey }) => (boundKey ? [boundKey] : [])),
      ports.deleteObject,
    );
    throw error;
  }
}

/** Finalize a native upload chunk or a member's run-bound exported files. */
export async function finalizePhotoRun(
  db: Database,
  input: PhotoImportFinalizeInput,
  actor: ActorContext,
  // Testability seam only: production always uses the default (R2 + real
  // image inspection), the same ports `commitPhotoImport` accepts.
  ports: PhotoImportCommitPorts = productionPhotoImportCommitPorts,
  fileUpload?: {
    input: PhotoRunFinalizeUploadInput;
    readMetadata: ReadUploadMetadata;
  },
): Promise<PhotoImportFinalizeOutput> {
  const upload = fileUpload?.input;
  if (upload) await requirePhotoUploadMember(db, actor);
  const run = await loadPhotoRun(db, input.runId);
  if (upload) assertPhotoUploadOwner(run, actor);
  else assertRunActive(run.status);
  // The upload barrier: a chosen-processor Run takes new photos only inside
  // the named, still-open batch. Checked here for a clear early error, and
  // again atomically where the targets are inserted.
  const photoInput = run.input;
  if (photoInput && !input.clientBatchId)
    throw new Error(
      `Photo run ${input.runId} needs the clientBatchId these photos were admitted under`,
    );
  const batch = photoInput?.batches.find(
    (batch) => batch.clientBatchId === input.clientBatchId,
  );
  if ((photoInput || upload) && !batch)
    throw new Error(
      `Upload batch ${input.clientBatchId} was never admitted to ${input.runId}`,
    );
  if (upload && batch) {
    const ids = upload.images.map((item) => item.imageId);
    const positions = upload.images.map((item) => item.position);
    if (
      new Set(ids).size !== ids.length ||
      new Set(positions).size !== positions.length
    )
      throw new Error(
        "Each finalized file needs a distinct imageId and position",
      );
    const receipts = await loadUploadReceipts(
      db,
      run.id,
      upload.clientBatchId,
      upload.images.map((item) => item.clientId),
    );
    for (const item of upload.images) {
      const receipt = receipts.get(
        uploadOperationId(upload.clientBatchId, item.clientId),
      );
      if (
        receipt?.imageId !== item.imageId ||
        receipt.sha256 !== item.sha256 ||
        receipt.width !== item.width ||
        receipt.height !== item.height
      )
        throw new Error(
          `Photo ${item.imageId} does not match a file staged in this upload batch`,
        );
      if (
        item.position < batch.positionOffset ||
        item.position >= batch.positionOffset + batch.imageCount
      )
        throw new Error(
          `Position ${item.position} is outside the admitted batch`,
        );
    }
  }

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
  const { staged, metadata } = fileUpload
    ? await verifyPhotoRunUploads(
        db,
        fileUpload.input.images,
        ports,
        fileUpload.readMetadata,
      )
    : {
        staged: await verifyStagedImages(
          db,
          input.images,
          { reuseAllowed: true },
          ports,
        ),
        metadata: null,
      };

  // Native finalize is exact-hash reuse, unlike manifest commits that can
  // reuse an explicitly chosen near-duplicate.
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
        const detail = detailByShortcode.get(entry.row.shortcode);
        if (!detail || detail.sha256 !== entry.integrity.sha256)
          throw new Error(
            `Staged photo ${entry.row.shortcode} has a different SHA-256`,
          );
        return { ...entry, row: locked, detail };
      });

      // Review and the grouping agent read a whole Run at once and stop at
      // the limit, so a photo past it would upload but never be imported.
      // The lock serializes concurrent chunks of the same Run for the count.
      const tx = getDb(transactionDb);
      const [current] = await tx
        .select({
          input: runTable.input,
          status: runTable.status,
          deletedAt: runTable.deletedAt,
          actorUserId: runTable.actorUserId,
        })
        .from(runTable)
        .where(eq(runTable.id, run.id))
        .for("no key update");
      if (!current)
        throw createAppError("RUN_NOT_FOUND", "Photo upload Run was not found");
      if (upload) assertPhotoUploadOwner(current, actor);
      const targets = await tx
        .select({
          imageId: photoRunImage.imageId,
          position: photoRunImage.position,
        })
        .from(photoRunImage)
        .where(eq(photoRunImage.runId, run.id));
      const targeted = new Set(targets.map((row) => row.imageId));
      const adding = lockedStaged.filter(
        (entry) => !targeted.has(imageId.parse(entry.row.id)),
      ).length;
      // A replay of already-targeted photos is harmless after the seal; new
      // photos need their batch still open under the Run row lock.
      if (adding > 0) {
        assertRunActive(current.status);
        const currentInput = storedPhotoRunInput.parse(current.input);
        if (
          currentInput &&
          !currentInput.batches.some(
            (batch) =>
              batch.clientBatchId === input.clientBatchId &&
              batch.state === "open",
          )
        )
          throw new Error(
            `Upload batch ${input.clientBatchId} is sealed; admit a new batch for more photos`,
          );
        if (currentInput)
          await tx
            .update(runTable)
            .set({ updatedAt: new Date() })
            .where(eq(runTable.id, run.id));
      }
      if (upload) {
        const byPosition = new Map(
          targets.map((target) => [target.position, target.imageId]),
        );
        const byId = new Map(
          targets.map((target) => [target.imageId, target.position]),
        );
        for (const entry of lockedStaged) {
          const id = imageId.parse(entry.row.id);
          const position = entry.detail.position;
          const occupiedBy = byPosition.get(position);
          if (
            (occupiedBy && occupiedBy !== id) ||
            (byId.has(id) && byId.get(id) !== position)
          )
            throw new Error(
              `Photo upload position ${position} conflicts with a finalized file`,
            );
        }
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
            return {
              runId: run.id,
              imageId: imageId.parse(entry.row.id),
              position: entry.detail.position,
              state: "pending" as const,
              targetFingerprint: entry.integrity.sha256,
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
        runId: run.id,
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

      if (metadata) {
        for (const entry of lockedStaged) {
          if (entry.boundKey)
            await applyImageMetadataExtraction(
              transactionDb,
              imageId.parse(entry.row.id),
              metadata.get(entry.row.shortcode) ?? null,
            );
        }
      }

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
    db,
    staged,
    ports,
    finalizeInTransaction,
  );

  // Replayed photos too: job identity makes this a no-op for scheduled work
  // and repairs a finalize whose scheduling never ran.
  const submission = await schedulePhotoRunImageProcessing(db, run.id, [
    ...finalizedIds,
    ...alreadyFinalizedIds,
  ]);
  await advancePhotoRunQuietly(db, run.id);

  return {
    finalized: finalizedIds.map((code) => imageShortcode.parse(code)),
    alreadyFinalized: alreadyFinalizedIds.map((code) =>
      imageShortcode.parse(code),
    ),
    submissionId: submission.publicId,
  };
}

export function finalizePhotoRunUpload(
  db: Database,
  input: PhotoRunFinalizeUploadInput,
  actor: ActorContext,
  readMetadata: ReadUploadMetadata,
) {
  return finalizePhotoRun(db, input, actor, productionPhotoImportCommitPorts, {
    input,
    readMetadata,
  });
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
    // Retry dispatch bypasses the normal description repair sweep.
    await schedulePhotoRunImageProcessing(
      databaseForTransaction(tx),
      to,
      carried.map((target) => imageShortcode.parse(target.entityCode)),
    );
  },
};
