import { fromPartial } from "@total-typescript/shoehorn";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

import { runServiceStub, withRemoteRunServices } from "./run-service-client";
import type { RunServiceRpc } from "./run-service-rpc";

const turn = {
  runId: crypto.randomUUID(),
  token: "turn",
  generation: crypto.randomUUID(),
  callerIsolateId: "synthetic",
};

/** Calls the real entrypoint over the loopback binding of a real coordinator. */
const fromCoordinator = <T>(work: (stub: RunServiceRpc) => Promise<T>) =>
  runInDurableObject(
    env.PURCHASE_IMPORT_RUN.getByName(crypto.randomUUID()),
    (_instance, state) => work(runServiceStub(state)),
  );

it("prepares repair services over loopback without a Run or database", async () => {
  await expect(
    fromCoordinator((stub) => stub.prepareRepair()),
  ).resolves.toBeUndefined();
});

it.each([
  { call: "a call without a turn", turn: { ...turn, token: "" } },
  { call: "a Run that is not an id", turn: { ...turn, runId: "run" } },
  { call: "a turn with extra fields", turn: { ...turn, scope: "admin" } },
  { call: "a method outside the list", method: "authorizeRetirement" },
])("refuses $call before it loads any service", async (scenario) => {
  expect(
    await fromCoordinator((stub) =>
      stub.call(
        scenario.turn ?? turn,
        // SAFETY: the callee must refuse what a forged caller could send.
        (scenario.method ?? "readRepair") as "readRepair",
        [{}, "synthetic-model"],
        { holds: async () => true, canceled: async () => null },
      ),
    ),
  ).toEqual({
    ok: false,
    error: {
      name: "Error",
      message: "Invalid Run service call.",
      retryable: false,
    },
  });
});

// This runtime has no database, so every accepted call fails inside the callee.
it("answers its own failure, so only a dead callee reads as a lost answer", async () => {
  const { signal } = new AbortController();
  const failures = await fromCoordinator((stub) => {
    const services = withRemoteRunServices(
      fromPartial({}),
      stub,
      turn.runId,
      () => turn,
      () => true,
    );
    return Promise.allSettled([
      services.mcpFetch(new Request("https://cubby.internal/x"), "synthetic"),
      services.writeRepair({}, "synthetic-model", signal),
    ]);
  });
  for (const failure of failures)
    expect(failure).toMatchObject({
      status: "rejected",
      reason: { message: expect.not.stringContaining("outcome is unknown") },
    });
});
