import { describe, expect, it } from "vite-plus/test";

import {
  freesImportSlot,
  heldCoordinatorRetry,
  isIsolateMemoryLimitError,
} from "./run-step-executor";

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

it("looks for ready mail only after a step that ended its Run's hold on a slot", () => {
  expect(freesImportSlot({ status: "terminal", runStatus: "failed" })).toBe(
    true,
  );
  expect(freesImportSlot({ status: "paused", stoppedRunning: true })).toBe(
    true,
  );
  for (const outcome of [
    { status: "continued", detail: "checkpoint" },
    { status: "waiting", detail: "waiting" },
    { status: "skipped", detail: "interrupted" },
    { status: "paused", detail: "idle" },
  ] as const)
    expect(freesImportSlot(outcome)).toBe(false);
});

it("retries a browser handoff once before the ordinary lease recovery probe", () => {
  const handoff = heldCoordinatorRetry(
    "purchase_repair",
    "member_prompt",
    null,
  );
  expect(handoff).toEqual({ reason: "browser_handoff", delaySeconds: 1 });
  const probe = heldCoordinatorRetry("purchase_repair", handoff?.reason, null);
  expect(probe).toEqual({ reason: "lease_recovery", delaySeconds: 185 });
  expect(
    heldCoordinatorRetry("purchase_repair", probe?.reason, null),
  ).toBeNull();
  expect(heldCoordinatorRetry("mail_import", "member_prompt", null)).toEqual(
    probe,
  );
});
