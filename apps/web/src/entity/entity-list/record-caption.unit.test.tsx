import { describe, expect, it } from "vite-plus/test";

import { createEditorTestQueryClient } from "#web/tests/editor-metadata.fixtures.ts";

import { recordCardMetadata } from "./record-caption";

describe("negotiated card figure", () => {
  it("keeps a free price and omits a missing price", () => {
    const client = createEditorTestQueryClient(["price"]);
    expect(
      recordCardMetadata(client, "price", { price: 0 }, 1, ["price"]).figure
        ?.key,
    ).toBe("price");
    expect(
      recordCardMetadata(client, "price", { price: null }, 1, ["price"]).figure,
    ).toBeUndefined();
  });
});
