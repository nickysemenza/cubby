import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import {
  readDocumentSource,
  retainDocumentText,
} from "~/domains/image/server/repo/document-text";
import { convertPdfToMarkdown } from "~/server/ai/markdown-conversion";
import { getS3Object } from "~/server/clients/s3";
import { createDatabase } from "~/server/db/database-runtime";

import { readDocumentText } from "./document-text";

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the service imports its repository directly; the stub keeps the test off a database.
vi.mock("~/domains/image/server/repo/document-text", () => ({
  readDocumentSource: vi.fn(),
  retainDocumentText: vi.fn(),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- stubs the model call that converts PDFs.
vi.mock("~/server/ai/markdown-conversion", () => ({
  convertPdfToMarkdown: vi.fn(),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- stubs object storage reads.
vi.mock("~/server/clients/s3", () => ({ getS3Object: vi.fn() }));

const db = createDatabase(() => {
  throw new Error("Document text unit tests do not use a database");
});
const shortcode = testShortcode("image", "IMG-TEST");
const source = {
  id: testEntityId("image", "document-text"),
  key: "uploads/document.pdf",
  filename: "document.pdf",
  fingerprint: "fingerprint",
  result: null,
  cached: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readDocumentSource).mockResolvedValue(source);
  vi.mocked(getS3Object).mockResolvedValue(new Response("synthetic PDF"));
});

it("retains and returns OCR Markdown with only NUL characters removed", async () => {
  vi.mocked(convertPdfToMarkdown).mockResolvedValue({
    markdown: "\0# Résu\0mé\n\n  - Text\0\0 and 🥭\nLiteral \\u0000\0",
    tokens: 17,
  });
  const expected = {
    markdown: "# Résumé\n\n  - Text and 🥭\nLiteral \\u0000",
    tokens: 17,
  };

  await expect(readDocumentText(db, shortcode)).resolves.toEqual(expected);
  expect(convertPdfToMarkdown).toHaveBeenCalledWith(
    expect.any(Blob),
    source.filename,
    undefined,
    "preview",
  );
  expect(retainDocumentText).toHaveBeenCalledExactlyOnceWith(
    db,
    source.id,
    source.fingerprint,
    expected,
  );
});

it("rejects a conversion with no text after NUL removal", async () => {
  vi.mocked(convertPdfToMarkdown).mockResolvedValue({
    markdown: "\0 \n\0",
    tokens: 2,
  });

  await expect(readDocumentText(db, shortcode)).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message: "Could not extract text from this PDF.",
  });
  expect(retainDocumentText).not.toHaveBeenCalled();
});
