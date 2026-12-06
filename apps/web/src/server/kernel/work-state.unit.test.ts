import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { askWork, claimWork, passWork, scopeWork } from "./work-state";

const NOW = Date.parse("2026-12-05T18:00:00.000Z");
const PAST = "2026-12-05T17:00:00.000Z";
const FUTURE = "2026-12-05T19:00:00.000Z";
const TOKEN = "00000000-0000-4000-8000-000000000001";
const HANDOFF = "ffffffff-ffff-4fff-bfff-ffffffffffff";

const ask = (over: Record<string, unknown> = {}) => ({
  state: "queued",
  cancelledAt: null,
  attempts: 0,
  maxAttempts: 3,
  availableAt: PAST,
  claimToken: null,
  claimDeadline: null,
  executor: null,
  hosted: false,
  waitedOn: true,
  routine: false,
  ...over,
});

const scope = (over: Record<string, unknown> = {}) => ({
  scopeKind: "bankEvent",
  scopeKey: "obs:synthetic",
  availableAt: PAST,
  admittedAt: null,
  claimToken: null,
  claimDeadline: null,
  waitCause: null,
  ...over,
});

const pass = (over: Partial<Parameters<typeof passWork.retrying>[0]> = {}) => ({
  state: "due",
  routine: true,
  admittedAt: null,
  claimToken: null,
  claimDeadline: null,
  attempts: 0,
  maxAttempts: 5,
  waitCause: null,
  nextDueAt: FUTURE,
  yieldedToDaylight: false,
  lastError: null,
  ...over,
});

describe("askWork", () => {
  it("reads an Ask with no waiter as stranded, not ready", () => {
    const row = ask({ waitedOn: false });
    expect(askWork.queued.holds(row, NOW)).toBe(true);
    expect(askWork.stranded.holds(row, NOW)).toBe(true);
    expect(askWork.ready.holds(row, NOW)).toBe(false);
    expect(askWork.immediate.holds(row, NOW)).toBe(false);
  });

  it("reads a waited-on Ask as ready and never stranded", () => {
    const row = ask();
    expect(askWork.stranded.holds(row, NOW)).toBe(false);
    expect(askWork.ready.holds(row, NOW)).toBe(true);
    expect(askWork.immediate.holds(row, NOW)).toBe(true);
    expect(askWork.routine.holds(row, NOW)).toBe(false);
    expect(askWork.routine.holds(ask({ routine: true }), NOW)).toBe(true);
  });

  it("stops claiming an Ask out of attempts, not yet available, or leased", () => {
    expect(askWork.claimable.holds(ask({ attempts: 3 }), NOW)).toBe(false);
    expect(askWork.claimable.holds(ask({ availableAt: FUTURE }), NOW)).toBe(
      false,
    );
    const leased = ask({ claimToken: TOKEN, claimDeadline: FUTURE });
    expect(askWork.claimable.holds(leased, NOW)).toBe(false);
    expect(askWork.leased.holds(leased, NOW)).toBe(true);
    const lapsed = ask({ claimToken: TOKEN, claimDeadline: PAST });
    expect(askWork.claimable.holds(lapsed, NOW)).toBe(true);
    expect(askWork.leased.holds(lapsed, NOW)).toBe(false);
  });

  it("leaves cancelled and answered Asks out of open and queued work", () => {
    const cancelled = ask({ cancelledAt: PAST });
    expect(askWork.open.holds(cancelled, NOW)).toBe(false);
    expect(askWork.queued.holds(cancelled, NOW)).toBe(false);
    expect(askWork.stranded.holds(cancelled, NOW)).toBe(false);
    expect(askWork.open.holds(ask({ state: "sent" }), NOW)).toBe(true);
    expect(askWork.queued.holds(ask({ state: "sent" }), NOW)).toBe(false);
  });

  it("reads external and hosted Asks as claimable but not this runner's", () => {
    for (const row of [ask({ executor: "agent" }), ask({ hosted: true })]) {
      expect(askWork.external.holds(row, NOW)).toBe(true);
      expect(askWork.claimable.holds(row, NOW)).toBe(true);
      expect(askWork.ready.holds(row, NOW)).toBe(false);
    }
  });

  it("reads a quiet-hours Ask as held until it comes due", () => {
    const held = ask({
      waitCause: "quiet_hours",
      availableAt: FUTURE,
    });
    expect(askWork.quietHeld.holds(held, NOW)).toBe(true);
    expect(askWork.quietHeld.holds({ ...held, availableAt: PAST }, NOW)).toBe(
      false,
    );
  });
});

describe("claimWork", () => {
  it("does not free a held claim without a deadline, but reads it unleased", () => {
    const row = { claimToken: TOKEN, claimDeadline: null };
    expect(claimWork.free.holds(row, NOW)).toBe(false);
    expect(claimWork.leased.holds(row, NOW)).toBe(false);
    expect(claimWork.unleased.holds(row, NOW)).toBe(true);
  });

  it("reads missing attempt counts as neither exhausted nor fresh", () => {
    expect(
      claimWork.exhausted.holds({ attempts: 3, maxAttempts: 3 }, NOW),
    ).toBe(true);
    expect(
      claimWork.exhausted.holds({ attempts: 2, maxAttempts: 3 }, NOW),
    ).toBe(false);
    expect(
      claimWork.exhausted.holds({ attempts: null, maxAttempts: 3 }, NOW),
    ).toBe(false);
  });
});

describe("scopeWork", () => {
  it("splits claimable scopes on admittedAt", () => {
    expect(scopeWork.routine.holds(scope(), NOW)).toBe(true);
    expect(scopeWork.immediate.holds(scope(), NOW)).toBe(false);
    const admitted = scope({ admittedAt: PAST });
    expect(scopeWork.immediate.holds(admitted, NOW)).toBe(true);
    expect(scopeWork.routine.holds(admitted, NOW)).toBe(false);
  });

  it("puts every scope in exactly one of claimable, leased or waiting", () => {
    const rows = [
      scope(),
      scope({ availableAt: FUTURE }),
      scope({ claimToken: TOKEN, claimDeadline: FUTURE }),
      scope({ claimToken: TOKEN, claimDeadline: PAST }),
      scope({ claimToken: TOKEN, claimDeadline: FUTURE, availableAt: FUTURE }),
    ];
    for (const row of rows) {
      const states = [
        scopeWork.claimable.holds(row, NOW),
        scopeWork.leased.holds(row, NOW),
        scopeWork.waiting.holds(row, NOW),
      ].filter(Boolean);
      expect(states).toHaveLength(1);
    }
  });

  it("claims a question handoff only for question scopes", () => {
    const handoff = scope({
      scopeKind: "emailState",
      scopeKey: "email:synthetic",
      claimToken: HANDOFF,
    });
    expect(scopeWork.handoff.holds(handoff, NOW)).toBe(true);
    expect(scopeWork.claimable.holds(handoff, NOW)).toBe(true);
    const work = scope({ scopeKey: "work:synthetic", claimToken: HANDOFF });
    expect(scopeWork.claimable.holds(work, NOW)).toBe(true);
    expect(scopeWork.claimable.holds({ ...work, scopeKey: "obs:1" }, NOW)).toBe(
      false,
    );
  });

  it("renders one declaration as the SQL a query reads", () => {
    const query = new PgDialect().sqlToQuery(
      scopeWork.claimable.sql(sql`"ScopeDirty"`),
    );
    expect(query.sql).toContain(`"ScopeDirty"."availableAt" <= now()`);
    expect(query.sql).toContain(`"ScopeDirty"."claimToken" IS NULL`);
    expect(query.sql).toContain(`'${HANDOFF}'::uuid`);
    const stranded = new PgDialect().sqlToQuery(askWork.stranded.sql(sql`a`));
    expect(stranded.sql).toContain(`NOT EXISTS (SELECT 1 FROM "AskScope"`);
  });
});

describe("passWork", () => {
  it("reads a parked pass with a failure as retrying", () => {
    expect(passWork.retrying(pass({ attempts: 1 }))).toBe(true);
    expect(passWork.retrying(pass({ lastError: "synthetic" }))).toBe(true);
    expect(passWork.retrying(pass())).toBe(false);
    expect(passWork.retrying(pass({ attempts: 1, state: "running" }))).toBe(
      false,
    );
    expect(passWork.retrying(pass({ attempts: 1, claimToken: TOKEN }))).toBe(
      false,
    );
  });

  it("reads quiet-held passes until their due time", () => {
    expect(passWork.quietHeld(pass({ waitCause: "quiet_hours" }), NOW)).toBe(
      true,
    );
    expect(
      passWork.quietHeld(
        pass({ waitCause: "quiet_hours", nextDueAt: PAST }),
        NOW,
      ),
    ).toBe(false);
    expect(passWork.quietHeld(pass({ yieldedToDaylight: true }), NOW)).toBe(
      true,
    );
  });

  it("reads routine and exhausted passes from their own fields", () => {
    expect(passWork.routine(pass())).toBe(true);
    expect(passWork.routine(pass({ admittedAt: PAST }))).toBe(false);
    expect(passWork.exhausted(pass({ attempts: 5 }))).toBe(true);
  });
});
