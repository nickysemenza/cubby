import {
  isR2ObjectCreateAction,
  isR2ObjectDeleteAction,
  type R2EventNotification,
} from "@cubby/schemas/queue-messages";

import { getImageForR2EventByKey } from "~/domains/image/server/repo/image";
import { publishImageMetadataExtraction } from "~/domains/image/server/repo/image-metadata-tasks";
import { verifyImageRows } from "~/domains/image/server/service/image-verification.service";
import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db";
import { triggerDocumentSearchSync } from "~/server/generic/search/service/document-search.service";
import type { BackgroundQueueBatch } from "~/server/workflows/background-queue-types";

export interface R2EventMessageEntry {
  readonly event: R2EventNotification;
  readonly message: BackgroundQueueBatch["messages"][number];
}

export interface R2EventHandlerOptions {
  readonly bucketName: string;
  readonly keyPrefix: string;
  readonly captureException: (error: UnparsedError) => void;
}

export interface R2EventHandlerPorts {
  readonly getImageForR2EventByKey: typeof getImageForR2EventByKey;
  readonly verifyImageRows: typeof verifyImageRows;
  readonly publishImageMetadataExtraction: typeof publishImageMetadataExtraction;
  readonly triggerDocumentSearchSync?: typeof triggerDocumentSearchSync;
}

const productionPorts: R2EventHandlerPorts = {
  getImageForR2EventByKey,
  verifyImageRows,
  publishImageMetadataExtraction,
  triggerDocumentSearchSync,
};

/**
 * An object-create notification routinely lands before the client finalizes
 * its `PUT /api/uploads` staging row. Redeliver a few times with short backoff
 * so the row can reach `UPLOADED` before the notification is dropped.
 */
const PENDING_RETRY_ATTEMPTS = 3;
const PENDING_RETRY_BASE_DELAY_SECONDS = 10;

function pendingRetryDelaySeconds(attempts: number | undefined): number | null {
  const delivered = attempts ?? 1;
  if (delivered > PENDING_RETRY_ATTEMPTS) return null;
  return PENDING_RETRY_BASE_DELAY_SECONDS * 2 ** (delivered - 1);
}

function isDocumentKey(key: string, keyPrefix: string): boolean {
  return key.startsWith(`${keyPrefix}/documents/`);
}

function isTrackedMediaKey(key: string, keyPrefix: string): boolean {
  return (
    key.startsWith(`${keyPrefix}/images/`) || isDocumentKey(key, keyPrefix)
  );
}

/**
 * Handle Cloudflare R2 Event Notifications delivered on `cubby-background`.
 *
 * Notifications never authorize attachment or promote PENDING staging rows:
 * application finalization owns publication. A notification that races a
 * still-PENDING row is redelivered with bounded backoff (up to
 * `PENDING_RETRY_ATTEMPTS`) before it is acked. For already-UPLOADED rows whose
 * bytes are still unverified (or previously marked missing), this verifies
 * integrity and schedules EXIF metadata extraction idempotently. Document
 * creates and deletes under `{keyPrefix}/documents/` also coalesce into one
 * best-effort Cloudflare AI Search sync trigger per batch.
 */
export async function handleR2EventNotifications(
  db: Database,
  entries: readonly R2EventMessageEntry[],
  options: R2EventHandlerOptions,
  ports: R2EventHandlerPorts = productionPorts,
): Promise<boolean> {
  let wroteDatabase = false;
  let shouldSyncDocuments = false;
  for (const { event, message } of entries) {
    if (event.bucket !== options.bucketName) {
      message.ack();
      continue;
    }

    const docKey = isDocumentKey(event.object.key, options.keyPrefix);
    if (isR2ObjectDeleteAction(event.action)) {
      if (docKey) shouldSyncDocuments = true;
      message.ack();
      continue;
    }

    if (
      !isR2ObjectCreateAction(event.action) ||
      !isTrackedMediaKey(event.object.key, options.keyPrefix)
    ) {
      message.ack();
      continue;
    }

    try {
      const row = await ports.getImageForR2EventByKey(db, event.object.key);
      if (row?.status === "PENDING") {
        const delaySeconds = pendingRetryDelaySeconds(message.attempts);
        if (delaySeconds === null) message.ack();
        else message.retry({ delaySeconds });
        continue;
      }
      if (!row || row.status !== "UPLOADED") {
        message.ack();
        continue;
      }
      if (docKey) shouldSyncDocuments = true;
      if (row.verifiedAt === null || row.storageStatus === "missing") {
        await ports.verifyImageRows(db, [row]);
        wroteDatabase = true;
      }
      // A retry may have already verified the row but failed to deliver extraction.
      // The metadata publisher checks whether the current revision still needs work.
      await ports.publishImageMetadataExtraction(
        db,
        row.id,
        row.contentType,
        "r2.objectCreate",
      );
      message.ack();
    } catch (error) {
      options.captureException(error);
      message.retry();
    }
  }

  if (shouldSyncDocuments && ports.triggerDocumentSearchSync) {
    await ports.triggerDocumentSearchSync("r2.documents");
  }
  return wroteDatabase;
}
