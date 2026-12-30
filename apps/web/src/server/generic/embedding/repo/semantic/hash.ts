import { imageId, type ImageId } from "@cubby/schemas/identifiers";
import type {
  SearchableEntity,
  SearchableEntityRef,
} from "@cubby/schemas/search";
import { searchableEntitySchema } from "@cubby/schemas/search";
import type { SupportedEmbeddingModel } from "@cubby/schemas/values/ai/models";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { z } from "zod";

import { prepareEmbeddingText } from "~/lib/embedding-input";

const uuidSchema = z.uuid();

/** Deterministic Vectorize ID for an entity's text embedding. */
export function entityVectorId(
  entityKind: SearchableEntity,
  entityId: string,
): string {
  return `${entityKind}:${entityId}`;
}

/** Parse a deterministic `<entityKind>:<uuid>` Vectorize ID, ignoring other namespaces. */
export function parseEntityVectorId(id: string): SearchableEntityRef | null {
  const separator = id.indexOf(":");
  if (separator <= 0) return null;
  const kind = searchableEntitySchema.safeParse(id.slice(0, separator));
  if (!kind.success) return null;
  const entityId = uuidSchema.safeParse(id.slice(separator + 1));
  if (!entityId.success) return null;
  return { entityKind: kind.data, entityId: entityId.data };
}

/** Deterministic Vectorize ID for an Image's multimodal visual embedding (distinct from `image:<id>` text vectors). */
export function photoVectorId(imageId: string): string {
  return `photo:${imageId}`;
}

/** Parse a `photo:<uuid>` Vectorize ID, returning the Image UUID or null. */
export function parsePhotoVectorId(id: string): ImageId | null {
  if (!id.startsWith("photo:")) return null;
  const parsed = imageId.safeParse(id.slice("photo:".length));
  return parsed.success ? parsed.data : null;
}

/** Content hash for a multimodal photo vector keyed on image sha256 + model + dimensions. */
export function photoEmbeddingHash(opts: {
  sha256: string;
  model: SupportedEmbeddingModel;
  dimensions: number;
}): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      kind: "photo",
      sha256: opts.sha256,
      model: opts.model,
      dimensions: opts.dimensions,
    }),
  );
}

/** EmbeddingGemma 2 asymmetric prompt for search queries. */
export function formatQueryEmbeddingText(query: string): string {
  return `task: search result | query: ${query.trim()}`;
}

export const joinEmbeddingBody = (body: string, imageText: string): string =>
  [body, imageText].filter(Boolean).join("\n");

/** EmbeddingGemma 2 asymmetric prompt for indexed entity documents. */
function formatDocumentEmbeddingText(title: string, body: string): string {
  const cleanTitle = title.trim() || "none";
  return `title: ${cleanTitle} | text: ${body.trim()}`;
}

/**
 * Content hash of the exact embedding input plus model and dimension settings.
 * Stored on `SearchDocument` so non-semantic edits (emoji, typeHint) do not
 * trigger re-embedding and model/dimension upgrades invalidate old vectors.
 */
export async function prepareDocumentEmbedding(opts: {
  title: string;
  text: string;
  model: SupportedEmbeddingModel;
  dimensions: number;
}) {
  const prompt = formatDocumentEmbeddingText(opts.title, opts.text);
  const input = await prepareEmbeddingText(prompt, opts.model);
  const hash = await sha256Hex(
    JSON.stringify({
      model: opts.model,
      dimensions: opts.dimensions,
      input,
    }),
  );
  return { prompt, hash };
}

export async function documentEmbeddingHash(
  options: Parameters<typeof prepareDocumentEmbedding>[0],
): Promise<string> {
  return (await prepareDocumentEmbedding(options)).hash;
}
