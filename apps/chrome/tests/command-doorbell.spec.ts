import { expect, test } from "@playwright/test";

import {
  connect,
  fireAlarm,
  launch,
  openSettings,
  quiet,
  type Harness,
} from "./harness.ts";
import type { MockCubby } from "./mock-cubby.ts";

const ORDER_ONE = "https://shop.example/orders/501234";
const ORDER_TWO = "https://shop.example/orders/501235";

const orderHtml = (id: string) =>
  `<!doctype html><title>Order #${id}</title><main><h1>Order #${id}</h1><p>Synthetic order confirmation details for immediate doorbell pickup.</p></main>`;

function queueReadCommand(
  mock: MockCubby,
  url: string,
  runShortcode = "RUN-AAAA",
) {
  const id = crypto.randomUUID();
  mock.commands.push({
    id,
    claimToken: crypto.randomUUID(),
    claimExpiresAt: new Date(Date.now() + 90_000).toISOString(),
    runShortcode: runShortcode as MockCubby["commands"][number]["runShortcode"],
    kind: "read",
    url,
    expectedHost: new URL(url).hostname,
    sectionHint: null,
  });
  return id;
}

async function disableTasksAlarm(harness: Harness) {
  await harness.worker.evaluate(() => chrome.alarms.clear("cubby-tasks"));
}

async function waitForIdleRunner(harness: Harness) {
  await harness.worker.evaluate(() =>
    navigator.locks.request("cubby-runner", async () => {}),
  );
}

async function installDoorbellHooks(harness: Harness) {
  type WorkerHooks = typeof globalThis & {
    __doorbellPingTimers: Map<number, () => void>;
    __doorbellDelays: number[];
    __doorbellSockets: WebSocket[];
    __flushDoorbellPing: () => number;
    __countDoorbellPing: () => number;
  };
  await harness.worker.evaluate(() => {
    const scope = globalThis as WorkerHooks;
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
    const pingTimers = new Map<number, () => void>();
    const delays: number[] = [];
    let nextId = -1;
    scope.__doorbellPingTimers = pingTimers;
    scope.__doorbellDelays = delays;
    globalThis.setTimeout = ((
      handler: TimerHandler,
      delay = 0,
      ...args: unknown[]
    ) => {
      if (typeof handler === "function") {
        delays.push(delay);
        if (delay === 22_000) {
          const id = nextId--;
          pingTimers.set(id, () => handler(...args));
          return id;
        }
      }
      return realSetTimeout(handler, delay, ...args);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: number) => {
      if (!pingTimers.delete(Number(id))) realClearTimeout(id);
    }) as typeof clearTimeout;
    scope.__countDoorbellPing = () => pingTimers.size;
    scope.__flushDoorbellPing = () => {
      const entries = [...pingTimers];
      pingTimers.clear();
      for (const [, fire] of entries) fire();
      return entries.length;
    };

    const sockets: WebSocket[] = [];
    scope.__doorbellSockets = sockets;
    const NativeWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, argArray) {
        const instance = Reflect.construct(
          target,
          argArray,
          target,
        ) as WebSocket;
        sockets.push(instance);
        return instance;
      },
    });
  });

  return {
    countPing: () =>
      harness.worker.evaluate(() =>
        (globalThis as WorkerHooks).__countDoorbellPing(),
      ),
    flushPing: () =>
      harness.worker.evaluate(() =>
        (globalThis as WorkerHooks).__flushDoorbellPing(),
      ),
    delays: () =>
      harness.worker.evaluate(() => [
        ...(globalThis as WorkerHooks).__doorbellDelays,
      ]),
    clearDelays: () =>
      harness.worker.evaluate(() => {
        (globalThis as WorkerHooks).__doorbellDelays.length = 0;
      }),
    socketCount: () =>
      harness.worker.evaluate(
        () => (globalThis as WorkerHooks).__doorbellSockets.length,
      ),
    dispatchStaleEvents: (index: number, revision: string) =>
      harness.worker.evaluate(
        ({ socketIndex, rev }) => {
          const ws = (globalThis as WorkerHooks).__doorbellSockets[socketIndex];
          if (!ws) throw new Error(`Missing recorded socket ${socketIndex}`);
          ws.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "ring",
                topic: "capture.commands",
                revision: rev,
              }),
            }),
          );
          ws.dispatchEvent(
            new CloseEvent("close", {
              code: 1008,
              reason: "Reconnect to authenticate again",
            }),
          );
        },
        { socketIndex: index, rev: revision },
      ),
  };
}

test("picks up commands immediately on ring without open tabs, even during quiet hours, with no evidence discovery", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  let evidenceCalls = 0;
  try {
    const hour = new Date().getUTCHours();
    mock.setConfig((config) => {
      config.quietHours = {
        timeZone: "UTC",
        startHour: hour,
        endHour: (hour + 2) % 24,
      };
    });
    mock.setEvidence(() => {
      evidenceCalls += 1;
      return { action: "claim", version: 1, claim: null };
    });
    await harness.serve(ORDER_ONE, orderHtml("501234"));

    const options = await connect(harness);
    await harness.worker.evaluate(() =>
      chrome.storage.local.set({
        "trackingChoice:https://carrier.example": "on",
      }),
    );
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
    expect(mock.doorbell.attempts[0]).toMatchObject({
      path: "/api/doorbell",
      topic: "capture.commands",
      since: null,
      queryKeys: ["topic"],
      hasTicket: true,
      accepted: true,
    });

    await disableTasksAlarm(harness);
    await options.close();
    expect(
      harness.context.pages().every((page) => page.url() === "about:blank"),
    ).toBe(true);

    // The initial `ready` frame does nothing: no command poll and no discovery.
    const pollsBefore = mock.callsTo("commands/next").length;
    await quiet(500);
    expect(mock.callsTo("commands/next").length).toBe(pollsBefore);
    expect(evidenceCalls).toBe(0);

    queueReadCommand(mock, ORDER_ONE);
    expect(mock.doorbell.ring()).toBe(1);

    await expect.poll(() => mock.results.length).toBe(1);
    expect(mock.results[0]?.outcome).toBe("completed");
    if (mock.results[0]?.outcome === "completed") {
      expect(mock.results[0].observation.text).toContain("Order #501234");
    }

    // One commands-only interactive poll; quiet hours suppresses continuation
    // follow-up and regular evidence discovery never runs.
    await quiet(600);
    const ringPolls = mock.callsTo("commands/next").slice(pollsBefore);
    expect(ringPolls).toHaveLength(1);
    expect(ringPolls[0]?.body).toEqual({ skipImages: true });
    expect(evidenceCalls).toBe(0);
  } finally {
    await harness.cleanup();
  }
});

test("sends 22s plain ping/pong, reconnects immediately on 1008 with since revision, and backs off on abrupt drop", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(ORDER_ONE, orderHtml("501234"));
    await harness.serve(ORDER_TWO, orderHtml("501235"));

    const hooks = await installDoorbellHooks(harness);
    const options = await connect(harness);
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
    await expect.poll(() => hooks.countPing()).toBe(1);
    await expect
      .poll(() => mock.callsTo("commands/next").length)
      .toBeGreaterThanOrEqual(1);
    await waitForIdleRunner(harness);
    await disableTasksAlarm(harness);
    await options.close();

    const firstConn = mock.doorbell.connections[0]!;
    const rev1 = mock.doorbell.revision;

    // 22s keepalive sends plain "ping" and stays open on automatic "pong".
    expect(await hooks.flushPing()).toBe(1);
    await expect.poll(() => mock.doorbell.pings).toBe(1);
    expect(mock.doorbell.receivedMessages).toEqual(["ping"]);
    await expect.poll(() => hooks.countPing()).toBe(1);
    expect(firstConn.closed).toBe(false);

    // Expiry is discovered on a ring. The authenticated command endpoint
    // can claim work even while the replacement socket ticket is stalled.
    let release!: () => void;
    mock.doorbell.holdTicketsUntil(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const rev2 = mock.doorbell.advanceRevision();
    queueReadCommand(mock, ORDER_ONE);
    queueReadCommand(mock, ORDER_TWO);
    const pollsBefore = mock.callsTo("commands/next").length;
    await hooks.clearDelays();
    firstConn.close(1008, "Reconnect to authenticate again");
    try {
      await expect
        .poll(() => mock.commands.length, { timeout: 3500 })
        .toBeLessThan(2);
      expect(mock.doorbell.attempts).toHaveLength(1);
    } finally {
      release();
    }

    await expect.poll(() => mock.doorbell.attempts.length).toBe(2);
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
    expect(await hooks.delays()).toContain(0);
    expect(mock.doorbell.attempts[1]).toMatchObject({
      path: "/api/doorbell",
      topic: "capture.commands",
      since: rev1,
      queryKeys: ["topic", "since"],
      hasTicket: true,
      accepted: true,
    });

    await expect.poll(() => mock.results.length).toBe(2);
    const polls = mock.callsTo("commands/next").slice(pollsBefore);
    expect(polls.length).toBeGreaterThanOrEqual(2);
    for (const poll of polls) expect(poll.body).toEqual({ skipImages: true });

    // Abrupt non-1008 drop uses bounded backoff instead of immediate reconnect
    // and keeps the latest revision on the same live connection.
    const secondConn = mock.doorbell.connections[0]!;
    await hooks.clearDelays();
    secondConn.destroy();
    await expect
      .poll(async () => (await hooks.delays()).includes(1_000))
      .toBe(true);
    await expect.poll(() => mock.doorbell.attempts.length).toBe(3);
    expect(mock.doorbell.attempts[2]).toMatchObject({
      since: rev2,
      queryKeys: ["topic", "since"],
      accepted: true,
    });
  } finally {
    await harness.cleanup();
  }
});

test("guards stale socket callbacks and cleans up promptly on pause, grant switch and refusal", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(ORDER_ONE, orderHtml("501234"));

    const hooks = await installDoorbellHooks(harness);
    const options = await connect(harness);
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
    await expect
      .poll(() => mock.callsTo("commands/next").length)
      .toBeGreaterThanOrEqual(1);
    await waitForIdleRunner(harness);
    await disableTasksAlarm(harness);

    // Pause closes the socket promptly and ignores late ring/close events on it.
    const conn1 = mock.doorbell.connections[0]!;
    await options.getByLabel("Pause this browser").check();
    await expect.poll(() => conn1.closed).toBe(true);
    expect(mock.doorbell.connections).toHaveLength(0);

    queueReadCommand(mock, ORDER_ONE);
    const pollsWhilePaused = mock.callsTo("commands/next").length;
    const attemptsWhilePaused = mock.doorbell.attempts.length;
    await hooks.dispatchStaleEvents(0, crypto.randomUUID());
    await quiet(500);
    expect(mock.callsTo("commands/next").length).toBe(pollsWhilePaused);
    expect(mock.doorbell.attempts.length).toBe(attemptsWhilePaused);
    expect(mock.results).toHaveLength(0);

    // Unpausing opens a fresh connection without stale revision history.
    mock.commands.length = 0;
    await options.getByLabel("Pause this browser").uncheck();
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
    expect(mock.doorbell.attempts.at(-1)).toMatchObject({
      since: null,
      queryKeys: ["topic"],
      accepted: true,
    });

    // Unpause starts its own config refresh. The socket can open before
    // the heartbeat finishes and schedules that refresh's command poll.
    // Drain it so it cannot satisfy the reload assertion below.
    await expect
      .poll(() => mock.callsTo("commands/next").length)
      .toBeGreaterThan(pollsWhilePaused);
    await waitForIdleRunner(harness);

    // Switching grants replaces the socket, resets revision, and ignores late
    // events from the old grant's socket.
    const conn2 = mock.doorbell.connections[0]!;
    const oldGrantSocketIndex = (await hooks.socketCount()) - 1;
    const pollsBeforeReload = mock.callsTo("commands/next").length;
    mock.setConfig((config) => {
      config.grant.id = "00000000-0000-4000-8000-000000000002";
    });
    await options.reload();
    await expect.poll(() => conn2.closed).toBe(true);
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
    expect(mock.doorbell.attempts.at(-1)).toMatchObject({
      since: null,
      queryKeys: ["topic"],
      accepted: true,
    });
    // Wait for reload's refreshConfig poll to settle before checking stale ring.
    await expect
      .poll(() => mock.callsTo("commands/next").length)
      .toBeGreaterThan(pollsBeforeReload);
    await waitForIdleRunner(harness);
    queueReadCommand(mock, ORDER_ONE);
    const pollsBeforeStale = mock.callsTo("commands/next").length;
    const attemptsBeforeStale = mock.doorbell.attempts.length;
    await hooks.dispatchStaleEvents(oldGrantSocketIndex, crypto.randomUUID());
    await quiet(500);
    expect(mock.callsTo("commands/next").length).toBe(pollsBeforeStale);
    expect(mock.doorbell.attempts.length).toBe(attemptsBeforeStale);
    expect(mock.results).toHaveLength(0);

    // Explicit refusal/disablement closes the socket and stops reconnecting.
    const conn3 = mock.doorbell.connections[0]!;
    await openSettings(options);
    await options.getByRole("button", { name: "Disable this browser" }).click();
    await expect.poll(() => conn3.closed).toBe(true);
    const attemptsAfterRefusal = mock.doorbell.attempts.length;
    await quiet(1_200);
    expect(mock.doorbell.connections).toHaveLength(0);
    expect(mock.doorbell.attempts.length).toBe(attemptsAfterRefusal);
  } finally {
    await harness.cleanup();
  }
});

test("closes the doorbell while activating a staged update and reconnects if activation fails", async () => {
  const harness = await launch("consented", { updater: true });
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const options = await connect(harness);
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
    await expect
      .poll(() => mock.callsTo("commands/next").length)
      .toBeGreaterThanOrEqual(1);
    await waitForIdleRunner(harness);
    await disableTasksAlarm(harness);

    type UpdaterStub = typeof globalThis & {
      __activateStarted?: boolean;
      __finishActivate?: () => void;
    };
    await harness.worker.evaluate(() => {
      const scope = globalThis as UpdaterStub;
      Object.defineProperty(chrome.runtime, "sendNativeMessage", {
        value: (
          _host: string,
          request: { cmd?: string },
          done: (value: unknown) => void,
        ) => {
          if (request.cmd === "activate") {
            scope.__activateStarted = true;
            scope.__finishActivate = () =>
              done({ ok: false, message: "Hold activation" });
            return;
          }
          done({ ok: false });
        },
      });
    });

    const conn1 = mock.doorbell.connections[0]!;
    const activatePromise = options.evaluate(() =>
      chrome.runtime.sendMessage({ type: "updater-activate" }),
    );
    await expect
      .poll(() =>
        harness.worker.evaluate(
          () => (globalThis as UpdaterStub).__activateStarted === true,
        ),
      )
      .toBe(true);
    await expect.poll(() => conn1.closed).toBe(true);
    expect(mock.doorbell.connections).toHaveLength(0);
    const attemptsDuringUpdate = mock.doorbell.attempts.length;
    await quiet(400);
    expect(mock.doorbell.attempts.length).toBe(attemptsDuringUpdate);

    await harness.worker.evaluate(() => {
      (globalThis as UpdaterStub).__finishActivate?.();
    });
    await expect(activatePromise).resolves.toEqual({
      ok: false,
      message: "Hold activation",
    });
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
  } finally {
    await harness.cleanup();
  }
});

test("restores a doorbell whose retries ran out during quiet hours", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    const hour = new Date().getUTCHours();
    mock.setConfig((config) => {
      config.quietHours = {
        timeZone: "UTC",
        startHour: hour,
        endHour: (hour + 2) % 24,
      };
    });
    await harness.serve(ORDER_ONE, orderHtml("501234"));
    mock.doorbell.setRejectStatus(400);

    const options = await connect(harness);
    await options.close();
    await expect
      .poll(() => mock.doorbell.attempts.length, { timeout: 10_000 })
      .toBe(3);
    mock.doorbell.setRejectStatus(null);

    // The minute alarm stays silent overnight.
    await fireAlarm(harness, "cubby-tasks");
    await quiet(500);
    expect(mock.doorbell.attempts).toHaveLength(3);

    const pollsBefore = mock.callsTo("commands/next").length;
    await fireAlarm(harness, "cubby-config");
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
    expect(mock.callsTo("commands/next")).toHaveLength(pollsBefore);

    // An open connection is left alone.
    await fireAlarm(harness, "cubby-config");
    await quiet(500);
    expect(mock.doorbell.attempts).toHaveLength(4);

    queueReadCommand(mock, ORDER_ONE);
    expect(mock.doorbell.ring()).toBe(1);
    await expect.poll(() => mock.results.length).toBe(1);
    expect(mock.results[0]?.outcome).toBe("completed");
  } finally {
    await harness.cleanup();
  }
});

test("avoids noisy retries when doorbell is unsupported and preserves minute alarm fallback", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(ORDER_ONE, orderHtml("501234"));
    await harness.serve(ORDER_TWO, orderHtml("501235"));
    mock.doorbell.setRejectStatus(400);

    const options = await connect(harness);
    await options.close();

    // Stops after 3 initial attempts without ever opening (0s, 1s, 2s).
    await expect
      .poll(() => mock.doorbell.attempts.length, { timeout: 10_000 })
      .toBe(3);
    expect(mock.doorbell.connections).toHaveLength(0);
    expect(mock.doorbell.attempts.every((a) => !a.accepted)).toBe(true);

    // Stays quiet past the next backoff window.
    await quiet(4_500);
    expect(mock.doorbell.attempts).toHaveLength(3);

    // Preserved minute alarm still picks up commands without retrying doorbell.
    await waitForIdleRunner(harness);
    queueReadCommand(mock, ORDER_ONE);
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => mock.results.length).toBe(1);
    expect(mock.results[0]?.outcome).toBe("completed");
    expect(mock.doorbell.attempts).toHaveLength(3);

    // Config refresh re-probes once and picks up live rings once supported.
    mock.doorbell.setRejectStatus(null);
    const pollsBeforeConfigAlarm = mock.callsTo("commands/next").length;
    await fireAlarm(harness, "cubby-config");
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
    await expect
      .poll(() => mock.callsTo("commands/next").length)
      .toBeGreaterThan(pollsBeforeConfigAlarm);
    await waitForIdleRunner(harness);
    await disableTasksAlarm(harness);
    queueReadCommand(mock, ORDER_TWO);
    expect(mock.doorbell.ring()).toBe(1);
    await expect.poll(() => mock.results.length).toBe(2);
    expect(mock.results[1]?.outcome).toBe("completed");
  } finally {
    await harness.cleanup();
  }
});
