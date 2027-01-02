import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createTestSqlStorage } from "~/server/machinery/cron-gate/cron-gate.fixtures";
import { CronGateDurableObjectImpl } from "~/server/machinery/cron-gate/durable-object-impl";
import type {
  DirectPageClaim,
  DirectPageResult,
} from "~/server/workflows/background-tasks/direct-page";

import { FORWARD_ID_HEADER } from "./placed";
import { handleQueueInvocation } from "./queue";

const { discoverPurchases } = vi.hoisted(() => ({
  discoverPurchases:
    vi.fn<
      (
        db: unknown,
        cursor: unknown,
        claim: DirectPageClaim,
      ) => Promise<DirectPageResult>
    >(),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- a walk's first admissions need a database.
vi.mock("~/domains/fx/server/repo/fx-snap", () => ({
  snapUnsettledForeignPurchasesFxPage: vi.fn(async () => ({
    changed: 0,
    next: null,
  })),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- a walk's first admissions need a database.
vi.mock(
  "~/domains/purchase-import/server/service/gmail/retained-classification-admission",
  () => ({ admitRetainedMailClassification: vi.fn(async () => {}) }),
);
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- a walk's first admissions need a database.
vi.mock(
  "~/domains/retailer-capture/server/operations/admit-purchase-gap",
  () => ({ admitReceipts: vi.fn(async () => {}) }),
);
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- a walk's first admissions need a database.
vi.mock("~/server/generic/push/repo/admission", () => ({
  admitDailyQuestions: vi.fn(async () => false),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- these tests watch which messages reach a page, not the page.
vi.mock("~/server/workflows/catch-up", () => ({ discoverPurchases }));

const POOL = "purchase_discovery";
const DAY = new Date("2026-06-16T05:59:00Z"); // 22:59 in Los Angeles
const NIGHT = new Date("2026-06-16T06:00:30Z"); // 23:00:30

const message = (id: string, cursor?: unknown, manual = false) => ({
  id,
  attempts: 1,
  body: {
    version: 4,
    kind: "scheduled_job",
    jobKey: "purchase-discovery",
    ...(cursor === undefined ? {} : { cursor }),
    ...(manual ? { manual } : {}),
  },
  ack: vi.fn(),
  retry: vi.fn(),
});

let gate: CronGateDurableObjectImpl;
let sent: { body: unknown; delaySeconds?: number }[];

const deliver = (
  messages: ReturnType<typeof message>[],
  overrides: Partial<Env> = {},
) =>
  handleQueueInvocation(
    { queue: "cubby-background", messages },
    fromPartial<Env>({
      CF_VERSION_METADATA: { id: "synthetic" },
      HYPERDRIVE_BACKGROUND: { connectionString: "postgres://synthetic" },
      CRON_GATE: {
        idFromName: () => fromPartial({}),
        get: () => gate,
      },
      BACKGROUND_QUEUE: {
        sendBatch: async (batch: Iterable<(typeof sent)[number]>) => {
          sent.push(...batch);
        },
      },
      ...overrides,
    }),
    { waitUntil: () => {} },
  );

/** Own the chain for a step another delivery is running. */
const own = (from: string, token: string, leaseMs = 60_000) =>
  gate.claimSweep(POOL, { ask: "sweep", from, token, leaseMs });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: DAY });
  gate = new CronGateDurableObjectImpl(createTestSqlStorage());
  sent = [];
  discoverPurchases.mockReset();
  discoverPurchases.mockResolvedValue({ cursor: null, done: true });
});
afterEach(() => {
  vi.useRealTimers();
});

it("retries a twin when its original's lease ends, and still settles its sibling", async () => {
  expect(await own("twin", "original", 45_000)).toMatchObject({
    status: "owned",
  });
  const twin = message("twin", { wake: "sweep" });
  const sibling = message("sibling", { chain: "spent" });
  await deliver([twin, sibling]);
  expect(twin.ack).not.toHaveBeenCalled();
  expect(twin.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 45 });
  expect(sibling.ack).toHaveBeenCalledOnce();
  expect(sibling.retry).not.toHaveBeenCalled();
  expect(discoverPurchases).not.toHaveBeenCalled();

  // The original ends its walk, so the twin has nothing left to ask for.
  await gate.settleSweep(POOL, "original", { done: true, leaseMs: 60_000 });
  vi.setSystemTime(DAY.getTime() + 45_000);
  const again = message("twin", { wake: "sweep" });
  await deliver([again]);
  expect(again.ack).toHaveBeenCalledOnce();
  expect(discoverPurchases).not.toHaveBeenCalled();
});

it("returns a twin's retry delay through the placed fetch handler without recursing", async () => {
  await own("twin", "original", 45_000);
  const twin = message("twin", { wake: "sweep" });
  const { runPlacedQueue } = await import("./queue");
  const fetchSpy = vi.fn(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      const { queue, messages } = JSON.parse(String(init?.body));
      return runPlacedQueue(
        queue,
        messages,
        fromPartial<Env>({
          CF_VERSION_METADATA: { id: "synthetic" },
          BETTER_AUTH_SECRET: "synthetic-secret",
          HYPERDRIVE_BACKGROUND: { connectionString: "postgres://synthetic" },
          CRON_GATE: { idFromName: () => fromPartial({}), get: () => gate },
          BACKGROUND_WORKER: fromPartial({ fetch: fetchSpy }),
        }),
        new Headers(init?.headers).get(FORWARD_ID_HEADER) ?? undefined,
      );
    },
  );
  await deliver([twin], {
    BETTER_AUTH_SECRET: "synthetic-secret",
    BACKGROUND_WORKER: fromPartial({ fetch: fetchSpy }),
  });
  expect(fetchSpy).toHaveBeenCalledOnce();
  expect(twin.ack).not.toHaveBeenCalled();
  expect(twin.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 45 });
});

it("runs an older Worker's bare wake beside a start in the same batch", async () => {
  await own("running", "original");
  const bare = message("bare");
  await deliver([message("start", { wake: "sweep" }), bare]);
  expect(bare.ack).toHaveBeenCalledOnce();
  // The running walk may be past what the bare wake is about.
  expect(
    await gate.settleSweep(POOL, "original", { done: true, leaseMs: 60_000 }),
  ).toMatchObject({ more: true });
});

it.each([
  ["mail wake", { wake: "mail" }],
  ["start", { wake: "sweep" }],
  ["older Worker's bare wake", undefined],
])(
  "runs a new %s that shares a batch with a replay of a finished one",
  async (_, cursor) => {
    await deliver([message("finished", cursor)]);
    expect(discoverPurchases).toHaveBeenCalledOnce();
    const replay = message("finished", cursor);
    const fresh = message("fresh", cursor);
    await deliver([replay, fresh]);
    expect(replay.ack).toHaveBeenCalledOnce();
    expect(fresh.ack).toHaveBeenCalledOnce();
    // Only the new message has work to ask for.
    expect(discoverPurchases).toHaveBeenCalledTimes(2);
  },
);

it("holds a routine step back overnight without a page of work", async () => {
  await own("start", "handed-off", 300_000);
  vi.setSystemTime(NIGHT);
  const step = message("step", { phase: "shipments", chain: "handed-off" });
  const wake = message("wake", { wake: "mail" });
  await deliver([step, wake]);
  expect(step.ack).toHaveBeenCalledOnce();
  expect(wake.ack).toHaveBeenCalledOnce();
  expect(discoverPurchases).not.toHaveBeenCalled();
  expect(sent).toEqual([]);
  // What it owed is left for the next request, not for its lease to end.
  expect((await gate.status()).activeSlots[POOL]).toBeUndefined();
  const member = message("member", undefined, true);
  await deliver([member]);
  expect(member.ack).toHaveBeenCalledOnce();
  expect(discoverPurchases).toHaveBeenCalledOnce();
});

it("runs a routine step overnight once a member joins its walk", async () => {
  await own("start", "handed-off", 300_000);
  await deliver([message("member", undefined, true)]);
  vi.setSystemTime(NIGHT);
  const step = message("step", { phase: "shipments", chain: "handed-off" });
  await deliver([step]);
  expect(step.ack).toHaveBeenCalledOnce();
  expect(discoverPurchases).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    { phase: "shipments" },
    expect.anything(),
  );
});

it("asks again later overnight when a member waits on a step that still runs", async () => {
  vi.setSystemTime(NIGHT);
  await own("start", "handed-off");
  await gate.claimSweep(POOL, {
    ask: "continue",
    from: "handed-off",
    token: "running",
    leaseMs: 30_000,
  });
  const twin = message("step", { phase: "shipments", chain: "handed-off" });
  await deliver([twin]);
  expect(twin.ack).not.toHaveBeenCalled();
  expect(twin.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 30 });
});

it("retries through the queue when the pause RPC fails but a routine claim succeeds", async () => {
  await own("start", "handed-off", 300_000);
  vi.setSystemTime(NIGHT);
  vi.spyOn(gate, "pauseSweep").mockRejectedValue(
    new Error("Synthetic pause failure"),
  );
  const step = message("step", { phase: "shipments", chain: "handed-off" });
  const sibling = message("member", undefined, true);
  await deliver([step, sibling]);

  expect(step.retry).toHaveBeenCalledOnce();
  expect(step.ack).not.toHaveBeenCalled();
  expect(sibling.ack).toHaveBeenCalledOnce();
  expect(discoverPurchases).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({
      phase: "pending_emails",
      scheduledMorning: false,
    }),
    expect.anything(),
  );
});

it.each([false, true])(
  "checks quiet hours again after a daytime preflight (joined member: %s)",
  async (member) => {
    vi.setSystemTime(NIGHT.getTime() - 31_000); // One second before quiet hours.
    await own("start", "handed-off", 300_000);
    const claim = gate.claimSweep.bind(gate);
    vi.spyOn(gate, "claimSweep").mockImplementationOnce(async (...args) => {
      const owned = await claim(...args);
      vi.setSystemTime(NIGHT);
      if (member)
        await claim(POOL, {
          ask: "sweep",
          from: "late-member",
          token: "late-member-token",
          leaseMs: 60_000,
          manual: true,
        });
      return owned;
    });
    const step = message("step", { phase: "shipments", chain: "handed-off" });
    await deliver([step]);
    expect(step.ack).toHaveBeenCalledTimes(member ? 1 : 0);
    expect(step.retry.mock.calls).toEqual(
      member ? [] : [[{ delaySeconds: 28_770 }]],
    );
    expect(discoverPurchases.mock.calls.map(([, cursor]) => cursor)).toEqual(
      member ? [{ phase: "shipments" }] : [],
    );
    expect((await gate.status()).activeSlots[POOL]).toBeUndefined();
  },
);

it("runs an overnight member request immediately after four failed deliveries", async () => {
  const start = DAY.getTime() - 5 * 60_000;
  vi.setSystemTime(start);
  discoverPurchases.mockRejectedValue(new Error("Synthetic page failure"));
  for (let attempt = 1; attempt <= 4; attempt++) {
    const failed = {
      ...message("failed", { wake: "sweep" }),
      attempts: attempt,
    };
    await deliver([failed]);
    expect(failed.retry).toHaveBeenCalledOnce();
    vi.setSystemTime(start + attempt * 60_000);
  }
  vi.setSystemTime(NIGHT);
  discoverPurchases.mockClear();
  discoverPurchases.mockResolvedValue({ cursor: null, done: true });
  const member = message("member", undefined, true);
  await deliver([member]);
  expect(member.ack).toHaveBeenCalledOnce();
  expect(discoverPurchases).toHaveBeenCalledOnce();
  // A late retry of the abandoned step has no position left to resume.
  vi.setSystemTime(new Date("2026-06-16T14:00:30Z"));
  const replay = message("failed", { wake: "sweep" });
  await deliver([replay]);
  expect(replay.ack).toHaveBeenCalledOnce();
  expect(discoverPurchases).toHaveBeenCalledOnce();
});
