import {
  isR2ObjectCreateAction,
  type R2EventNotification,
} from "@cubby/schemas/queue-messages";

import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db";
import { getImageForR2EventByKey } from "~/server/domains/image/repo/image";
import { publishImageMetadataExtraction } from "~/server/domains/image/repo/image-metadata-tasks";
import { verifyImageRows } from "~/server/domains/image/service/image-verification.service";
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
}

const productionPorts: R2EventHandlerPorts = {
  getImageForR2EventByKey,
  verifyImageRows,
  publishImageMetadataExtraction,
};

function isTrackedMediaKey(key: string, keyPrefix: string): boolean {
  return (
    key.startsWith(`${keyPrefix}/images/`) ||
    key.startsWith(`${keyPrefix}/documents/`)
  );
}

/**
 * Handle Cloudflare R2 Event Notifications delivered on `cubby-background`.
 *
 * Notifications never authorize attachment or promote PENDING staging rows:
 * application finalization owns publication. For already-UPLOADED rows whose
 * bytes are still unverified (or previously marked missing), this verifies
 * integrity and schedules EXIF metadata extraction idempotently.
 */
export async function handleR2EventNotifications(
  db: Database,
  entries: readonly R2EventMessageEntry[],
  options: R2EventHandlerOptions,
  ports: R2EventHandlerPorts = productionPorts,
): Promise<boolean> {
  let wroteDatabase = false;
  for (const { event, message } of entries) {
    if (
      event.bucket !== options.bucketName ||
      !isR2ObjectCreateAction(event.action) ||
      !isTrackedMediaKey(event.object.key, options.keyPrefix)
    ) {
      message.ack();
      continue;
    }

    try {
      const row = await ports.getImageForR2EventByKey(db, event.object.key);
      if (
        !row ||
        row.status !== "UPLOADED" ||
        (row.verifiedAt !== null && row.storageStatus !== "missing")
      ) {
        message.ack();
        continue;
      }

      await ports.verifyImageRows(db, [row]);
      wroteDatabase = true;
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
  return wroteDatabase;
}
