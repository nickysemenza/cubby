import { describe, expect, it } from "vite-plus/test";

import { householdDateTime } from "~/lib/household-date";
import {
  EVERY_FIFTEEN_MINUTES_PACE,
  nextMailCheck,
  scheduleLabel,
  scheduleWords,
} from "~/lib/household-schedule";
import {
  EVERY_FIFTEEN_MINUTES_JOB_KEYS,
  LIVE_SCHEDULED_JOB_DESCRIPTORS,
  LIVE_SCHEDULED_JOB_KEYS,
  LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE,
  scheduledJobDescriptor,
  STATIC_EVENT_DRIVEN_JOB_DESCRIPTORS,
} from "~/lib/schedule-descriptors";
import {
  WorkDeferredError,
  WorkRetainedOriginalPendingError,
} from "~/server/errors/work-errors";

import { createTestSqlStorage } from "./cron-gate.fixtures";
import { CronGateDurableObjectImpl } from "./durable-object-impl";
import { deferredWorkDelaySeconds } from "./policy";

describe("CronGateDurableObjectImpl", () => {
  it("holds one authoritative Parcel household default with compare-and-clear", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const key = "parcelHouseholdDefaultPartyId";
    expect(await gate.getSetting(key)).toBeNull();
    await gate.setSetting(key, "synthetic-member-a");
    await gate.setSetting(key, "synthetic-member-b");
    expect(await gate.getSetting(key)).toBe("synthetic-member-b");
    // A stale clear from the former default never drops the newer one.
    expect(
      await gate.setSetting(key, null, { ifCurrent: "synthetic-member-a" }),
    ).toEqual({ applied: false, value: "synthetic-member-b" });
    expect(
      await gate.setSetting(key, null, { ifCurrent: "synthetic-member-b" }),
    ).toEqual({ applied: true, value: null });
    expect(await gate.getSetting(key)).toBeNull();
  });

  it("derives the 14 scheduled job keys and cadence groups from live descriptors without event-only jobs", async () => {
    expect(LIVE_SCHEDULED_JOB_KEYS).toHaveLength(14);
    expect(LIVE_SCHEDULED_JOB_KEYS).toEqual(
      LIVE_SCHEDULED_JOB_DESCRIPTORS.map((job) => job.key),
    );
    expect(EVERY_FIFTEEN_MINUTES_JOB_KEYS).toEqual(["orphan-run-reconcile"]);
    expect(LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE).toEqual({
      every_fifteen_minutes: ["orphan-run-reconcile"],
      every_two_hours: [
        "mailbox-discovery",
        "tracking-link-poll",
        "parcel-sync",
        "calendar-sync",
      ],
      twice_daily: ["shop-sync", "oauth-client-prune", "product-cover-lookup"],
      daily_upkeep: [
        "daily-maintenance",
        "retention",
        "purchase-discovery",
        "embedding-sync",
        "photo-embedding-sync",
      ],
      weekly_upkeep: ["derived-rebuild"],
    });
    const orphanJob = scheduledJobDescriptor("orphan-run-reconcile");
    expect(orphanJob.cadence).toBe("every_fifteen_minutes");
    expect(scheduleWords(orphanJob)).toEqual({
      pace: EVERY_FIFTEEN_MINUTES_PACE,
      hours: "7 AM–10:45 PM PT",
    });
    expect(scheduleLabel(orphanJob)).toBe("Every 15 min, 7 AM–10:45 PM PT");
    for (const eventJob of STATIC_EVENT_DRIVEN_JOB_DESCRIPTORS) {
      expect(LIVE_SCHEDULED_JOB_KEYS).not.toContain(eventJob.key);
    }

    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const sevenAm = householdDateTime("2026-12-08", 7 * 60).getTime();
    const coldStatus = await gate.status(sevenAm);
    expect(coldStatus.jobs.map((job) => job.jobKey)).toEqual(
      LIVE_SCHEDULED_JOB_KEYS,
    );

    const first = await gate.tick(sevenAm);
    expect(first.dueJobs).toEqual(LIVE_SCHEDULED_JOB_KEYS);
  });

  it("skips all jobs during quiet hours (23:00-07:00 PT) without waking Neon", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const night = householdDateTime("2026-12-08", 23 * 60 + 15).getTime();

    const result = await gate.tick(night);
    expect(result.skipped).toBe("quiet_hours");
    expect(result.dueJobs).toEqual([]);
  });

  it("dispatches 2-hour, twice-daily, daily, and weekly jobs idempotently across daytime ticks", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const sevenAm = householdDateTime("2026-12-08", 7 * 60).getTime();
    const sevenTen = householdDateTime("2026-12-08", 7 * 60 + 10).getTime();
    const eightAm = householdDateTime("2026-12-08", 8 * 60).getTime();
    const nineAm = householdDateTime("2026-12-08", 9 * 60).getTime();
    const sevenPm = householdDateTime("2026-12-08", 19 * 60).getTime();
    const nextDay = householdDateTime("2026-12-09", 7 * 60).getTime();
    const nextSunday = householdDateTime("2026-12-13", 7 * 60).getTime();

    const first = await gate.tick(sevenAm);
    expect(first.skipped).toBeNull();
    expect(first.dueJobs).toContain("mailbox-discovery");
    expect(first.dueJobs).toContain("tracking-link-poll");
    expect(first.dueJobs).toContain("parcel-sync");
    expect(first.dueJobs).toContain("calendar-sync");
    expect(first.dueJobs).toContain("shop-sync");
    expect(first.dueJobs).toContain("daily-maintenance");
    expect(first.dueJobs).toContain("derived-rebuild");
    const daily = await gate.claimSweep("purchase_discovery", {
      ask: "sweep",
      from: `daily:${sevenAm}`,
      token: "daily-owner",
      leaseMs: 1_000,
      atMs: sevenAm,
      nowMs: sevenAm,
    });
    expect(daily).toMatchObject({ status: "owned" });
    await gate.settleSweep(
      "purchase_discovery",
      "daily-owner",
      {
        done: true,
        leaseMs: 1_000,
      },
      sevenAm + 1,
    );

    const duplicate = await gate.tick(sevenTen);
    expect(duplicate.dueJobs).toEqual([]);
    expect(duplicate.skipped === null && duplicate.hourlyDue).toBe(false);

    // 15-minute daytime ticks run only orphan-run-reconcile and do NOT re-fire hourly/2h/daily jobs.
    const sevenFifteen = householdDateTime("2026-12-08", 7 * 60 + 15).getTime();
    const quarter = await gate.tick(sevenFifteen);
    expect(quarter.dueJobs).toEqual(["orphan-run-reconcile"]);
    expect(quarter.skipped === null && quarter.hourlyDue).toBe(false);

    // Same 2-hour bucket (07:00-08:59 PT) opens a new hourSlot (`hourlyDue: true`)
    // and runs orphan-run-reconcile, but does not re-dispatch 2-hour jobs.
    const sameBucket = await gate.tick(eightAm);
    expect(sameBucket.dueJobs).toEqual(["orphan-run-reconcile"]);
    expect(sameBucket.skipped === null && sameBucket.hourlyDue).toBe(true);

    const nextBucket = await gate.tick(nineAm);
    expect(nextBucket.dueJobs).toEqual([
      "orphan-run-reconcile",
      "mailbox-discovery",
      "tracking-link-poll",
      "parcel-sync",
      "calendar-sync",
    ]);
    expect(nextBucket.skipped === null && nextBucket.hourlyDue).toBe(true);

    const evening = await gate.tick(sevenPm);
    expect(evening.dueJobs).toEqual([
      "orphan-run-reconcile",
      "mailbox-discovery",
      "tracking-link-poll",
      "parcel-sync",
      "calendar-sync",
      "shop-sync",
      "oauth-client-prune",
      "product-cover-lookup",
    ]);

    // Next day in the same week runs daily jobs, not weekly derived-rebuild.
    const wednesday = await gate.tick(nextDay);
    expect(wednesday.dueJobs).toContain("daily-maintenance");
    expect(wednesday.dueJobs).not.toContain("derived-rebuild");

    // Next Sunday starts a new week slot and runs derived-rebuild again.
    const sunday = await gate.tick(nextSunday);
    expect(sunday.dueJobs).toContain("derived-rebuild");
  });

  it("keeps the daily start due while an older Worker owns the legacy lease", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const pool = "purchase_discovery";
    const dayStart = householdDateTime("2026-12-08", 7 * 60).getTime();
    const nextTick = dayStart + 10 * 60_000;
    const claim = (nowMs: number, token: string) =>
      gate.claimSweep(pool, {
        ask: "sweep",
        from: `daily:${dayStart}`,
        atMs: dayStart,
        token,
        leaseMs: 60_000,
        nowMs,
      });

    await gate.acquireSlot(pool, "singleton", "sweep-chain", {
      leaseMs: 20 * 60_000,
      nowMs: dayStart,
    });
    expect((await gate.tick(dayStart)).dueJobs).toContain("purchase-discovery");
    expect(await claim(dayStart, "first")).toMatchObject({ status: "busy" });
    expect((await gate.tick(nextTick)).dueJobs).toContain("purchase-discovery");
    expect(await gate.releaseSlot(pool, "singleton", "sweep-chain")).toBe(true);
    expect(await claim(nextTick, "second")).toMatchObject({
      status: "owned",
      restart: true,
    });
    await gate.settleSweep(
      pool,
      "second",
      { done: true, leaseMs: 60_000 },
      nextTick + 1,
    );
    expect(await claim(nextTick + 2, "late")).toEqual({ status: "stale" });
    expect((await gate.tick(nextTick + 3)).dueJobs).not.toContain(
      "purchase-discovery",
    );
    const tomorrow = householdDateTime("2026-12-09", 7 * 60).getTime();
    expect(await claim(tomorrow, "old-date")).toEqual({ status: "stale" });
    expect((await gate.tick(tomorrow)).dueJobs).toContain("purchase-discovery");
  });

  it("consumes the daily slot when a running walk takes it on", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const pool = "purchase_discovery";
    const atMs = householdDateTime("2026-12-08", 7 * 60).getTime();
    await gate.claimSweep(pool, {
      ask: "repair",
      from: "repair",
      token: "running",
      leaseMs: 60_000,
      nowMs: atMs,
    });
    expect((await gate.tick(atMs)).dueJobs).toContain("purchase-discovery");
    expect(
      await gate.claimSweep(pool, {
        ask: "sweep",
        from: `daily:${atMs}`,
        token: "daily-token",
        leaseMs: 60_000,
        atMs,
        nowMs: atMs + 1,
      }),
    ).toEqual({ status: "noted" });
    const next = atMs + 10 * 60_000;
    const recovered = await gate.tick(next);
    expect(recovered.dueJobs).not.toContain("purchase-discovery");
    expect(recovered).toMatchObject({ lostDiscovery: true });
  });

  it("enforces provider rate-limit backoff and resets on ok outcome", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const now = householdDateTime("2026-12-08", 10 * 60).getTime();

    expect(await gate.checkProviderGate("gmail", { nowMs: now })).toEqual({
      admitted: true,
    });

    const limited = await gate.recordProviderOutcome(
      "gmail",
      { kind: "rate_limited", retryAfterMs: 120_000 },
      now,
    );
    expect(limited.status).toBe("rate_limited");
    expect(limited.streak).toBe(1);
    expect(limited.blockedUntilMs).toBe(now + 120_000);

    const blocked = await gate.checkProviderGate("gmail", {
      nowMs: now + 30_000,
    });
    expect(blocked).toEqual({
      admitted: false,
      cause: "rate_limited",
      retryAtMs: now + 120_000,
    });

    const recovered = await gate.recordProviderOutcome(
      "gmail",
      { kind: "ok" },
      now + 125_000,
    );
    expect(recovered.status).toBe("open");
    expect(recovered.streak).toBe(0);
    expect(recovered.blockedUntilMs).toBeNull();
  });

  it("caps concurrent slot leases and reclaims expired leases", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const now = 1_700_000_000_000;
    const lease = { maxSlots: 2, leaseMs: 60_000 };

    expect(
      await gate.acquireSlot("mail_import", "run-1", "t1", {
        ...lease,
        nowMs: now,
      }),
    ).toEqual({ acquired: true, activeCount: 1, expiresAtMs: now + 60_000 });

    expect(
      await gate.acquireSlot("mail_import", "run-2", "t2", {
        ...lease,
        nowMs: now,
      }),
    ).toEqual({ acquired: true, activeCount: 2, expiresAtMs: now + 60_000 });

    expect(
      await gate.acquireSlot("mail_import", "run-3", "t3", {
        ...lease,
        nowMs: now + 10_000,
      }),
    ).toEqual({
      acquired: false,
      reason: "pool_full",
      activeCount: 2,
      earliestExpiryMs: now + 60_000,
    });

    expect(await gate.releaseSlot("mail_import", "run-1", "t1")).toBe(true);
    expect(await gate.activeSlotCount("mail_import", now + 10_000)).toBe(1);

    const afterExpiry = await gate.acquireSlot("mail_import", "run-3", "t3", {
      ...lease,
      nowMs: now + 65_000,
    });
    expect(afterExpiry).toEqual({
      acquired: true,
      activeCount: 1,
      expiresAtMs: now + 125_000,
    });
  });

  it("refuses a second lease for a holder and releases only by its token", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const now = 1_700_000_000_000;
    const lease = { maxSlots: 4, leaseMs: 60_000 };

    await gate.acquireSlot("coordinator", "run-1", "first", {
      ...lease,
      nowMs: now,
    });
    expect(
      await gate.acquireSlot("coordinator", "run-1", "twin", {
        ...lease,
        nowMs: now + 1_000,
      }),
    ).toEqual({
      acquired: false,
      reason: "already_held",
      activeCount: 1,
      earliestExpiryMs: now + 60_000,
    });

    // The twin's release frees nothing; the holder's own retry renews.
    expect(await gate.releaseSlot("coordinator", "run-1", "twin")).toBe(false);
    expect(await gate.activeSlotCount("coordinator", now + 1_000)).toBe(1);
    expect(
      await gate.acquireSlot("coordinator", "run-1", "first", {
        ...lease,
        nowMs: now + 2_000,
      }),
    ).toEqual({ acquired: true, activeCount: 1, expiresAtMs: now + 62_000 });

    expect(await gate.releaseSlot("coordinator", "run-1", "first")).toBe(true);
    expect(
      await gate.acquireSlot("coordinator", "run-1", "twin", {
        ...lease,
        nowMs: now + 3_000,
      }),
    ).toMatchObject({ acquired: true });
  });

  it("gives each sweep step one owner and survives a repeated or lost answer", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const claim = (
      ask: "continue" | "mail" | "repair" | "sweep",
      from: string,
      token: string,
      nowMs: number,
      atMs?: number,
    ) =>
      gate.claimSweep("purchase_discovery", {
        ask,
        from,
        token,
        leaseMs: 1_000,
        nowMs,
        atMs,
      });
    const began = { status: "owned", full: true, restart: true };
    expect(await claim("sweep", "m1", "t1", 10_000)).toMatchObject(began);
    // The same call again, after its answer was lost, still begins the walk.
    expect(await claim("sweep", "m1", "t1", 10_001)).toMatchObject(began);
    expect(await claim("sweep", "m1", "t2", 10_002)).toMatchObject({
      status: "busy",
    });
    expect(await claim("continue", "t1", "t3", 10_003)).toMatchObject({
      status: "owned",
      restart: false,
    });
    expect(await claim("continue", "t1", "t4", 10_004)).toMatchObject({
      status: "busy",
    });
    expect(await claim("continue", "t0", "t4", 10_004)).toEqual({
      status: "stale",
    });
    expect(
      await gate.renewSweep("purchase_discovery", "t1", 1_000, 10_005),
    ).toEqual({ held: false });
    // Evidence from before the walk began is covered; later evidence is not.
    expect(await claim("repair", "m2", "t5", 10_006, 1_000)).toEqual({
      status: "noted",
    });
    const finish = () =>
      gate.settleSweep(
        "purchase_discovery",
        "t3",
        { done: true, leaseMs: 1_000 },
        10_010,
      );
    expect(await claim("mail", "m3", "t6", 10_007)).toEqual({
      status: "noted",
    });
    expect(await finish()).toMatchObject({ held: true, more: true });
    expect(await finish()).toMatchObject({ held: true, more: true });
    expect(await claim("continue", "t3", "t7", 10_011)).toMatchObject({
      status: "owned",
      full: false,
      restart: true,
    });
    // The mail pass inherits a repair whose evidence no walk has seen.
    expect(await claim("repair", "m4", "t8", 10_012, 10_012)).toEqual({
      status: "noted",
    });
    expect(await claim("continue", "t7", "t9", 10_013)).toMatchObject(began);
    // Its delivery is lost: the walk stays owed past the lease.
    expect(await claim("mail", "m5", "t10", 99_000)).toMatchObject(began);
  });

  it("finishes an in-flight mail-only sweep before running a queued targeted check", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const pool = "purchase_discovery";
    expect(
      await gate.claimSweep(pool, {
        ask: "mail",
        from: "m1",
        token: "t1",
        leaseMs: 10_000,
        nowMs: 1_000,
      }),
    ).toMatchObject({
      status: "owned",
      full: false,
      targeted: false,
      mail: true,
    });

    // A targeted request arriving during mail-only work is queued in `wanted`.
    expect(
      await gate.claimSweep(pool, {
        ask: "targeted",
        from: "m2",
        token: "t2",
        leaseMs: 10_000,
        nowMs: 2_000,
      }),
    ).toEqual({ status: "noted" });

    // Continuing the mail-only pass preserves the queued targeted check.
    expect(
      await gate.claimSweep(pool, {
        ask: "continue",
        from: "t1",
        token: "t3",
        leaseMs: 10_000,
        nowMs: 3_000,
      }),
    ).toMatchObject({
      status: "owned",
      full: false,
      targeted: false,
      restart: false,
    });

    expect(
      await gate.settleSweep(
        pool,
        "t3",
        { done: true, leaseMs: 10_000 },
        4_000,
      ),
    ).toEqual({ held: true, more: true });

    // Once mail finishes, the next step runs the queued targeted pass.
    expect(
      await gate.claimSweep(pool, {
        ask: "continue",
        from: "t3",
        token: "t4",
        leaseMs: 10_000,
        nowMs: 5_000,
      }),
    ).toMatchObject({
      status: "owned",
      full: false,
      targeted: true,
      restart: true,
    });
  });

  it("gives abandoned work to a member and retires the old continuation", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const pool = "purchase_discovery";
    const claim = (
      ask: "sweep" | "continue" | "mail",
      from: string,
      token: string,
      nowMs: number,
      manual = false,
    ) =>
      gate.claimSweep(pool, {
        ask,
        from,
        token,
        nowMs,
        manual,
        leaseMs: 60_000,
      });

    await claim("sweep", "start", "next", 1_000);
    expect(await claim("continue", "next", "running", 2_000)).toMatchObject({
      status: "owned",
      restart: false,
    });
    await gate.settleSweep(
      pool,
      "running",
      { done: false, leaseMs: 300_000 },
      3_000,
    );
    expect(await claim("mail", "fresh-mail", "mail-token", 4_000)).toEqual({
      status: "noted",
    });
    expect(
      await claim("sweep", "member", "member-token", 5_000, true),
    ).toMatchObject({
      status: "owned",
      restart: true,
      full: true,
      manual: true,
      mail: true,
    });
    expect(await claim("continue", "next", "retry", 6_000)).toEqual({
      status: "stale",
    });
    expect(await gate.renewSweep(pool, "running", 60_000, 7_000)).toEqual({
      held: false,
    });
    await gate.settleSweep(
      pool,
      "member-token",
      { done: true, leaseMs: 300_000 },
      8_000,
    );
    expect(await claim("continue", "next", "late-retry", 9_000)).toEqual({
      status: "stale",
    });
  });

  it("isolates sibling pools whose names contain LIKE wildcards", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const now = 1_700_000_000_000;
    const lease = { maxSlots: 1, leaseMs: 60_000, nowMs: now };

    for (const pool of ["mail_import", "mailXimport", "mail%", "mail"]) {
      expect(await gate.acquireSlot(pool, "run-1", "t1", lease)).toMatchObject({
        acquired: true,
        activeCount: 1,
      });
    }
    expect(await gate.activeSlotCount("mail_import", now)).toBe(1);
    expect(await gate.activeSlotCount("mail%", now)).toBe(1);
    expect(await gate.activeSlotCount("mail", now)).toBe(1);
    expect(await gate.activeSlotCount("mai", now)).toBe(0);

    await gate.releaseSlot("mail%", "run-1", "t1");
    expect(await gate.activeSlotCount("mail%", now)).toBe(0);
    expect(await gate.activeSlotCount("mail", now)).toBe(1);
    expect((await gate.status(now)).activeSlots).toMatchObject({
      mail_import: 1,
      mailXimport: 1,
      mail: 1,
    });
  });

  it("scans long pool names without a LIKE pattern-length failure", async () => {
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const now = 1_700_000_000_000;
    const pool = "p".repeat(60_000);

    expect(
      await gate.acquireSlot(pool, "run-1", "t1", {
        maxSlots: 1,
        leaseMs: 60_000,
        nowMs: now,
      }),
    ).toMatchObject({ acquired: true, activeCount: 1 });
    expect(
      await gate.acquireSlot(pool, "run-2", "t2", {
        maxSlots: 1,
        leaseMs: 60_000,
        nowMs: now + 61_000,
      }),
    ).toMatchObject({ acquired: true, activeCount: 1 });
    expect((await gate.status(now + 200_000)).activeSlots).toEqual({});
  });

  it("executes zero write SQL when status() observes a cold or warm Durable Object", async () => {
    const raw = createTestSqlStorage();
    const statements: string[] = [];
    const origExec = raw.exec.bind(raw);
    raw.exec = ((query: string, ...bindings: unknown[]) => {
      statements.push(query.trim());
      return origExec(query, ...bindings);
    }) as typeof raw.exec;
    const gate = new CronGateDurableObjectImpl(raw);
    const now = 1_700_000_000_000;

    const cold = await gate.status(now);
    expect(cold.gates).toEqual([]);
    expect(cold.activeSlots).toEqual({});
    expect(
      statements.filter((s) => /^(CREATE|INSERT|UPDATE|DELETE)/iu.test(s)),
    ).toEqual([]);

    await gate.acquireSlot("mail", "run-1", "t1", {
      maxSlots: 1,
      leaseMs: 10_000,
      nowMs: now,
    });
    statements.length = 0;

    const warm = await gate.status(now + 20_000);
    expect(warm.activeSlots).toEqual({});
    expect(
      statements.filter((s) => /^(CREATE|INSERT|UPDATE|DELETE)/iu.test(s)),
    ).toEqual([]);
  });

  it("reads an unset aiModelPricingSnapshot setting with zero write SQL and round-trips stored JSON", async () => {
    const raw = createTestSqlStorage();
    const statements: string[] = [];
    const origExec = raw.exec.bind(raw);
    raw.exec = ((query: string, ...bindings: unknown[]) => {
      statements.push(query.trim());
      return origExec(query, ...bindings);
    }) as typeof raw.exec;
    const gate = new CronGateDurableObjectImpl(raw);

    expect(await gate.getSetting("aiModelPricingSnapshot")).toBeNull();
    expect(
      statements.filter((s) => /^(CREATE|INSERT|UPDATE|DELETE)/iu.test(s)),
    ).toEqual([]);

    const payload = JSON.stringify({ version: 1, modelSetHash: "abc" });
    expect(await gate.setSetting("aiModelPricingSnapshot", payload)).toEqual({
      applied: true,
      value: payload,
    });
    expect(await gate.getSetting("aiModelPricingSnapshot")).toBe(payload);
  });

  it("clamps deferredWorkDelaySeconds for epoch-0, 43,200s cap, parked probes, and ADR 0030 quiet hours", () => {
    const noonPt = householdDateTime("2026-12-08", 12 * 60).getTime();
    // WorkRetainedOriginalPendingError uses new Date(0) -> clamped to 15s floor.
    expect(
      deferredWorkDelaySeconds(new WorkRetainedOriginalPendingError(), {
        nowMs: noonPt,
      }),
    ).toBe(15);

    // Deadlines beyond 12 hours cap at 43,200s (Cloudflare Queue max).
    expect(
      deferredWorkDelaySeconds(
        new WorkDeferredError(
          "far wait",
          new Date(noonPt + 24 * 60 * 60_000),
          "rate_limit",
        ),
        { nowMs: noonPt },
      ),
    ).toBe(43_200);

    // Parked configuration/rendition probe with past deadline falls back to next daytime check.
    const probeFallback = nextMailCheck(new Date(noonPt)).getTime();
    expect(
      deferredWorkDelaySeconds(
        new WorkDeferredError(
          "rendition missing",
          new Date(0),
          "provider_capacity",
          "rendition",
        ),
        { nowMs: noonPt, probeFallbackAtMs: probeFallback },
      ),
    ).toBe(Math.ceil((probeFallback - noonPt) / 1_000));

    // ADR 0030: provider refusal during quiet hours (01:00 PT) defers to 07:00 PT.
    const oneAmPt = householdDateTime("2026-12-08", 1 * 60).getTime();
    const sevenAmPt = householdDateTime("2026-12-08", 7 * 60).getTime();
    expect(
      deferredWorkDelaySeconds(
        new WorkDeferredError(
          "rate limited",
          new Date(oneAmPt + 30_000),
          "rate_limit",
        ),
        { nowMs: oneAmPt },
      ),
    ).toBe((sevenAmPt - oneAmPt) / 1_000);

    // ADR 0030: deferral crossing from late evening (22:50 PT) into quiet hours defers to 07:00 PT.
    const lateEveningPt = householdDateTime(
      "2026-12-08",
      22 * 60 + 50,
    ).getTime();
    const nextMorningPt = householdDateTime("2026-12-09", 7 * 60).getTime();
    expect(
      deferredWorkDelaySeconds(
        new WorkDeferredError(
          "capacity wait",
          new Date(lateEveningPt + 20 * 60_000),
          "provider_capacity",
        ),
        { nowMs: lateEveningPt },
      ),
    ).toBe((nextMorningPt - lateEveningPt) / 1_000);
  });
});
