import type { ImageId, ImageShortcode } from "@cubby/schemas/identifiers";
import { PDF_CONTENT_TYPE } from "@cubby/schemas/image";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { aiAnalysis, image } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

const feature = "pdf-markdown";
const model = "workers-ai-to-markdown";
const version = "v1";
const extractedText = z.object({ markdown: z.string(), tokens: z.number() });

// Uploaded object keys are immutable. Older uploads can predate content hashing.
const fingerprint = sql<string>`coalesce(${image.sha256}, ${image.key})`;
export const matchingDocumentText = and(
  eq(image.contentType, PDF_CONTENT_TYPE),
  eq(image.status, "UPLOADED"),
  eq(aiAnalysis.entityKind, "image"),
  eq(aiAnalysis.entityId, image.id),
  eq(aiAnalysis.feature, feature),
  eq(aiAnalysis.model, model),
  eq(aiAnalysis.promptVersion, version),
  eq(aiAnalysis.inputFingerprint, fingerprint),
  isNull(aiAnalysis.provider),
  isNull(aiAnalysis.resultSchemaRevision),
  notDeleted(aiAnalysis),
);

export async function readDocumentSource(db: Database, id: ImageShortcode) {
  const [row] = await repositoryQueries(db)
    .select({
      id: image.id,
      key: image.key,
      filename: image.filename,
      fingerprint,
      result: aiAnalysis.result,
    })
    .from(image)
    .leftJoin(aiAnalysis, matchingDocumentText)
    .where(
      and(
        eq(image.shortcode, id),
        notDeleted(image),
        eq(image.contentType, PDF_CONTENT_TYPE),
        eq(image.status, "UPLOADED"),
      ),
    )
    .limit(1);
  if (!row)
    throw createAppError(
      "IMAGE_PRECONDITION_FAILED",
      "Choose an uploaded PDF to read its text.",
    );
  const cached = extractedText.safeParse(row.result);
  return { ...row, cached: cached.success ? cached.data : null };
}

export function retainDocumentText(
  db: Database,
  id: ImageId,
  sourceFingerprint: string,
  result: z.output<typeof extractedText>,
) {
  return repositoryTransactionDatabase(db, async (tx) => {
    const store = repositoryQueries(tx);
    const [source] = await store
      .select({ id: image.id })
      .from(image)
      .where(
        and(
          eq(image.id, id),
          eq(fingerprint, sourceFingerprint),
          notDeleted(image),
          eq(image.status, "UPLOADED"),
          eq(image.contentType, PDF_CONTENT_TYPE),
        ),
      )
      .for("update");
    if (!source)
      throw createAppError(
        "IMAGE_PRECONDITION_FAILED",
        "The PDF changed during conversion.",
      );
    await store
      .insert(aiAnalysis)
      .values({
        entityKind: "image",
        entityId: id,
        feature,
        model,
        promptVersion: version,
        inputFingerprint: sourceFingerprint,
        result,
      })
      .onConflictDoNothing();
    const { refreshSearchDocument } =
      await import("~/server/generic/search/repo/search-document");
    await refreshSearchDocument(tx, "image", id);
  });
}
