import type { ImageRepresentations } from "@cubby/schemas/image-summary";
import { z } from "zod";

import { compatibleSubjectLiftOutputs } from "~/domains/image-processing/server/repo/processor-policy";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  type ImageReadScope,
  imageScopeEmpty,
} from "~/server/db/computed/image-read-scope";
import { unwrapDb } from "~/server/db/helpers/core";
import {
  imageRepresentationRowsSql,
  imageRepresentationRow,
  imageRepresentationsFromRows,
} from "~/server/entity-kernel/repo/image-media-sql";

/**
 * One resolver for image renderers. It never fetches, queues, or charges: a
 * transparent URL is usable only after the child row reached ready status for
 * the original's current content hash.
 */
export async function loadImageRepresentations(
  db: Database | DrizzleTransaction,
  shortcodes: ImageReadScope,
): Promise<Map<string, ImageRepresentations>> {
  if (imageScopeEmpty(shortcodes)) return new Map();
  const result = await unwrapDb(db).execute(
    imageRepresentationRowsSql(shortcodes, compatibleSubjectLiftOutputs),
    "objects",
  );
  return imageRepresentationsFromRows(
    z.array(imageRepresentationRow).parse(result),
  );
}
