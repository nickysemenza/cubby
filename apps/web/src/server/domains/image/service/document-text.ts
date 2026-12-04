import type { ImageShortcode } from "@cubby/schemas/identifiers";

import { convertPdfToMarkdown } from "~/server/ai/markdown-conversion";
import { getS3Object } from "~/server/clients/s3";
import type { Database } from "~/server/db/database";
import {
  readDocumentSource,
  retainDocumentText,
} from "~/server/domains/image/repo/document-text";
import { createAppError } from "~/server/errors/app-error";

export async function readDocumentText(db: Database, id: ImageShortcode) {
  const source = await readDocumentSource(db, id);
  if (source.cached) return source.cached;
  const response = await getS3Object(source.key);
  if (!response.ok)
    throw createAppError(
      "IMAGE_PRECONDITION_FAILED",
      "The uploaded PDF is unavailable.",
    );
  const result = await convertPdfToMarkdown(
    await response.blob(),
    source.filename,
  );
  if (!result)
    throw createAppError(
      "IMAGE_PRECONDITION_FAILED",
      "Could not extract text from this PDF.",
    );
  await retainDocumentText(db, source.id, source.fingerprint, result);
  return result;
}
