import { describe, expect, it } from "vite-plus/test";

import { isIsolateMemoryLimitError } from "./run-step-executor";

describe("isIsolateMemoryLimitError", () => {
  it("recognizes a Durable Object isolate memory reset, also as a cause", () => {
    const reset = new Error(
      "Durable Object's isolate exceeded its memory limit and was reset.",
    );
    expect(isIsolateMemoryLimitError(reset)).toBe(true);
    expect(
      isIsolateMemoryLimitError(
        new Error("Coordinator RPC failed", { cause: reset }),
      ),
    ).toBe(true);
    expect(isIsolateMemoryLimitError("Worker exceeded memory limit.")).toBe(
      true,
    );
  });

  it("leaves other coordinator failures to the ordinary retry ladder", () => {
    for (const error of [
      new Error("Network connection lost."),
      new Error("Durable Object reset because its code was updated."),
      undefined,
      { message: "exceeded its memory limit" },
    ])
      expect(isIsolateMemoryLimitError(error)).toBe(false);
  });
});
