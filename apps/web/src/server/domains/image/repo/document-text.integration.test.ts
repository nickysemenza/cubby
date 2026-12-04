import { imageShortcode } from "@cubby/schemas/identifiers";
import { withTestDb } from "tooling/test-setup";
import { expect, it } from "vitest";

import { findLexicalSearchCandidates } from "~/server/generic/search/service/search.service";

import { readDocumentSource, retainDocumentText } from "./document-text";
import { createUploadedImageRecord } from "./image";

const ctx = withTestDb();

it("retains a legacy PDF's text and makes it searchable on the first conversion", async () => {
  const file = await createUploadedImageRecord(ctx.db, {
    key: "documents/synthetic-pump.pdf",
    filename: "pump.pdf",
    contentType: "application/pdf",
    size: 512,
  });
  const code = imageShortcode.parse(file.shortcode);
  const source = await readDocumentSource(ctx.db, code);
  expect(source.cached).toBeNull();
  const text = {
    markdown: "Replace the synthetic impeller bushing.",
    tokens: 8,
  };
  await retainDocumentText(ctx.db, source.id, source.fingerprint, text);
  expect((await readDocumentSource(ctx.db, code)).cached).toEqual(text);
  const hits = await findLexicalSearchCandidates(ctx.db, {
    query: "impeller",
    entityKinds: ["image"],
  });
  expect(hits.map((hit) => hit.id)).toContain(code);
  await expect(
    retainDocumentText(ctx.db, source.id, "stale-fingerprint", text),
  ).rejects.toThrow("changed");
});
