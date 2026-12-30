import type {
  ConversionResponse,
  MarkdownDocument,
} from "@cloudflare/workers-types";
import { PDF_MARKDOWN_MAX_CHARS } from "@cubby/schemas/image";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import { getAi } from "~/server/cf-env";
import { createLogger } from "~/server/observability/log";
import { TraceNames, withTrace } from "~/server/observability/tracing";

const log = createLogger("markdown-conversion");

export interface PdfMarkdownResult {
  markdown: string;
  tokens: number;
}

export interface PdfMarkdownPort {
  readonly toMarkdown: (file: {
    name: string;
    blob: Blob;
  }) => Promise<ConversionResponse>;
}

const productionPdfMarkdownPort = (): PdfMarkdownPort | null => {
  const ai = getAi();
  if (!ai) return null;
  return {
    toMarkdown: (file) =>
      ai.toMarkdown(
        {
          name: file.name,
          // SAFETY: Workers runtime `Blob` matches `@cloudflare/workers-types`'s `Blob`
          // structurally at runtime; TypeScript only sees distinct libdom vs workers-types
          // `ReadableStream` overloads.
          blob: file.blob as unknown as MarkdownDocument["blob"],
        },
        {
          conversionOptions: {
            output: { format: "markdown" },
            pdf: { metadata: false },
          },
        },
      ),
  };
};

/**
 * Convert a PDF attachment to structured Markdown via Workers AI `env.AI.toMarkdown()`.
 * Extraction falls back to the original PDF when conversion fails or exceeds
 * the input limit. Only document previews may use an excerpt.
 */
export async function convertPdfToMarkdown(
  bytes: Uint8Array | Blob,
  filename: string,
  port?: PdfMarkdownPort | null,
  purpose: "extraction" | "preview" = "extraction",
): Promise<PdfMarkdownResult | null> {
  const size = bytes instanceof Blob ? bytes.size : bytes.byteLength;
  if (size === 0) return null;
  const resolvedPort = port === undefined ? productionPdfMarkdownPort() : port;
  if (!resolvedPort) return null;

  return withTrace(TraceNames.api("workers-ai", "toMarkdown"), async (span) => {
    span.setAttributes({
      "ai.provider": "cloudflare",
      "ai.operation": "toMarkdown",
      "document.bytes": size,
    });
    try {
      const blob =
        bytes instanceof Blob
          ? bytes
          : new Blob([new Uint8Array(bytes)], { type: "application/pdf" });
      const result = await resolvedPort.toMarkdown({
        name: filename || "document.pdf",
        blob,
      });
      if (result.format === "error") {
        log.warn("Workers AI toMarkdown returned error", {
          filename,
          error: result.error,
        });
        return null;
      }
      // PostgreSQL rejects NUL. Keep unreadable characters between digits.
      const trimmed = result.data.trim().replaceAll("\0", "\uFFFD");
      if (!/[^\s\uFFFD]/u.test(trimmed)) return null;
      if (trimmed.length <= PDF_MARKDOWN_MAX_CHARS)
        return { markdown: trimmed, tokens: result.tokens };
      if (purpose === "extraction") return null;

      const suffix = "\n… [Preview truncated]";
      const end = PDF_MARKDOWN_MAX_CHARS - suffix.length;
      const excerpt = trimmed
        .slice(0, end)
        .replace(/[\uD800-\uDBFF]$/u, "")
        .trimEnd();
      return { markdown: excerpt + suffix, tokens: result.tokens };
    } catch (error) {
      log.warn("Workers AI toMarkdown failed; falling back to raw PDF", {
        filename,
        error: getErrorMessage(error),
      });
      return null;
    }
  });
}
