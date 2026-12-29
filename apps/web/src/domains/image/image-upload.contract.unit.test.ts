import { mcpAttachFileInput } from "@cubby/schemas/image";
import { describe, expect, it } from "vite-plus/test";

import { imageUploadContract } from "./image-upload.contract";

const attachFileItem = imageUploadContract.ops.attachFile.input;
const purchase = { entityId: "PUR-AAAA", uploadId: "IMG-AAAA" };

describe("file attachment input", () => {
  it("requires a document kind for purchases on both attachment paths", () => {
    for (const [schema, input] of [
      [attachFileItem, purchase],
      [mcpAttachFileInput, { ...purchase, entityKind: "purchase" }],
    ] as const) {
      expect(schema.safeParse(input).error?.issues ?? []).toContainEqual(
        expect.objectContaining({ path: ["documentKind"] }),
      );
      expect(
        schema.safeParse({ ...input, documentKind: "receipt" }).success,
      ).toBe(true);
    }
  });

  it("rejects empty inline data, including when a valid source is present", () => {
    const product = { entityKind: "product", entityId: "PRD-AAAA" };
    expect(mcpAttachFileInput.safeParse({ ...product, data: "" }).success).toBe(
      false,
    );
    expect(
      mcpAttachFileInput.safeParse({
        ...product,
        url: "https://example.com/file.pdf",
        data: "",
      }).success,
    ).toBe(false);
    expect(
      mcpAttachFileInput.safeParse({ ...product, data: "YQ==" }).success,
    ).toBe(true);
  });
});
