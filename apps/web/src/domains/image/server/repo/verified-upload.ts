import type { ImageId, RunId } from "@cubby/schemas/identifiers";

import { ensureCurrentImageWorkForImages } from "~/domains/image-processing/server/repo/image-processing-submission";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import {
  productionEmbeddingRefreshPort,
  schedulePhotoEmbeddingSync,
} from "~/server/workflows/background-tasks/embedding";

type Upload = {
  id: ImageId;
  status: string;
  contentType: string;
  sha256: string | null;
};

/**
 * Commit verified bytes and their work together on every upload path. The
 * work for every verified photo is scheduled in one set, so a batch of uploads
 * costs the same statements as one.
 */
export async function persistVerifiedUpload<Row extends Upload>(
  db: Database | DrizzleTransaction,
  write: (tx: DrizzleTransaction) => Promise<readonly Row[]>,
  runId?: RunId,
): Promise<readonly Row[]> {
  return withTransactionOn(db, async (tx) => {
    const rows = await write(tx);
    const transactionDb = databaseForTransaction(tx);
    const photos = rows.flatMap((row) =>
      row.status === "UPLOADED" &&
      row.contentType.startsWith("image/") &&
      row.sha256
        ? [{ id: row.id, sha256: row.sha256 }]
        : [],
    );
    if (photos.length > 0) {
      await ensureCurrentImageWorkForImages(transactionDb, photos, runId);
      if (productionEmbeddingRefreshPort.configured()) {
        await schedulePhotoEmbeddingSync(transactionDb);
      }
    }
    return rows;
  });
}
