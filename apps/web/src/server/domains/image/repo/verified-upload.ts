import type { ImageId, RunId } from "@cubby/schemas/identifiers";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";

type Upload = {
  id: ImageId;
  status: string;
  contentType: string;
  sha256: string | null;
};

/** Commit verified bytes and their work together on every upload path. */
export async function persistVerifiedUpload<Row extends Upload>(
  db: Database | DrizzleTransaction,
  write: (tx: DrizzleTransaction) => Promise<readonly Row[]>,
  runId?: RunId,
): Promise<readonly Row[]> {
  return withTransactionOn(db, async (tx) => {
    const rows = await write(tx);
    const { ensureCurrentImageWork } =
      await import("~/server/domains/image-processing/repo/image-processing-submission");
    const transactionDb = databaseForTransaction(tx);
    let hasEmbeddablePhoto = false;
    for (const row of rows)
      if (
        row.status === "UPLOADED" &&
        row.contentType.startsWith("image/") &&
        row.sha256
      ) {
        await ensureCurrentImageWork(transactionDb, row.id, row.sha256, runId);
        if (row.contentType !== "image/avif") hasEmbeddablePhoto = true;
      }
    if (hasEmbeddablePhoto) {
      const { productionEmbeddingRefreshPort, schedulePhotoEmbeddingSync } =
        await import("~/server/workflows/background-tasks/embedding");
      if (productionEmbeddingRefreshPort.configured()) {
        await schedulePhotoEmbeddingSync(transactionDb);
      }
    }
    return rows;
  });
}
