import { expect, test } from "@playwright/test";

import {
  lastCommandPollKey,
  shouldPollCommandsOnTasksAlarm,
} from "../src/background-tasks.ts";
import {
  connect,
  fireAlarm,
  launch,
  openSettings,
  quiet,
  type Harness,
} from "./harness.ts";
import type { MockCubby } from "./mock-cubby.ts";

const FALLBACK_POLL_MS = 15 * 60_000;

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

async function drainInitialPollAndDisableAlarm(harness: Harness) {
  await expect
    .poll(() => harness.mock.callsTo("commands/next").length)
    .toBeGreaterThanOrEqual(1);
  await waitForIdleRunner(harness);
  await disableTasksAlarm(harness);
}

async function installDoorbellHooks(harness: Harness) {
  type WorkerHooks = typeof globalThis & {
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
    expect(ringPolls[0]?.body).toEqual({
      skipImages: true,
      researchHandoff: true,
      productResearch: true,
    });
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
    await drainInitialPollAndDisableAlarm(harness);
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
    for (const poll of polls)
      expect(poll.body).toEqual({
        skipImages: true,
        productResearch: true,
        researchHandoff: true,
      });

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
    await drainInitialPollAndDisableAlarm(harness);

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
    await drainInitialPollAndDisableAlarm(harness);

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

test("shouldPollCommandsOnTasksAlarm gates idle polls on doorbell health and 15-minute fallback", () => {
  const now = 1_700_000_000_000;
  // Healthy doorbell skips idle polls within the 15-minute fallback window.
  expect(
    shouldPollCommandsOnTasksAlarm({
      doorbellHealthy: true,
      lastCommandPollAt: now - 60_000,
      nowMs: now,
    }),
  ).toBe(false);
  expect(
    shouldPollCommandsOnTasksAlarm({
      doorbellHealthy: true,
      lastCommandPollAt: now - (FALLBACK_POLL_MS - 1),
      nowMs: now,
    }),
  ).toBe(false);
  // Healthy doorbell runs the full fallback poll once 15 minutes have elapsed or never polled.
  expect(
    shouldPollCommandsOnTasksAlarm({
      doorbellHealthy: true,
      lastCommandPollAt: now - FALLBACK_POLL_MS,
      nowMs: now,
    }),
  ).toBe(true);
  expect(
    shouldPollCommandsOnTasksAlarm({
      doorbellHealthy: true,
      lastCommandPollAt: null,
      nowMs: now,
    }),
  ).toBe(true);
  // Disconnected or unhealthy doorbell polls immediately on the 1-minute alarm.
  expect(
    shouldPollCommandsOnTasksAlarm({
      doorbellHealthy: false,
      lastCommandPollAt: now - 1_000,
      nowMs: now,
    }),
  ).toBe(true);
});

for (const state of [
  "idle",
  "busy",
  "carrier disabled",
  "quiet hours",
] as const) {
  test(`a healthy doorbell respects discovery cadence with ${state}`, async () => {
    const harness = await launch("consented");
    const { mock } = harness;
    try {
      mock.setConfig((config) => {
        const hour = new Date().getUTCHours();
        config.quietHours =
          state === "quiet hours"
            ? {
                timeZone: "UTC",
                startHour: (hour + 23) % 24,
                endHour: (hour + 2) % 24,
              }
            : { timeZone: "UTC", startHour: 0, endHour: 0 };
        config.trackingSites = [
          { origin: "https://carrier.example", label: "Example Carrier" },
        ];
      });
      const options = await connect(harness);
      await expect.poll(() => mock.doorbell.connections.length).toBe(1);
      if (state !== "quiet hours") {
        await expect
          .poll(() => mock.callsTo("commands/next").length)
          .toBeGreaterThan(0);
      }
      await waitForIdleRunner(harness);
      await disableTasksAlarm(harness);
      await options.close();

      const pollKey = lastCommandPollKey(mock.config.grant.id);
      const trackingKey = `lastTracking:${mock.config.grant.id}`;
      const seeded = Date.now() - FALLBACK_POLL_MS - 1000;
      await harness.worker.evaluate(
        async ({ pollKey, trackingKey, seeded, enabled }) => {
          await chrome.storage.local.set({
            [pollKey]: seeded,
            [trackingKey]: seeded,
            "trackingChoice:https://carrier.example": enabled ? "on" : "off",
          });
        },
        { pollKey, trackingKey, seeded, enabled: state !== "carrier disabled" },
      );

      if (state === "quiet hours") {
        const polls = mock.callsTo("commands/next").length;
        await fireAlarm(harness, "cubby-tasks");
        await quiet(500);
        expect(mock.callsTo("commands/next").length).toBe(polls);
        return;
      }

      const evidencePolls: unknown[] = [];
      mock.setEvidence((request) => {
        evidencePolls.push(request);
        return {
          action: "claim",
          version: 1,
          claim: null,
          ...(state === "busy" && { busy: true as const }),
        };
      });
      await fireAlarm(harness, "cubby-tasks");
      await expect.poll(() => evidencePolls.length).toBe(1);
      await waitForIdleRunner(harness);
      expect(evidencePolls[0]).toMatchObject({
        action: "claim",
        ...(state === "carrier disabled"
          ? {}
          : { trackingOrigins: ["https://carrier.example"] }),
      });
      expect(evidencePolls[0]).not.toHaveProperty("pendingOnly");
      expect(
        Boolean(
          (evidencePolls[0] as { trackingOrigins?: string[] }).trackingOrigins,
        ),
      ).toBe(state === "idle" || state === "busy");
      const lastTracking = await harness.worker.evaluate(
        async (key) => (await chrome.storage.local.get(key))[key],
        trackingKey,
      );
      expect(lastTracking === seeded).toBe(state !== "idle");
      const polls = mock.callsTo("commands/next").length;
      await fireAlarm(harness, "cubby-tasks");
      await quiet(500);
      expect(mock.callsTo("commands/next").length).toBe(polls);
    } finally {
      await harness.cleanup();
    }
  });
}

test("a config response after the deadline still leaves discovery due", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      config.trackingSites = [
        { origin: "https://carrier.example", label: "Example Carrier" },
      ];
    });
    const options = await connect(harness);
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
    await expect
      .poll(() => mock.callsTo("commands/next").length)
      .toBeGreaterThan(0);
    await waitForIdleRunner(harness);
    await disableTasksAlarm(harness);
    await options.close();

    const grantId = mock.config.grant.id;
    const pollKey = lastCommandPollKey(grantId);
    const deadline = Date.now() + 8_000;
    await harness.worker.evaluate(
      async ({ grantId, pollKey, trackingAt }) => {
        await chrome.storage.local.set({
          [pollKey]: trackingAt,
          [`lastTracking:${grantId}`]: trackingAt,
          "trackingChoice:https://carrier.example": "on",
        });
      },
      { grantId, pollKey, trackingAt: deadline - FALLBACK_POLL_MS },
    );

    const evidencePolls: unknown[] = [];
    mock.setEvidence(async (request) => {
      evidencePolls.push(request);
      if (evidencePolls.length === 1)
        await harness.worker.evaluate((afterDeadline) => {
          Date.now = () => afterDeadline;
        }, deadline + 1000);
      return { action: "claim", version: 1, claim: null };
    });
    await fireAlarm(harness, "cubby-config");
    await expect.poll(() => evidencePolls.length).toBe(1);
    await waitForIdleRunner(harness);
    expect(evidencePolls[0]).toMatchObject({ pendingOnly: true });

    const earlyPoll = await harness.worker.evaluate(
      async (key) => (await chrome.storage.local.get(key))[key],
      pollKey,
    );
    expect(earlyPoll).toBe(deadline - FALLBACK_POLL_MS);

    // Chrome schedules alarms against the real clock even while the worker's
    // discovery logic sees the simulated time.
    await harness.worker.evaluate(() =>
      chrome.alarms.create("cubby-tasks", { when: new Date().getTime() + 50 }),
    );
    await expect.poll(() => evidencePolls.length, { timeout: 2500 }).toBe(2);
    await waitForIdleRunner(harness);
    expect(evidencePolls[1]).not.toHaveProperty("pendingOnly");
    const lastPoll = await harness.worker.evaluate(
      async (key) => (await chrome.storage.local.get(key))[key],
      pollKey,
    );
    expect(lastPoll).toBeGreaterThanOrEqual(deadline);
  } finally {
    await harness.cleanup();
  }
});

test("skips idle cubby-tasks commands/next while doorbell is healthy, polls immediately when disconnected, and runs 15-minute fallback", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      config.trackingSites = [
        { origin: "https://carrier.example", label: "Example Carrier" },
      ];
    });
    let evidenceClaims = 0;
    mock.setEvidence(() => {
      evidenceClaims += 1;
      return { action: "claim", version: 1, claim: null };
    });
    await harness.serve(ORDER_ONE, orderHtml("501234"));
    await harness.serve(ORDER_TWO, orderHtml("501235"));

    const options = await connect(harness);
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
    await expect
      .poll(() => mock.callsTo("commands/next").length)
      .toBeGreaterThanOrEqual(1);
    await waitForIdleRunner(harness);
    await options.close();

    // The 1-minute cubby-tasks alarm stays registered.
    const tasksAlarm = await harness.worker.evaluate(() =>
      chrome.alarms.get("cubby-tasks"),
    );
    expect(tasksAlarm).toMatchObject({
      name: "cubby-tasks",
      periodInMinutes: 1,
    });

    // 1. Healthy doorbell + recent full poll: cubby-tasks skips idle commands/next.
    const pollsWhileHealthy = mock.callsTo("commands/next").length;
    await fireAlarm(harness, "cubby-tasks");
    await quiet(700);
    expect(mock.callsTo("commands/next").length).toBe(pollsWhileHealthy);

    // 2. Healthy doorbell + 15 minutes elapsed: cubby-tasks runs the full fallback poll
    //    (including evidence discovery) and then skips the next idle tick again.
    const pollKey = lastCommandPollKey(mock.config.grant.id);
    await harness.worker.evaluate(
      async ({ key, staleAt }) => {
        await chrome.storage.local.set({
          [key]: staleAt,
          "trackingChoice:https://carrier.example": "on",
        });
      },
      { key: pollKey, staleAt: Date.now() - FALLBACK_POLL_MS - 1_000 },
    );
    queueReadCommand(mock, ORDER_ONE);
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => mock.results.length).toBe(1);
    expect(mock.results[0]?.outcome).toBe("completed");
    await waitForIdleRunner(harness);

    // The command response did not give discovery a turn. The next alarm must
    // still attempt it without resetting either clock.
    const evidenceBeforeFallback = evidenceClaims;
    await expect
      .poll(
        async () => {
          // Pi's continuation can hold the runner when a tasks alarm fires.
          if (evidenceClaims === evidenceBeforeFallback)
            await fireAlarm(harness, "cubby-tasks");
          return evidenceClaims;
        },
        { intervals: [250, 500, 1000] },
      )
      .toBeGreaterThan(evidenceBeforeFallback);
    await waitForIdleRunner(harness);

    // Immediately after the fallback poll refreshed lastCommandPoll, idle tick skips again.
    // The page read above still has Capture ask for commands alone every 2.5 s, so
    // count full polls.
    const fullPolls = evidenceClaims;
    await fireAlarm(harness, "cubby-tasks");
    await quiet(700);
    expect(evidenceClaims).toBe(fullPolls);

    // 3. Disconnected doorbell: cubby-tasks polls commands/next immediately without waiting 15m,
    // sending a normal evidence-carrying poll (unlike the 2.5s continuation poll).
    mock.doorbell.setRejectStatus(400);
    mock.doorbell.connections[0]!.destroy();
    await expect.poll(() => mock.doorbell.connections.length).toBe(0);
    // Observe the alarm independently of the read. A commands-only continuation
    // can consume the read while the alarm is still waiting for the runner.
    await waitForIdleRunner(harness);
    const pollsBeforeDisconnect = mock.callsTo("commands/next").length;
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() =>
        mock
          .callsTo("commands/next")
          .slice(pollsBeforeDisconnect)
          .some((call) => "evidence" in ((call.body as object) ?? {})),
      )
      .toBe(true);
    await waitForIdleRunner(harness);
    queueReadCommand(mock, ORDER_TWO);
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => mock.results.length).toBe(2);
    expect(mock.results[1]?.outcome).toBe("completed");
  } finally {
    await harness.cleanup();
  }
});

test("a pending-only drain with carriers disabled leaves discovery due", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    const carrier = "https://carrier.example";
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      config.trackingSites = [{ origin: carrier, label: "Example Carrier" }];
    });
    await harness.serve(ORDER_ONE, orderHtml("501234"));
    await harness.context.route(ORDER_ONE, (route) => {
      // The first claim advertised more work, but that work is gone by the drain.
      mock.commands.length = 0;
      return route.fallback();
    });
    const options = await connect(harness);
    await expect.poll(() => mock.doorbell.connections.length).toBe(1);
    await expect
      .poll(() => mock.callsTo("commands/next").length)
      .toBeGreaterThan(0);
    await waitForIdleRunner(harness);
    await disableTasksAlarm(harness);
    await options.close();

    const grantId = mock.config.grant.id;
    const pollKey = lastCommandPollKey(grantId);
    const trackingKey = `lastTracking:${grantId}`;
    const choiceKey = `trackingChoice:${carrier}`;
    const seeded = Date.now() - FALLBACK_POLL_MS - 1000;
    await harness.worker.evaluate(
      ({ pollKey, trackingKey, choiceKey, seeded }) =>
        chrome.storage.local.set({
          [pollKey]: seeded,
          [trackingKey]: seeded,
          [choiceKey]: "off",
        }),
      { pollKey, trackingKey, choiceKey, seeded },
    );

    const evidencePolls: unknown[] = [];
    mock.setEvidence((request) => {
      evidencePolls.push(request);
      return { action: "claim", version: 1, claim: null };
    });
    queueReadCommand(mock, ORDER_ONE);
    queueReadCommand(mock, ORDER_TWO);
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => mock.results.length).toBe(1);
    expect(mock.results[0]?.outcome).toBe("completed");
    await expect
      .poll(() => evidencePolls[0])
      .toMatchObject({ pendingOnly: true });
    await waitForIdleRunner(harness);
    expect(
      await harness.worker.evaluate(
        async (key) => (await chrome.storage.local.get(key))[key],
        pollKey,
      ),
    ).toBe(seeded);

    await harness.worker.evaluate(
      (key) => chrome.storage.local.set({ [key]: "on" }),
      choiceKey,
    );
    await expect
      .poll(
        async () => {
          if (evidencePolls.length === 1)
            await fireAlarm(harness, "cubby-tasks");
          return evidencePolls[1];
        },
        { intervals: [250, 500, 1000] },
      )
      .toMatchObject({ trackingOrigins: [carrier] });
    expect(evidencePolls[1]).not.toHaveProperty("pendingOnly");
  } finally {
    await harness.cleanup();
  }
});
