import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as machineryClient from "~/server/machinery/client";

import { loadRunPasses } from "./work";

const unusedQueryClient = {
  execute: vi.fn(),
};

const runSummary = (
  overrides: Partial<ActiveRunSummary> = {},
): ActiveRunSummary => ({
  runId: "00000000-0000-0000-0000-000000000001",
  shortcode: null,
  purpose: "mail_import",
  status: "running",
  waitingCause: null,
  waitingDetail: null,
  waitingGateKey: null,
  retryAt: null,
  yieldedToDaylight: false,
  updatedAt: "2026-12-01T10:00:00.000Z",
  finishedAt: null,
  ...overrides,
});

describe("loadRunPasses", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["completed", "done"],
    ["cancelled", "ended"],
    ["cancelling", "ended"],
    ["failed", "stuck"],
    ["running", "working"],
    ["waiting", "waiting"],
    ["held", "waiting"],
  ] as const)(
    "maps %s run status to %s string kernelStage",
    async (status, expectedStage) => {
      const finishedAt =
        status === "completed" || status === "cancelled"
          ? "2026-12-01T10:05:00.000Z"
          : null;
      vi.spyOn(machineryClient, "getHouseholdMachineryStub").mockReturnValue(
        fromPartial({
          getRun: vi.fn(async () =>
            runSummary({
              status,
              finishedAt,
              waitingDetail:
                status === "failed" ? "synthetic failure detail" : null,
            }),
          ),
        }),
      );

      const passes = await loadRunPasses(
        unusedQueryClient,
        "00000000-0000-0000-0000-000000000001",
      );

      expect(passes).toHaveLength(1);
      expect(passes[0]).toMatchObject({
        name: "mail_import",
        key: "00000000-0000-0000-0000-000000000001",
        stage: expectedStage,
        lastError: status === "failed" ? "synthetic failure detail" : null,
        doneAt: status === "completed" ? finishedAt : null,
        cancelledAt: status === "cancelled" ? finishedAt : null,
      });
    },
  );
});
