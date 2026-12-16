import {
  getEmbeddingModelConfig,
  type SupportedEmbeddingModel,
} from "@cubby/schemas/values/ai/models";

const utf8Encoder = new TextEncoder();

/**
 * One-vector semantic input. Builders order identity before free-form notes.
 *
 * Byte-pair and SentencePiece tokens cannot outnumber UTF-8 bytes, so capping
 * cleanly at a Unicode scalar boundary within `maxInputTokens` UTF-8 bytes
 * guarantees every input fits the model's context window in O(limit) time
 * without loading a model-specific tokenizer.
 */
export async function prepareEmbeddingText(
  text: string,
  model: SupportedEmbeddingModel,
): Promise<string> {
  const { maxInputTokens } = getEmbeddingModelConfig(model);
  const byteBudget = Math.min(maxInputTokens, 8191);
  if (
    text.length <= byteBudget &&
    utf8Encoder.encode(text).length <= byteBudget
  ) {
    return text;
  }
  let bytes = 0;
  let end = 0;
  for (let i = 0; i < text.length;) {
    const codePoint = text.codePointAt(i)!;
    const codeUnits = codePoint > 0xffff ? 2 : 1;
    const charBytes =
      codePoint <= 0x7f
        ? 1
        : codePoint <= 0x7ff
          ? 2
          : codePoint <= 0xffff
            ? 3
            : 4;
    if (bytes + charBytes > byteBudget) break;
    bytes += charBytes;
    i += codeUnits;
    end = i;
  }
  return text.slice(0, end);
}
