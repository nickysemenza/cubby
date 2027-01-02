import { fromPartial } from "@total-typescript/shoehorn";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { quietHoursEnd } from "~/lib/household-date";
import { beginDatabaseQuery } from "~/server/db/db-observability";
import { createTestSqlStorage } from "~/server/machinery/cron-gate/cron-gate.fixtures";
import { CronGateDurableObjectImpl } from "~/server/machinery/cron-gate/durable-object-impl";
import type { CronGateRpc } from "~/server/machinery/cron-gate/rpc";
import type { AnalyticsEngineWriter } from "~/server/observability/analytics-engine";
import {
  DISCOVERY_REPAIR_DELAY_SECONDS,
  type BackgroundJobMessage,
} from "~/server/worker/background-jobs";
import { handleQueueInvocation } from "~/server/worker/queue";
import type {
  DirectPageClaim,
  DirectPageResult,
} from "~/server/workflows/background-tasks/direct-page";

const {
  admitStart,
  admitRetained,
  admitReceipts,
  admitDaily,
  discoverPurchases,
  runTargetedRepair,
} = vi.hoisted(() => ({
  admitStart: vi.fn(
    async (
      _db: unknown,
      _after: string | null,
    ): Promise<{ changed: number; next: string | null }> => ({
      changed: 0,
      next: null,
    }),
  ),
  admitRetained: vi.fn(async () => {}),
  admitReceipts: vi.fn(async () => {}),
  admitDaily: vi.fn(async () => false),
  discoverPurchases:
    vi.fn<
      (
        db: unknown,
        cursor: unknown,
        claim: DirectPageClaim,
      ) => Promise<DirectPageResult>
    >(),
  runTargetedRepair: vi.fn(async () => ({
    ran: true,
    fallbackToFull: false,
    more: false,
    phases: {
      unsettledEmailsChecked: 0,
      fxSnapped: 0,
      shipmentsLinked: 0,
      shopOrdersLinked: 0,
      shipmentEmailsReconciled: 0,
      financeMerged: 0,
      financeBooked: 0,
      financeQuestionsOpened: 0,
      duplicatesChanged: 0,
    },
  })),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the ownership tests time a walk's first admissions without a database.
vi.mock("~/domains/fx/server/repo/fx-snap", () => ({
  snapUnsettledForeignPurchasesFxPage: admitStart,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- a walk's first admissions need a database.
vi.mock(
  "~/domains/purchase-import/server/service/gmail/retained-classification-admission",
  () => ({ admitRetainedMailClassification: admitRetained }),
);
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- a walk's first admissions need a database.
vi.mock(
  "~/domains/retailer-capture/server/operations/admit-purchase-gap",
  () => ({ admitReceipts }),
);
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- a walk's first admissions need a database.
vi.mock("~/server/generic/push/repo/admission", () => ({
  admitDailyQuestions: admitDaily,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- scripted pages count duplicate and overlapping work.
vi.mock("~/server/workflows/catch-up", () => ({ discoverPurchases }));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- isolates targeted-wake gate behavior without Postgres.
vi.mock("~/server/workflows/targeted-repair", () => ({ runTargetedRepair }));

const POOL = "purchase_discovery";
const PAGES = 12;
const PAGE_MS = 5_000;
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const request = (
  cursor?: Extract<BackgroundJobMessage, { kind: "scheduled_job" }>["cursor"],
  manual = false,
): BackgroundJobMessage => ({
  version: 4,
  kind: "scheduled_job",
  jobKey: "purchase-discovery",
  ...(cursor === undefined ? {} : { cursor }),
  ...(manual ? { manual } : {}),
});
const MAIL = () => request({ wake: "mail" });
const targetedAt = (at: number) => request({ wake: "targeted", at });
const repairAt = (at: number) => request({ wake: "repair", at });
/** The daily start this Worker's cron sends. An older one sent `request()`. */
const START = () => request({ wake: "sweep" });

type Delivery = {
  id: string;
  body: BackgroundJobMessage;
  attempt: number;
  dead: boolean;
  gateDown: boolean;
};

/**
 * The real queue handler, dispatcher and gate SQL over a simulated queue:
 * at-least-once delivery and four attempts.
 */
function simulate(
  options: {
    firstPageMs?: number;
    pages?: number;
    telemetry?: AnalyticsEngineWriter;
  } = {},
) {
  const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
  const walks: number[][] = [];
  const mailPasses: number[] = [];
  const mailServedInWalk: number[] = [];
  const deadLettered: BackgroundJobMessage[] = [];
  const deliveries: Delivery[] = [];
  const stats = { active: 0, peak: 0 };
  const pageCount = options.pages ?? PAGES;
  let sent = 0;
  let sendFailures = 0;
  let firstPageMs = options.firstPageMs ?? PAGE_MS;
  /** Runs as a page begins, while its delivery is `deliveries.at(-1)`. */
  let onPage: (page: number, delivery: Delivery) => void = () => {};
  let current: Delivery;

  const work = async (ms: number) => {
    stats.active += 1;
    stats.peak = Math.max(stats.peak, stats.active);
    await sleep(ms);
    stats.active -= 1;
  };

  admitStart.mockImplementation(async () => {
    walks.push([]);
    const ms = firstPageMs;
    firstPageMs = PAGE_MS;
    await work(ms);
    return { changed: 0, next: null };
  });
  discoverPurchases.mockImplementation(async (_db, raw, claim) => {
    const cursor = (raw ?? {}) as {
      after?: number;
      mailOnly?: boolean;
      mailWanted?: boolean;
    };
    await claim.renew();
    if (cursor.mailOnly) {
      mailPasses.push(Date.now());
      await work(500);
      return { cursor: null, done: true };
    }
    if (cursor.mailWanted) mailServedInWalk.push(Date.now());
    const page = cursor.after ?? 0;
    if (!walks.length) walks.push([]);
    walks.at(-1)!.push(page);
    onPage(page, current);
    await work(PAGE_MS);
    await claim.renew();
    return page + 1 >= pageCount
      ? { cursor: null, done: true }
      : { cursor: { phase: "shipments", after: page + 1 }, done: false };
  });

  const deliver = async (delivery: Delivery): Promise<void> => {
    current = delivery;
    deliveries.push(delivery);
    const never = new Promise<never>(() => {});
    // A killed isolate's calls reach nothing and never return.
    const reach = async <T>(call: () => Promise<T>): Promise<T> => {
      await sleep(5);
      if (delivery.dead) return never;
      if (delivery.gateDown) throw new Error("Synthetic gate outage");
      const answer = await call();
      await sleep(5);
      return answer;
    };
    const stub: Partial<CronGateRpc> = {
      claimSweep: (...args) => reach(() => gate.claimSweep(...args)),
      renewSweep: (...args) => reach(() => gate.renewSweep(...args)),
      settleSweep: (...args) => reach(() => gate.settleSweep(...args)),
      pauseSweep: (...args) => reach(() => gate.pauseSweep(...args)),
      recordJobOutcome: async () => {},
    };
    const env = fromPartial<Env>({
      CF_VERSION_METADATA: { id: "synthetic" },
      TELEMETRY: options.telemetry,
      HYPERDRIVE_BACKGROUND: { connectionString: "postgres://synthetic" },
      CRON_GATE: {
        idFromName: () => fromPartial({}),
        get: () => fromPartial(stub),
      },
      BACKGROUND_QUEUE: {
        sendBatch: async (
          batch: Iterable<{
            body: BackgroundJobMessage;
            delaySeconds?: number;
          }>,
        ) => {
          if (delivery.dead) return never;
          if (sendFailures > 0) {
            sendFailures -= 1;
            throw new Error("Synthetic queue outage");
          }
          for (const { body, delaySeconds } of batch) send(body, delaySeconds);
        },
      },
    });
    const retry = vi.fn();
    const ack = vi.fn();
    await handleQueueInvocation(
      {
        queue: "cubby-background",
        messages: [
          {
            id: delivery.id,
            attempts: delivery.attempt,
            body: delivery.body,
            ack,
            retry,
          },
        ],
      },
      env,
      { waitUntil: () => {} },
    );
    expect(ack.mock.calls.length + retry.mock.calls.length).toBe(1);
    if (retry.mock.calls.length)
      redeliver(delivery, retry.mock.calls[0]![0].delaySeconds);
  };
  const redeliver = (delivery: Delivery, seconds: number) => {
    if (delivery.attempt >= 4) {
      deadLettered.push(delivery.body);
      return;
    }
    setTimeout(
      () =>
        void deliver({
          ...delivery,
          attempt: delivery.attempt + 1,
          dead: false,
          gateDown: false,
        }),
      seconds * 1000,
    );
  };
  const send = (body: BackgroundJobMessage, delaySeconds = 0) => {
    sent += 1;
    const id = `synthetic-message-${sent}`;
    setTimeout(
      () =>
        void deliver({ id, body, attempt: 1, dead: false, gateDown: false }),
      delaySeconds * 1000 + 50,
    );
  };

  return {
    gate,
    walks,
    mailPasses,
    mailServedInWalk,
    deadLettered,
    deliveries,
    stats,
    send,
    redeliver,
    at: (seconds: number, run: () => void) => {
      setTimeout(run, seconds * 1000);
    },
    onPage: (hook: typeof onPage) => {
      onPage = hook;
    },
    failSends: (count: number) => {
      sendFailures = count;
    },
    minutes: (count: number) => vi.advanceTimersByTimeAsync(count * 60_000),
    idle: async () =>
      expect((await gate.status()).activeSlots[POOL]).toBeUndefined(),
  };
}

const EVERY_PAGE = Array.from({ length: PAGES }, (_, page) => page);

// The handler's lazy imports must settle before the clock is simulated.
beforeAll(async () => {
  await Promise.all([
    import("~/server/lib/effect-runtime"),
    import("~/server/db"),
    import("~/server/db/freshness/client"),
    import("./dispatch-v4"),
  ]);
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(Symbol.for("cubby.test.admission-clock-offset"), 0);
  vi.setSystemTime(new Date("2026-06-15T20:00:00Z")); // 13:00 in Los Angeles
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("purchase discovery ownership", () => {
  it("carries the stable FX position over a failed continuation send", async () => {
    const sim = simulate({ pages: 1 });
    const firstPage = "00000000-0000-4000-8000-000000000001";
    const positions: Array<string | null> = [];
    admitStart.mockImplementation(async (_db, after) => {
      positions.push(after);
      if (after === null) {
        await sleep(11_000);
        return { changed: 0, next: firstPage };
      }
      return { changed: 0, next: null };
    });
    sim.failSends(1);
    sim.send(START());
    await sim.minutes(5);

    expect(positions).toEqual([null, null, firstPage]);
    expect(sim.walks).toEqual([[0]]);
    expect(sim.deadLettered).toEqual([]);
    await sim.idle();
  });

  it("attributes the initial admissions to distinct phases of the queue job", async () => {
    const writeDataPoint = vi.fn<AnalyticsEngineWriter["writeDataPoint"]>();
    const sim = simulate({ pages: 1, telemetry: { writeDataPoint } });
    const query = async () => beginDatabaseQuery(0, 0, "SELECT 'synthetic'")(1);
    admitStart.mockImplementationOnce(async () => {
      await query();
      return { changed: 2, next: null };
    });
    admitRetained.mockImplementationOnce(query);
    admitReceipts.mockImplementationOnce(query);
    admitDaily.mockImplementationOnce(async () => {
      await query();
      return false;
    });

    sim.send(START());
    await sim.minutes(1);

    const points = writeDataPoint.mock.calls.map(([point]) => point);
    expect(
      points
        .filter((point) => point?.indexes?.[0] === "db_phase")
        .map((point) => [
          point?.blobs?.[1],
          point?.doubles?.[1],
          point?.doubles?.[10],
        ]),
    ).toEqual([
      ["fx_snap", 1, 2],
      ["retained_classification", 1, 0],
      ["receipts", 1, 0],
      ["daily_questions", 1, 0],
    ]);
    expect(
      points.find((point) => point?.indexes?.[0] === "db_job")?.doubles?.[1],
    ).toBe(4);
    await sim.idle();
  });

  it("keeps one walk through a first page of 127s when mail arrives at 92s", async () => {
    const sim = simulate({ firstPageMs: 127_000, pages: 60 });
    sim.send(START());
    sim.at(92, () => sim.send(MAIL()));
    await sim.minutes(10);
    expect(sim.stats.peak).toBe(1);
    expect(sim.walks).toEqual([Array.from({ length: 60 }, (_, page) => page)]);
    // The next message takes the mail on, long before the walk ends.
    expect(sim.mailServedInWalk).toHaveLength(1);
    await sim.idle();
  });

  it("runs two starts that arrive together as one walk", async () => {
    const sim = simulate();
    sim.send(START());
    sim.send(START());
    await sim.minutes(10);
    expect(sim.stats.peak).toBe(1);
    expect(sim.walks).toEqual([EVERY_PAGE]);
  });

  it("drops messages replayed at once or after their step moved on", async () => {
    const sim = simulate();
    sim.send(START());
    // Replay each delivery at once and again after its step has moved on.
    sim.at(1, () => {
      const replay = () => {
        for (const delivery of sim.deliveries)
          if (delivery.attempt === 1) {
            sim.redeliver(delivery, 1);
            // Continuations replay past the end of the walk too.
            sim.redeliver(delivery, delivery.id.endsWith("-1") ? 15 : 45);
          }
      };
      replay();
      sim.at(20, replay);
      sim.at(40, replay);
    });
    await sim.minutes(15);
    expect(sim.stats.peak).toBe(1);
    expect(sim.walks).toEqual([EVERY_PAGE]);
    await sim.idle();
  });

  it.each([
    ["before its handoff", 0],
    ["after its handoff", 1],
  ])("recovers a delivery killed %s", async (_, handedOff) => {
    const sim = simulate();
    sim.send(START());
    let killed = false;
    sim.onPage((page, delivery) => {
      if (killed || page !== 4 + handedOff) return;
      killed = true;
      const target = handedOff ? sim.deliveries.at(-2)! : delivery;
      target.dead = true;
      sim.redeliver(target, 10);
    });
    await sim.minutes(20);
    expect(killed).toBe(true);
    const pages = sim.walks.flat();
    expect([...new Set(pages)].toSorted((a, b) => a - b)).toEqual(EVERY_PAGE);
    // Only the killed step repeats, and only when it never handed off.
    expect(pages.length - PAGES).toBeLessThanOrEqual(handedOff ? 0 : 2);
    expect(sim.deadLettered).toEqual([]);
    await sim.idle();
  });

  it("retries the same step when its continuation cannot be queued", async () => {
    const sim = simulate();
    sim.failSends(1);
    sim.send(START());
    // A wake during the wait must not start the walk over beside the retry.
    sim.at(30, () => sim.send(MAIL()));
    await sim.minutes(15);
    expect(sim.stats.peak).toBe(1);
    expect(new Set(sim.walks.flat())).toEqual(new Set(EVERY_PAGE));
    expect(sim.walks).toHaveLength(2);
    expect(sim.mailServedInWalk).toHaveLength(0);
    await sim.idle();
  });

  it("stops an owner the gate no longer knows, without a second handoff", async () => {
    const sim = simulate();
    sim.send(START());
    let cut = false;
    sim.onPage((page, delivery) => {
      if (cut || page !== 4) return;
      cut = true;
      // Paused past its lease: a redelivery owns the step when it wakes.
      void sim.gate
        .claimSweep(POOL, {
          ask: "continue",
          from:
            delivery.body.kind === "scheduled_job"
              ? String((delivery.body.cursor as { chain: string }).chain)
              : "",
          token: "synthetic-successor",
          leaseMs: 1,
          nowMs: Date.now() + 61_000,
        })
        .then((claimed) => expect(claimed.status).toBe("owned"));
    });
    await sim.minutes(3);
    expect(sim.walks.flat().filter((page) => page > 5)).toEqual([]);
    // The successor holds the chain; the old owner neither freed nor advanced it.
    expect(
      await sim.gate.renewSweep(POOL, "synthetic-successor", 1_000),
    ).toMatchObject({ held: true });
  });

  it("does no work without the gate, then resumes when it answers", async () => {
    const sim = simulate();
    sim.send(START());
    let failed = 0;
    sim.onPage((page, delivery) => {
      if (page === 2 && failed++ === 0) delivery.gateDown = true;
    });
    await sim.minutes(15);
    expect(sim.stats.peak).toBe(1);
    expect(new Set(sim.walks.flat())).toEqual(new Set(EVERY_PAGE));
    expect(sim.deadLettered).toEqual([]);
    await sim.idle();
  });

  it("leaves a cut-off walk to the morning and drops nothing it owed", async () => {
    vi.setSystemTime(new Date("2026-06-16T05:59:30Z")); // 22:59:30
    const sim = simulate();
    sim.send(START());
    sim.at(5, () => sim.send(repairAt(Date.now())));
    await sim.minutes(30);
    const evening = sim.walks.flat().length;
    expect(evening).toBeLessThan(PAGES);
    expect(sim.stats.active).toBe(0);
    vi.setSystemTime(new Date("2026-06-16T14:00:00Z")); // 07:00
    sim.send(START());
    await sim.minutes(10);
    expect(sim.walks).toHaveLength(2);
    expect(sim.walks[1]).toEqual(EVERY_PAGE);
    await sim.idle();
  });

  it("carries a member's request through quiet hours, even one made mid-walk", async () => {
    vi.setSystemTime(new Date("2026-06-16T05:59:20Z")); // 22:59:20
    const sim = simulate();
    sim.send(START());
    sim.at(8, () => sim.send(request(undefined, true)));
    await sim.minutes(10);
    expect(sim.walks).toEqual([EVERY_PAGE]);
  });

  it.each([
    ["mail", 1, 1],
    ["repair", 2, 0],
  ] as const)(
    "keeps a %s wake that lands during the final check",
    async (wake, walks, mailPasses) => {
      const sim = simulate();
      sim.send(START());
      sim.onPage((page) => {
        if (page === PAGES - 1 && sim.walks.length === 1)
          // The gate hears it while the last page is still looking.
          sim.at(4.9, () =>
            sim.send(wake === "mail" ? MAIL() : repairAt(Date.now())),
          );
      });
      await sim.minutes(10);
      expect(sim.stats.peak).toBe(1);
      expect(sim.walks).toHaveLength(walks);
      expect(sim.mailPasses).toHaveLength(mailPasses);
      await sim.idle();
    },
  );

  it.each([
    [10, 1],
    [90, 3],
  ])(
    "shares full walks across ten imports %ds apart",
    async (gapSeconds, walks) => {
      const sim = simulate();
      for (let index = 0; index < 10; index++)
        sim.at(index * gapSeconds, () => {
          sim.send(repairAt(Date.now()), DISCOVERY_REPAIR_DELAY_SECONDS);
          sim.send(MAIL());
        });
      await sim.minutes(60);
      expect(sim.stats.peak).toBe(1);
      expect(sim.walks).toEqual(
        Array.from({ length: walks }, () => EVERY_PAGE),
      );
      // Fresh mail never waits for the repair.
      expect(sim.mailPasses.length + sim.mailServedInWalk.length).toBe(10);
      await sim.idle();
    },
  );

  it("starts a waiting repair ahead of a fresh mail pass that has no slot", async () => {
    const sim = simulate();
    const walk = discoverPurchases.getMockImplementation()!;
    let waits = 0;
    discoverPurchases.mockImplementation(async (db, raw, claim) =>
      (raw as { mailOnly?: boolean } | null)?.mailOnly
        ? {
            cursor: { phase: "pending_emails", mailOnly: true, waits: ++waits },
            done: false,
            availableAt: new Date(Date.now() + 15_000),
          }
        : walk(db, raw, claim),
    );
    sim.send(MAIL());
    sim.at(5, () => sim.send(repairAt(Date.now())));
    await sim.minutes(10);
    expect(waits).toBe(1);
    expect(sim.walks).toEqual([EVERY_PAGE]);
  });

  it("wakes a walk whose message was lost, again after a second loss", async () => {
    const sim = simulate();
    sim.send(START());
    sim.onPage((page, delivery) => {
      // Killed on a chain whose message the queue never delivers again.
      if (page === 4) delivery.dead = true;
    });
    await sim.minutes(20);
    const lostAt = async (instant: string) => {
      const tick = await sim.gate.tick(Date.parse(instant));
      return tick.skipped === null && tick.lostDiscovery === true;
    };
    // Its daily start was claimed, so recovery now belongs to the chain.
    expect(await lostAt("2026-06-15T22:00:00Z")).toBe(true);
    sim.send(MAIL());
    await sim.minutes(20);
    // Lost again the same day, and left alone while its wait doubles.
    expect(await lostAt("2026-06-15T23:00:00Z")).toBe(true);
    expect(await lostAt("2026-06-16T00:00:00Z")).toBe(false);
    expect(await lostAt("2026-06-16T01:00:00Z")).toBe(true);
    sim.onPage(() => {});
    sim.send(MAIL());
    await sim.minutes(10);
    expect(sim.walks.at(-1)).toEqual(EVERY_PAGE);
    await sim.idle();
    expect(await lostAt("2026-06-16T05:00:00Z")).toBe(false);
  });

  it("wakes only the mail pass when only mail was lost", async () => {
    const sim = simulate();
    const morning = Date.parse("2026-06-15T14:00:00Z");
    await sim.gate.claimSweep(POOL, {
      ask: "sweep",
      from: `daily:${morning}`,
      token: "morning-walk",
      atMs: morning,
      nowMs: morning,
      leaseMs: 60_000,
    });
    await sim.gate.settleSweep(
      POOL,
      "morning-walk",
      { done: true, leaseMs: 60_000 },
      morning + 1,
    );
    sim.send(MAIL());
    sim.at(0.2, () => {
      sim.deliveries.at(-1)!.dead = true;
    });
    await sim.minutes(20);
    expect(
      await sim.gate.tick(Date.parse("2026-06-15T22:00:00Z")),
    ).toMatchObject({ lostDiscovery: true });
    sim.send(MAIL());
    await sim.minutes(5);
    expect(sim.walks).toEqual([]);
    expect(sim.mailPasses).toHaveLength(2);
    await sim.idle();
  });

  it("leaves routine work for the morning after a member's walk ends at night", async () => {
    vi.setSystemTime(new Date("2026-06-16T05:58:56Z")); // 22:58:56
    const sim = simulate();
    sim.send(START());
    // Both land in the walk's last step, with no later claim to sort them out.
    sim.onPage((page) => {
      if (page !== PAGES - 1 || sim.walks.length > 1) return;
      expect(quietHoursEnd()).toBeNull();
      sim.at(0.5, () => sim.send(repairAt(Date.now())));
      sim.at(1, () => sim.send(request(undefined, true)));
      sim.at(5, () => expect(quietHoursEnd()).not.toBeNull());
    });
    await sim.minutes(30);
    expect(sim.walks).toEqual([EVERY_PAGE]);
    vi.setSystemTime(new Date("2026-06-16T14:00:00Z")); // 07:00
    sim.send(START());
    await sim.minutes(10);
    expect(sim.walks).toEqual([EVERY_PAGE, EVERY_PAGE]);
    await sim.idle();
  });

  it("skips a repair queued before a walk and delivered after it finished", async () => {
    const sim = simulate();
    sim.send(repairAt(Date.now()), DISCOVERY_REPAIR_DELAY_SECONDS);
    sim.at(20, () => sim.send(request()));
    // Recorded while the walk ran, so an earlier phase may have missed it.
    sim.at(30, () =>
      sim.send(repairAt(Date.now()), DISCOVERY_REPAIR_DELAY_SECONDS),
    );
    await sim.minutes(5.4);
    expect(sim.walks).toEqual([EVERY_PAGE]);
    await sim.minutes(10);
    expect(sim.walks).toEqual([EVERY_PAGE, EVERY_PAGE]);
  });

  it("merges an older Worker's two streams into one", async () => {
    const sim = simulate();
    await sim.gate.acquireSlot(POOL, "singleton", "sweep-chain", {
      leaseMs: 60_000,
    });
    const sweepStartedAt = new Date(Date.now() - 60_000).toISOString();
    sim.send(request({ phase: "shipments", after: 3, sweepStartedAt }));
    sim.send(request({ phase: "shipments", after: 7, sweepStartedAt }));
    await sim.minutes(10);
    expect(sim.stats.peak).toBe(1);
    expect(sim.walks).toEqual([EVERY_PAGE.slice(3)]);
    await sim.idle();
  });

  it.each([
    ["finished in one message", 1],
    ["finished across handoffs", PAGES],
  ])("drops a start's twin once its walk %s", async (_, pages) => {
    const sim = simulate({ pages });
    sim.send(START());
    sim.at(1, () => sim.redeliver(sim.deliveries[0]!, 0));
    await sim.minutes(20);
    // A replay later still, when nothing runs.
    sim.redeliver(sim.deliveries[0]!, 0);
    await sim.minutes(20);
    expect(sim.stats.peak).toBe(1);
    expect(sim.walks).toHaveLength(1);
    expect(sim.deadLettered).toEqual([]);
    await sim.idle();
  });

  it("drops the replay of a start that joined another walk", async () => {
    const sim = simulate();
    sim.send(START());
    sim.at(20, () => sim.send(START()));
    await sim.minutes(10);
    const joined = sim.deliveries.findLast(
      ({ body }) =>
        body.kind === "scheduled_job" &&
        (body.cursor as { wake?: string }).wake === "sweep",
    )!;
    sim.redeliver(joined, 0);
    await sim.minutes(10);
    expect(sim.walks).toEqual([EVERY_PAGE]);
  });

  it("walks again for an older Worker's bare wake, whose evidence has no time", async () => {
    const sim = simulate();
    sim.send(START());
    // It may be a vendor edit about records this walk is already past.
    sim.at(30, () => sim.send(request()));
    // This Worker's own start asks for nothing the running walk leaves out.
    sim.at(31, () => sim.send(START()));
    await sim.minutes(15);
    expect(sim.walks).toEqual([EVERY_PAGE, EVERY_PAGE]);
    await sim.idle();
  });

  it.each([
    ["that a newer walk has passed", true, 1],
    ["with no start time", false, 2],
  ])("does not adopt an older Worker's cursor %s", async (_, dated, walks) => {
    const sim = simulate();
    const sweepStartedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    sim.send(START());
    await sim.minutes(5);
    sim.send(
      request({
        phase: "shipments",
        after: 9,
        ...(dated ? { sweepStartedAt } : {}),
      }),
    );
    await sim.minutes(10);
    // Never the old position, whose last page would write the old times.
    expect(sim.walks).toEqual(Array.from({ length: walks }, () => EVERY_PAGE));
    await sim.idle();
  });

  it("runs a member's request that joins after the last daytime handoff", async () => {
    vi.setSystemTime(new Date("2026-06-16T05:59:50Z")); // 22:59:50
    const sim = simulate();
    sim.send(START());
    let joined: string | undefined;
    vi.spyOn(sim.gate, "renewSweep").mockImplementation(
      async (pool, token, leaseMs, nowMs) => {
        const held = await CronGateDurableObjectImpl.prototype.renewSweep.call(
          sim.gate,
          pool,
          token,
          leaseMs,
          nowMs,
        );
        // The handoff's own lease is the long one; ask right behind it.
        if (leaseMs > 60_000 && quietHoursEnd() && !joined)
          ({ status: joined } = await sim.gate.claimSweep(pool, {
            ask: "sweep",
            from: "synthetic-member-request",
            token: "synthetic-member",
            leaseMs: 60_000,
            manual: true,
          }));
        return held;
      },
    );
    await sim.minutes(10);
    expect(joined).toBe("noted");
    expect(sim.walks).toEqual([EVERY_PAGE]);
    await sim.idle();
  });

  it.each([
    ["a step's continuation", 0],
    ["a start that failed", 1],
  ])(
    "gives a member the sweep when quiet hours held %s back",
    async (_, failures) => {
      vi.setSystemTime(new Date("2026-06-16T05:59:50Z")); // 22:59:50
      const sim = simulate();
      sim.failSends(failures);
      sim.send(START());
      // Well inside the lease the held message left behind.
      sim.at(100, () => sim.send(request(undefined, true)));
      await sim.minutes(10);
      expect(quietHoursEnd()).not.toBeNull();
      expect(sim.walks).toHaveLength(2);
      expect(sim.walks[1]).toEqual(EVERY_PAGE);
      await sim.idle();
    },
  );

  it("keeps a member's request with a walk that was lost", async () => {
    const sim = simulate();
    sim.send(START());
    sim.at(8, () => sim.send(request(undefined, true)));
    sim.onPage((page, delivery) => {
      if (page === 4) delivery.dead = true;
    });
    await sim.minutes(20);
    sim.onPage(() => {});
    vi.setSystemTime(new Date("2026-06-16T05:59:45Z")); // 22:59:45
    sim.send(MAIL());
    await sim.minutes(10);
    expect(quietHoursEnd()).not.toBeNull();
    expect(sim.walks.at(-1)).toEqual(EVERY_PAGE);
    await sim.idle();
  });

  it("runs a targeted wake without starting a full sweep", async () => {
    runTargetedRepair.mockClear();
    const sim = simulate();
    sim.send(targetedAt(Date.now()));
    await sim.minutes(5);
    expect(runTargetedRepair).toHaveBeenCalledTimes(1);
    expect(sim.walks).toEqual([]);
    await sim.idle();
  });

  it("does not start a second full walk when a targeted wake lands during a full sweep", async () => {
    runTargetedRepair.mockClear();
    const sim = simulate();
    sim.send(START());
    sim.onPage((page) => {
      if (page === 3 && sim.walks.length === 1) {
        sim.at(1, () => sim.send(targetedAt(Date.now())));
      }
    });
    await sim.minutes(10);
    expect(sim.stats.peak).toBe(1);
    expect(sim.walks).toEqual([EVERY_PAGE]);
    expect(runTargetedRepair).toHaveBeenCalledTimes(1);
    await sim.idle();
  });

  it("falls back to a full sweep when targeted repair signals overflow", async () => {
    runTargetedRepair.mockClear();
    runTargetedRepair.mockResolvedValueOnce({
      ran: false,
      fallbackToFull: true,
      more: false,
      phases: {
        unsettledEmailsChecked: 0,
        fxSnapped: 0,
        shipmentsLinked: 0,
        shopOrdersLinked: 0,
        shipmentEmailsReconciled: 0,
        financeMerged: 0,
        financeBooked: 0,
        financeQuestionsOpened: 0,
        duplicatesChanged: 0,
      },
    });
    const sim = simulate();
    sim.send(targetedAt(Date.now()));
    await sim.minutes(10);
    expect(runTargetedRepair).toHaveBeenCalledTimes(1);
    expect(sim.walks).toEqual([EVERY_PAGE]);
    await sim.idle();
  });

  it("marks only scheduled sweeps as scheduledMorning, not routine repair wakes", async () => {
    const seenScheduledFlags: boolean[] = [];
    const sim = simulate();
    const baseImpl = discoverPurchases.getMockImplementation()!;
    discoverPurchases.mockImplementation(async (db, raw, claim) => {
      const cursor = (raw ?? {}) as { scheduledMorning?: boolean };
      seenScheduledFlags.push(Boolean(cursor.scheduledMorning));
      return baseImpl(db, raw, claim);
    });

    sim.send(repairAt(Date.now()));
    await sim.minutes(10);
    expect(seenScheduledFlags.length).toBeGreaterThan(0);
    expect(seenScheduledFlags.every((flag) => !flag)).toBe(true);

    seenScheduledFlags.length = 0;
    sim.send(START());
    await sim.minutes(10);
    expect(seenScheduledFlags.length).toBeGreaterThan(0);
    expect(seenScheduledFlags[0]).toBe(true);
    await sim.idle();
  });

  it("preserves a paginated mail-only pass when a targeted wake arrives mid-flight", async () => {
    runTargetedRepair.mockClear();
    const sim = simulate();
    const seenMailPages: number[] = [];
    discoverPurchases.mockImplementation(async (_db, raw, claim) => {
      const cursor = (raw ?? {}) as { mailOnly?: boolean; mailPage?: number };
      await claim.renew();
      expect(cursor.mailOnly).toBe(true);
      const page = cursor.mailPage ?? 0;
      seenMailPages.push(page);
      if (page === 0) {
        sim.at(1, () => sim.send(targetedAt(Date.now())));
        return { cursor: { mailOnly: true, mailPage: 1 }, done: false };
      }
      return { cursor: null, done: true };
    });

    sim.send(MAIL());
    await sim.minutes(10);
    expect(seenMailPages).toEqual([0, 1]);
    expect(runTargetedRepair).toHaveBeenCalledTimes(1);
    await sim.idle();
  });

  it("does not trigger a spurious mail-only pass when a scheduled sweep arrives during an active full walk", async () => {
    const sim = simulate();
    sim.send(repairAt(Date.now()));
    sim.onPage((page) => {
      if (page === 2 && sim.walks.length === 1) {
        sim.at(1, () => sim.send(START()));
      }
    });
    await sim.minutes(10);
    expect(sim.walks).toEqual([EVERY_PAGE]);
    expect(sim.mailPasses).toEqual([]);
    await sim.idle();
  });
});
