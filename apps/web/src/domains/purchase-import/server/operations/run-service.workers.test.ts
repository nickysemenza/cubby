import { importRunAgentIdentity } from "@cubby/schemas/import-run-agent";
import { fromPartial } from "@total-typescript/shoehorn";
import { runInDurableObject } from "cloudflare:test";
import * as workers from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

import type { RunServices } from "~/domains/purchase-agent/server/service/environment";
import {
  withPlacedRunServices,
  getPlacedRunServiceCall,
} from "~/server/workflows/runs/hosted-coordinator";

import { runServiceStub, withRemoteRunServices } from "./run-service-client";
import { prepareRepairServices } from "./run-service-executor";
import type { RunServiceCall, RunServiceRpc } from "./run-service-rpc";

// Warming loads these on demand, and a cold graph can outlast one test's time
// limit on CI. Load it with the file, which has no limit.
await Promise.all([
  import("./agent-services"),
  import("~/server/http/authenticate"),
  import("~/server/mcp/private-repair-read"),
]);

const { env } = workers;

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

it("warms repair services in the caller without a Run or database", async () => {
  await expect(prepareRepairServices()).resolves.toBeUndefined();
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

it("forwards the wire format, claim probe, and cancellation through the placed loopback", async () => {
  const stub = env.PURCHASE_IMPORT_RUN.getByName(
    importRunAgentIdentity(turn.runId, "mail_import"),
  );
  await runInDurableObject(stub, (instance) => {
    // Stub admission and the agent, leaving the host and both RPC hops real.
    const host = instance as unknown as {
      remoteServices(local: RunServices): RunServices;
      agent: Promise<unknown>;
      agentServices: Promise<unknown>;
    };
    const services = host.remoteServices(fromPartial({}));
    host.agentServices = Promise.resolve({
      checkCoordinatorAndFenceDispatch: async () => ({ retired: false }),
    });
    host.agent = Promise.resolve({
      __unsafe_ensureInitialized: async () => {},
      flushTracing: async () => {},
      dispatch: async () => {
        const result = await services.mcpFetch(
          new Request("https://cubby.internal/synthetic", {
            method: "POST",
            body: Uint8Array.of(0, 128, 255),
          }),
          "synthetic-model",
        );
        expect(result.status).toBe(201);
        expect(result.headers.get("x-held")).toBe("true");
        expect(new Uint8Array(await result.arrayBuffer())).toEqual(
          Uint8Array.of(0, 128, 255),
        );

        const abort = new AbortController();
        const pending = services.writeRepair(
          {},
          "synthetic-model",
          abort.signal,
        );
        abort.abort(new DOMException("Synthetic stop", "AbortError"));
        expect(await pending).toEqual({
          held: true,
          canceled: { name: "AbortError", message: "Synthetic stop" },
        });
        return { accepted: true };
      },
    });
  });
  // Workerd supplies the global loopback exports, but the checked-in types omit it.
  const {
    exports: { RunServiceWireTest },
  } = workers as typeof workers & {
    exports: { RunServiceWireTest: { call: RunServiceCall } };
  };
  await withPlacedRunServices(
    { exports: { PurchaseRunServices: RunServiceWireTest } },
    async () => {
      await expect(
        stub.dispatch(
          fromPartial({}),
          {
            mode: "run_actor",
            ...turn,
            sendBefore: Date.now() + 60_000,
          },
          getPlacedRunServiceCall(),
        ),
      ).resolves.toEqual({ accepted: true });
    },
  );
  await expect(stub.holdsClaim(turn.token, turn.generation)).resolves.toBe(
    true,
  );
  await expect(stub.holdsClaim("other", turn.generation)).resolves.toBe(false);
  await expect(stub.holdsClaim(turn.token, "other")).resolves.toBe(false);
  await runInDurableObject(stub, (instance) => {
    (instance as unknown as { retiring: boolean }).retiring = true;
  });
  await expect(stub.holdsClaim(turn.token, turn.generation)).resolves.toBe(
    false,
  );
});
