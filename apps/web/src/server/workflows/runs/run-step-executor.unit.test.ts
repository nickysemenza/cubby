import { describe, expect, it } from "vite-plus/test";

import { COORDINATOR_SLOT_POOL } from "~/server/machinery/cron-gate/client";
import { createTestSqlStorage } from "~/server/machinery/cron-gate/cron-gate.fixtures";
import { CronGateDurableObjectImpl } from "~/server/machinery/cron-gate/durable-object-impl";

import {
  coordinatorMaxSlots,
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

describe("coordinator slot reservation", () => {
  it("caps automatic mail_import at MAX_COORDINATOR_SLOTS - 1 while leaving the 4th slot open for member mail and other coordinators", async () => {
    expect(coordinatorMaxSlots("mail_import", false)).toBe(3);
    expect(coordinatorMaxSlots("mail_import", true)).toBe(4);
    expect(coordinatorMaxSlots("purchase_repair", false)).toBe(4);
    expect(coordinatorMaxSlots("photo_inventory", false)).toBe(4);

    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const nowMs = 1_700_000_000_000;

    // Three automatic mail_import Runs acquire the first three coordinator slots.
    for (const index of [1, 2, 3]) {
      const result = await gate.acquireSlot(
        COORDINATOR_SLOT_POOL,
        `auto-mail-${index}`,
        `tok-${index}`,
        {
          maxSlots: coordinatorMaxSlots("mail_import", false),
          leaseMs: 60_000,
          nowMs,
        },
      );
      expect(result.acquired).toBe(true);
    }

    // A fourth automatic mail_import is refused so one slot stays free.
    const fourthAuto = await gate.acquireSlot(
      COORDINATOR_SLOT_POOL,
      "auto-mail-4",
      "tok-4",
      {
        maxSlots: coordinatorMaxSlots("mail_import", false),
        leaseMs: 60_000,
        nowMs,
      },
    );
    expect(fourthAuto).toMatchObject({ acquired: false, reason: "pool_full" });

    // A member-started mail_import (or non-mail coordinator) can take the 4th slot.
    const memberMail = await gate.acquireSlot(
      COORDINATOR_SLOT_POOL,
      "member-mail-1",
      "tok-member",
      {
        maxSlots: coordinatorMaxSlots("mail_import", true),
        leaseMs: 60_000,
        nowMs,
      },
    );
    expect(memberMail).toMatchObject({ acquired: true, activeCount: 4 });

    // Once all 4 slots are held, a 5th request is refused.
    const fifth = await gate.acquireSlot(
      COORDINATOR_SLOT_POOL,
      "repair-1",
      "tok-repair",
      {
        maxSlots: coordinatorMaxSlots("purchase_repair", false),
        leaseMs: 60_000,
        nowMs,
      },
    );
    expect(fifth).toMatchObject({ acquired: false, reason: "pool_full" });
  });
});
