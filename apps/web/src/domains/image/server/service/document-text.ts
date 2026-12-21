import type { ImageShortcode } from "@cubby/schemas/identifiers";

import {
  readDocumentSource,
  retainDocumentText,
} from "~/domains/image/server/repo/document-text";
import { convertPdfToMarkdown } from "~/server/ai/markdown-conversion";
import { getS3Object } from "~/server/clients/s3";
import type { Database } from "~/server/db/database";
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
  const extracted = await convertPdfToMarkdown(
    await response.blob(),
    source.filename,
    undefined,
    "preview",
  );
  // PostgreSQL JSONB rejects U+0000. The original PDF remains in object storage.
  const markdown = extracted?.markdown.replaceAll("\0", "");
  if (!extracted || !markdown?.trim())
    throw createAppError(
      "IMAGE_PRECONDITION_FAILED",
      "Could not extract text from this PDF.",
    );
  const result = { markdown, tokens: extracted.tokens };
  await retainDocumentText(db, source.id, source.fingerprint, result);
  return result;
}
