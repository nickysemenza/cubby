/** Content-addressed media fingerprints for `Answer.inputHash` without R2 writes. */
import { sha256HexSchema } from "@cubby/schemas/identifier-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { ImageContent } from "@earendil-works/pi-ai";
import { z } from "zod";

import { getR2PublicUrl } from "~/server/clients/r2-public-url";

import type { ModelInput } from "./model-ask-spec";
import type { AiChatRequest } from "./policy/feature-identity";

export const storedDecisionImage = z.object({
  key: z.string().startsWith("ai-input/"),
  sha256: sha256HexSchema,
  content_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
});
const MAX_BYTES = 20 * 1024 * 1024;

/** A media part's checked bytes as the provider receives them, and their hash. */
export type ResolvedMedia = { content: ImageContent; sha256: string };

/** Media the structured runner already read and checked, by request part. */
export const resolvedMedia = new WeakMap<object, Promise<ResolvedMedia>>();

/** Padded base64 of bytes read in place: `Buffer.from(bytes)` would copy them. */
export const mediaBase64 = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "base64",
  );

/**
 * Hand the runner bytes the caller already read, checked and stored under the
 * request's one image URL, so it does not download and encode them again. The
 * request keeps its URL; the runner keys media by these bytes either way.
 */
export function withResolvedImage(
  request: AiChatRequest,
  media: ResolvedMedia,
): AiChatRequest {
  const images = request.messages.flatMap(({ content }) =>
    Array.isArray(content)
      ? content.filter((part) => part.type === "image")
      : [],
  );
  const [image] = images;
  if (!image || images.length !== 1)
    throw new Error("Resolved media needs a request with exactly one image");
  resolvedMedia.set(image, Promise.resolve(media));
  return request;
}

const mediaKey = (sha256: string) => ({ key: `ai-input/${sha256}`, sha256 });

async function fingerprintInlineMedia(base64: string) {
  if (base64.length > Math.ceil(MAX_BYTES / 3) * 4)
    throw new Error("AI media exceeds 20 MiB");
  const bytes = Buffer.from(base64, "base64");
  if (bytes.toString("base64") !== base64 || bytes.length > MAX_BYTES)
    throw new Error("Invalid AI media base64");
  return mediaKey(await sha256Hex(bytes));
}

/**
 * Replace inline base64 payloads with deterministic content-hash references
 * before hashing `Answer.inputHash` in `withDirectAnswer`. ADR 0036 retired
 * persisted `Ask` rows, so nothing reads `ai-input/*` back from R2; keeping
 * the exact same reference shape in memory preserves cached `Answer` hits
 * without uploading dead blobs.
 */
export async function retainModelMedia(input: ModelInput): Promise<ModelInput> {
  if (input.kind === "choice") {
    const images = await Promise.all(
      (input.images ?? []).map(async (image) => {
        if (typeof image !== "string" && "key" in image) return image;
        if (typeof image === "string") {
          const match = /^data:(image\/(?:png|jpeg|webp));base64,(.*)$/u.exec(
            image,
          );
          if (!match)
            throw new Error("Decision media must be embedded image bytes");
          return storedDecisionImage.parse({
            ...(await fingerprintInlineMedia(match[2]!)),
            content_type: match[1],
          });
        }
        return {
          ...(await fingerprintInlineMedia(image.base64)),
          content_type: image.content_type,
        };
      }),
    );
    return { ...input, images: input.images ? images : undefined };
  }
  const messages = await Promise.all(
    input.request.messages.map(async (message) => {
      if (typeof message.content === "string") return message;
      const content = await Promise.all(
        message.content.map(async (part) => {
          if (part.type === "text" || part.source.type !== "inline")
            return part;
          const resolved = await resolvedMedia.get(part);
          const ref = resolved
            ? mediaKey(resolved.sha256)
            : await fingerprintInlineMedia(part.source.value);
          return {
            ...part,
            source: {
              type: "url" as const,
              value: getR2PublicUrl(ref.key),
              mimeType: part.source.mimeType,
              contentHash: ref.sha256,
            },
          };
        }),
      );
      return { ...message, content };
    }),
  );
  return { ...input, request: { ...input.request, messages } };
}
