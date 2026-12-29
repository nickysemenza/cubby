import { expect, it, vi } from "vite-plus/test";

import {
  isolateActivity,
  withIsolateActivity,
  withModelActivity,
  memorySnapshot,
} from "./isolate-activity";
import { getLogContext } from "./log";
import { setWasmMemorySnapshotProvider } from "./tracing";

it("separates concurrent invocation logs and releases bytes even after a failed turn", async () => {
  const before = isolateActivity();
  const gate = Promise.withResolvers<void>();
  const first = withIsolateActivity("cf.queue", async () => {
    const fields = getLogContext();
    await gate.promise;
    expect(getLogContext()).toEqual(fields);
    return fields;
  });
  const second = await withIsolateActivity("purchase-agent.work", async () => {
    const fields = getLogContext();
    await expect(
      withModelActivity(1024, () =>
        withModelActivity(32, async () => {
          expect(isolateActivity()).toMatchObject({
            activeQueues: before.activeQueues + 1,
            activeAgents: before.activeAgents + 1,
            activeModelTurns: before.activeModelTurns + 2,
            activeModelRequestBytes: before.activeModelRequestBytes + 1056,
          });
          throw new Error("provider stopped");
        }),
      ),
    ).rejects.toThrow("provider stopped");
    return fields;
  }).finally(() => {
    gate.resolve();
  });
  const previous = await first;
  expect(previous?.isolateId).toBeTruthy();
  expect(second?.isolateId).toEqual(previous?.isolateId);
  expect(second?.isolateInvocation).not.toEqual(previous?.isolateInvocation);
  expect(isolateActivity()).toEqual(before);
});
it("does not turn missing metrics or a broken log sink into a retry", async () => {
  setWasmMemorySnapshotProvider(() => {
    throw Error("unavailable");
  });
  const sink = vi.spyOn(console, "info").mockImplementation(() => {
    throw Error("broken");
  });
  try {
    expect(memorySnapshot()).toMatchObject({ wasmSampleFailed: true });
    await expect(withModelActivity(50, async () => 42)).resolves.toBe(42);
    expect(isolateActivity().activeModelRequestBytes).toBe(0);
  } finally {
    sink.mockRestore();
    setWasmMemorySnapshotProvider(() => ({}));
  }
});
