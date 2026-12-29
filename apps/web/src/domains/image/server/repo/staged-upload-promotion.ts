import type { UserId } from "@cubby/schemas/identifiers";
import type { AttachableImageEntity } from "@cubby/schemas/image";
import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { image } from "~/server/db/schema";
import { resolveAllPresent } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { adoptBoundImageUpload } from "./image";
import { publishImageMetadataExtraction } from "./image-metadata-tasks";
import {
  bindStagedImageUpload,
  type BoundImageUpload,
  releaseBoundImageUpload,
} from "./image-storage";

type StagedUploadTarget = {
  /** The owner a document must be allowed to attach to; absent for a
   * standalone upload. */
  entityKind?: AttachableImageEntity;
  /** Groups a bound document's key, as `image.attach_file` does. */
  folder: string;
  wardrobeUploadUserId?: UserId;
};

/**
 * Verify and bind every client-staged upload `codes` names, before the write
 * transaction opens. Only a PENDING row is a staged upload: an already
 * UPLOADED image (a reused photo, a Product role correction) has nothing left
 * to verify and passes through untouched. A refusal — missing, corrupt or
 * unrenderable bytes — drops the copies already bound for this request and
 * rethrows, so nothing is written and every staged upload stays retryable.
 */
async function bindStagedUploads(
  db: Database,
  codes: readonly string[],
  target: StagedUploadTarget,
): Promise<BoundImageUpload[]> {
  if (codes.length === 0) return [];
  const ids = await resolveAllPresent(db, "image", codes);
  if (ids.length === 0) return [];
  const staged = await getDb(db)
    .select({ shortcode: image.shortcode })
    .from(image)
    .where(
      and(
        inArray(image.id, ids),
        eq(image.status, "PENDING"),
        notDeleted(image),
      ),
    );
  const bound: BoundImageUpload[] = [];
  try {
    // One at a time: each binding buffers an upload of up to 50 MiB.
    for (const { shortcode } of staged)
      bound.push(await bindStagedImageUpload(db, shortcode, target));
  } catch (error) {
    await releaseAll(db, bound, "failed");
    throw error;
  }
  return bound;
}

const releaseAll = async (
  db: Database,
  bound: readonly BoundImageUpload[],
  outcome: "adopted" | "failed",
) => {
  for (const upload of bound)
    await releaseBoundImageUpload(db, upload, outcome);
};

/**
 * Run `write` with every staged upload `codes` names verified and bound to a
 * server-owned key. `write` calls the `adopt` it is handed with its own
 * transaction-bound database before anything associates those images: each
 * staged row then moves onto its verified copy and turns UPLOADED, keeping its
 * `IMG-` code. A commit retires the staged objects the copies replaced; a
 * rollback — or a write that never adopted — retires the copies instead, so
 * the same codes stay retryable.
 */
export async function withStagedUploads<T>(
  db: Database,
  codes: readonly string[] | null | undefined,
  target: StagedUploadTarget,
  write: (adopt: (transactionDb: Database) => Promise<void>) => Promise<T>,
): Promise<T> {
  const bound = await bindStagedUploads(db, codes ?? [], target);
  if (bound.length === 0) return write(async () => {});
  let adopted = false;
  let result: T;
  try {
    result = await write(async (transactionDb) => {
      for (const upload of bound) {
        const row = await adoptBoundImageUpload(transactionDb, upload);
        await publishImageMetadataExtraction(
          transactionDb,
          upload.stagedImageId,
          row.contentType,
          "image.stagedUpload",
        );
      }
      adopted = true;
    });
  } catch (error) {
    await releaseAll(db, bound, "failed");
    throw error;
  }
  await releaseAll(db, bound, adopted ? "adopted" : "failed");
  return result;
}
