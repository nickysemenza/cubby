import type { ImageId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db/database";
import { runAfterCommit } from "~/server/db/helpers/core";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { getImageMetadataExtractionRow } from "./image";
const isImageContentType = (contentType: string) =>
  contentType.toLowerCase().startsWith("image/");
/** Enqueue image metadata extraction directly after the writer's transaction commits. */
export async function publishImageMetadataExtraction(
  db: Database,
  imageId: ImageId,
  contentType: string,
  _source: string,
): Promise<void> {
  if (!isImageContentType(contentType)) return;
  const row = await getImageMetadataExtractionRow(db, imageId);
  if (!row) return;
  await runAfterCommit(db, async () => {
    await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "image_metadata",
      imageId,
    });
  });
}
