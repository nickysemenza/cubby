import type { RunId } from "@cubby/schemas/identifiers";
import type { ImageSuggestionSnapshot } from "@cubby/schemas/image";

import type { PhotoImportCommitInput } from "~/domains/photo-import/photo-import.contract";
import {
  activateImportImages,
  persistLocalImageAnalysis,
} from "~/domains/photo-import/server/repo/photo-import";
import type { Database } from "~/server/db";

/** One image row queued for activation, with the integrity snapshot the UPDATE writes. */
type PendingImageActivation = Parameters<
  typeof activateImportImages
>[1][number];

interface PendingImageAnalysis {
  imageId: string;
  analysis: PhotoImportCommitInput["images"][number]["analysis"];
  suggestionSnapshot?: ImageSuggestionSnapshot;
}

interface FinalizeImportedImagesPorts {
  activateImages: typeof activateImportImages;
  persistAnalysis: typeof persistLocalImageAnalysis;
}

const productionFinalizeImportedImagesPorts: FinalizeImportedImagesPorts = {
  activateImages: activateImportImages,
  persistAnalysis: persistLocalImageAnalysis,
};

export interface FinalizeImportedImagesInput {
  pending: readonly PendingImageActivation[];
  runId?: RunId;
  analyses: readonly PendingImageAnalysis[];
  ports?: FinalizeImportedImagesPorts;
}

/**
 * Shared activation seam for the photo-import commit path and the
 * photo-inventory finalize path: persist any local analyses, then activate
 * every row still PENDING as one final database operation.
 *
 * `pending` may include rows a previous attempt at the same chunk already
 * activated (a retry racing a partial commit). Those are excluded from both
 * the activation call and its count assertion below rather than failing the
 * idempotent replay.
 */
export async function finalizeImportedImages(
  txDb: Database,
  input: FinalizeImportedImagesInput,
): Promise<void> {
  const ports = input.ports ?? productionFinalizeImportedImagesPorts;
  for (const { imageId, analysis, suggestionSnapshot } of input.analyses) {
    await ports.persistAnalysis(txDb, imageId, analysis, suggestionSnapshot);
  }
  const stillPending = input.pending.filter(
    (entry) => entry.row.status === "PENDING",
  );
  const activatedCount = stillPending.length
    ? await ports.activateImages(txDb, stillPending, input.runId)
    : 0;
  if (activatedCount !== stillPending.length) {
    throw new Error(
      `Photo import activated ${activatedCount} images; expected ${stillPending.length}`,
    );
  }
}
