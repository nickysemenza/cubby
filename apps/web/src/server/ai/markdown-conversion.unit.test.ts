import { expect, it } from "vite-plus/test";

import {
  convertPdfToMarkdown,
  type PdfMarkdownPort,
} from "./markdown-conversion";

const pdf = new Uint8Array([1]);
const port = (data: string): PdfMarkdownPort => ({
  toMarkdown: async () => ({
    id: "test",
    name: "receipt.pdf",
    mimeType: "application/pdf",
    format: "markdown",
    data,
    tokens: 8000,
  }),
});

it("keeps the entire document at the extraction boundary", async () => {
  const markdown = "x".repeat(30_000);
  await expect(
    convertPdfToMarkdown(pdf, "receipt.pdf", port(markdown)),
  ).resolves.toEqual({ markdown, tokens: 8000 });
});

it("marks limited previews and keeps Unicode intact at the cutoff", async () => {
  const suffix = "\n… [Preview truncated]";
  const prefix = "x".repeat(30_000 - suffix.length - 1);
  const result = await convertPdfToMarkdown(
    pdf,
    "receipt.pdf",
    port(prefix + "🍊" + "y".repeat(100)),
    "preview",
  );
  expect(result?.markdown).toBe(prefix + suffix);
});

it("keeps unreadable PDF characters between digits without guessing", async () => {
  const input = port("ref 12\u000034");
  await expect(
    convertPdfToMarkdown(pdf, "receipt.pdf", input),
  ).resolves.toEqual({
    markdown: "ref 12\uFFFD34",
    tokens: 8000,
  });
  await expect(
    convertPdfToMarkdown(pdf, "receipt.pdf", port("\0 \n\0")),
  ).resolves.toBeNull();
});
