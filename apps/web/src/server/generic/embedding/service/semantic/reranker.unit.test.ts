import { describe, expect, it } from "vite-plus/test";

import { estimateRerankInputTokens } from "./reranker";

describe("estimateRerankInputTokens", () => {
  it("estimates char-based tokens across query+context pairs and caps each pair at 512", () => {
    expect(
      estimateRerankInputTokens("abcd", [
        { text: "abcdefgh" },
        { text: "1234" },
      ]),
    ).toBe(5);
    expect(
      estimateRerankInputTokens("a".repeat(400), [
        { text: "b".repeat(3000) },
        { text: "c".repeat(40) },
      ]),
    ).toBe(512 + 110);
  });
});
