/**
 * Failures: a lost answer reads as a refusal or as "nothing was saved"; a
 * dead executor isolate counts as a reset of its healthy coordinator; an error
 * loses the name or code that decides whether Pi retries.
 */
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import type { RunServices } from "~/domains/purchase-agent/server/service/environment";
import { isExpectedAppError } from "~/server/errors/app-error";
import { unreportedReason } from "~/server/errors/unreported-error";
import { WorkRetryableError } from "~/server/errors/work-errors";
import {
  getPlacedRunServiceCall,
  withPlacedRunServices,
} from "~/server/workflows/runs/hosted-coordinator";
import { isIsolateMemoryLimitError } from "~/server/workflows/runs/run-step-executor";

import { withRemoteRunServices } from "./run-service-client";
import type { RunServiceFailure, RunServiceRpc } from "./run-service-rpc";

const reset = () => new Error("Worker exceeded memory limit.");

function coordinator(answer: () => ReturnType<RunServiceRpc["call"]>) {
  const sent: Parameters<RunServiceRpc["call"]>[] = [];
  const onLost = vi.fn();
  const services = withRemoteRunServices(
    fromPartial<RunServices>({}),
    fromPartial({
      call: (...call: Parameters<RunServiceRpc["call"]>) => {
        sent.push(call);
        return answer();
      },
    }),
    "run",
    () => ({ token: "turn", generation: "dispatch" }),
    () => true,
    () => onLost,
  );
  const write = () =>
    services.writeRepair(
      { requestKey: "first" },
      "synthetic-model",
      new AbortController().signal,
    );
  return { sent, write, onLost };
}

describe("coordinator service calls", () => {
  it("keeps optional product research local when the page cannot send again", async () => {
    const call = vi.fn<RunServiceRpc["call"]>();
    const runId = crypto.randomUUID();
    const unconfigured = withRemoteRunServices(
      fromPartial({}),
      { call },
      runId,
      () => undefined,
      () => true,
    );
    expect(unconfigured.productResearch).toBeUndefined();
    const result = { status: "unverified", reason: "stale_target" } as const;
    const reserved = { kind: "settled", result } as const;
    const reserve = vi.fn(async () => reserved);
    const verify = vi.fn(async () => result);
    const services = withRemoteRunServices(
      fromPartial({ productResearch: { reserve, verify } }),
      { call },
      runId,
      () => undefined,
      () => false,
    );
    const input = {
      callId: "synthetic",
      generation: "generation",
      focus: "listing" as const,
    };
    const verification = { ...input, revision: "synthetic", sources: [] };
    await expect(services.productResearch?.reserve(input)).resolves.toEqual(
      reserved,
    );
    await expect(
      services.productResearch?.verify(verification),
    ).resolves.toEqual(result);
    expect(reserve).toHaveBeenCalledWith(input);
    expect(verify).toHaveBeenCalledWith(verification);
    expect(call).not.toHaveBeenCalled();
  });

  it("reports one lost answer as unknown, not as a coordinator reset", async () => {
    const { sent, write, onLost } = coordinator(() => Promise.reject(reset()));
    const lost = await write().catch((error: unknown) => error);
    expect(sent).toHaveLength(1);
    expect(lost).toBeInstanceOf(WorkRetryableError);
    expect(String(lost)).toMatch(/outcome is unknown.*same request key/u);
    expect(isIsolateMemoryLimitError(lost)).toBe(false);
    expect(onLost).toHaveBeenCalledOnce();
  });

  it("stops waiting for a call that never answers, and stops vouching for it", async () => {
    vi.useFakeTimers();
    try {
      const { sent, write, onLost } = coordinator(() => new Promise(() => {}));
      const lost = write().catch(String);
      expect(await sent[0]![3].holds()).toBe(true);
      await vi.advanceTimersByTimeAsync(200_000);
      expect(await lost).toContain("outcome is unknown");
      expect(await sent[0]![3].holds()).toBe(false);
      expect(onLost).toHaveBeenCalledOnce();
      expect(sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[Partial<RunServiceFailure>, ReturnType<typeof unreportedReason>]>([
    [{ name: "ClaimLapsedError" }, "superseded"],
    [{ name: "HouseholdWriteBusyError", retryable: true }, "retryable"],
    [{ code: "CONFLICT", reason: "SYNTHETIC_REASON" }, "refusal"],
    [{}, null],
  ])("keeps what decides a retry for %o", async (failure, reason) => {
    const { sent, write, onLost } = coordinator(async () => ({
      ok: false,
      error: {
        name: "Error",
        message: "Synthetic failure",
        retryable: false,
        ...failure,
      },
    }));
    const error = await write().catch((thrown: unknown) => thrown);
    expect(sent).toHaveLength(1);
    expect(onLost).not.toHaveBeenCalled();
    expect(error).toMatchObject({ message: "Synthetic failure" });
    expect(unreportedReason(error)).toBe(reason);
    expect(isExpectedAppError(error)).toBe(reason === "refusal");
  });
});

it("exposes the placed loopback only to the invocation that supplied it", async () => {
  const call = vi.fn().mockResolvedValue({ ok: true, value: null });
  const pending = Promise.withResolvers<void>();
  const callback = withPlacedRunServices(
    { exports: { PurchaseRunServices: { call } } },
    async () => {
      await pending.promise;
      return getPlacedRunServiceCall();
    },
  );
  await withPlacedRunServices({}, async () => {
    expect(getPlacedRunServiceCall()).toBeUndefined();
  });
  pending.resolve();
  expect(await callback).toBeTypeOf("function");
  expect(getPlacedRunServiceCall()).toBeUndefined();
});

it("starts at most 16 calls for one placed request, whichever Run sends them", async () => {
  const call = vi.fn().mockResolvedValue({ ok: true, value: null });
  await withPlacedRunServices(
    { exports: { PurchaseRunServices: { call } } },
    async () => {
      const send = getPlacedRunServiceCall()!;
      const answers = await Promise.all(
        Array.from({ length: 18 }, () =>
          send(fromPartial({}), "claimNextWork", [], fromPartial({})),
        ),
      );
      expect(answers.filter((answer) => answer === null)).toHaveLength(2);
    },
  );
  expect(call).toHaveBeenCalledTimes(16);
});
