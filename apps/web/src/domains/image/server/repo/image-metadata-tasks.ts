import type { ImageId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db/database";
import { runAfterCommit } from "~/server/db/helpers/core";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { selectImagesAwaitingMetadataExtraction } from "./image";
const isImageContentType = (contentType: string) =>
  contentType.toLowerCase().startsWith("image/");

/**
 * Enqueue metadata extraction for every image among `images` that still needs
 * it, directly after the writer's transaction commits: one candidate read and
 * one after-commit hand-off however many files a batch attached.
 */
export async function publishImageMetadataExtractions(
  db: Database,
  images: readonly { imageId: ImageId; contentType: string }[],
  _source: string,
): Promise<void> {
  const candidates = images
    .filter((entry) => isImageContentType(entry.contentType))
    .map((entry) => entry.imageId);
  if (candidates.length === 0) return;
  const awaiting = await selectImagesAwaitingMetadataExtraction(db, candidates);
  if (awaiting.size === 0) return;
  await runAfterCommit(db, async () => {
    await Promise.all(
      [...awaiting].map((imageId) =>
        enqueueBackgroundJob({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "image_metadata",
          imageId,
        }),
      ),
    );
  });
}

/** Enqueue image metadata extraction directly after the writer's transaction commits. */
export async function publishImageMetadataExtraction(
  db: Database,
  imageId: ImageId,
  contentType: string,
  source: string,
): Promise<void> {
  await publishImageMetadataExtractions(db, [{ imageId, contentType }], source);
}
