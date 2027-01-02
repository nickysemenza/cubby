import { parseShortcodeFor } from "@cubby/schemas/identifiers";

import { initiateImageUploadWithoutEntity } from "~/domains/image/server/repo/image-storage";
import type {
  PhotoImportStageInput,
  PhotoImportStageOutput,
} from "~/domains/photo-import/photo-import.contract";
import { findReusableImagesBySha256 } from "~/domains/photo-import/server/repo/photo-import";
import type { Database } from "~/server/db";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { createLogger } from "~/server/observability/log";

const log = createLogger("photo-import");

/** Staging is deliberately not transactional: every successful presign remains reusable. */
export async function stagePhotoImport(
  db: Database,
  input: PhotoImportStageInput,
): Promise<PhotoImportStageOutput> {
  const runId = input.runId
    ? await resolveOrThrow(db, "run", input.runId)
    : undefined;
  const exact = await findReusableImagesBySha256(
    db,
    input.items
      .filter((item) => item.allowExactReuse)
      .map((item) => item.sha256),
    runId,
  );
  const items: PhotoImportStageOutput["items"] = [];
  for (const item of input.items) {
    const reused = item.allowExactReuse ? exact.get(item.sha256) : undefined;
    if (reused) {
      items.push({
        kind: "existing",
        clientId: item.clientId,
        imageId: parseShortcodeFor("image", reused.shortcode),
      });
      continue;
    }
    try {
      const staged = await initiateImageUploadWithoutEntity(db, {
        filename: item.filename,
        contentType: item.contentType,
        size: item.size,
        algorithmRevision: 1,
        perceptualHash: item.perceptualHash,
        sourceFingerprint: item.sourceFingerprint,
        width: item.width,
        height: item.height,
      });
      items.push({ kind: "upload", clientId: item.clientId, ...staged });
    } catch (error) {
      // SILENT: already surfaced to the caller as this item's `failed`/
      // `retryable` result below; there's no richer per-item channel here.
      log.error("stage-failed", {
        clientId: item.clientId,
        error,
      });
      items.push({ kind: "failed", clientId: item.clientId, retryable: true });
    }
  }
  return { items };
}
