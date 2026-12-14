import { describe, expect, it } from "vite-plus/test";

import {
  createIntakeClock,
  defaultIntakeIntentForDate,
  earliestTransition,
  mealTargetTime,
  resolveMealIntake,
  resolvePortionWriteIntent,
} from "./meal-intake";

describe("meal-intake resolver", () => {
  it("counts explicit logged entries immediately even before mealtime or on future days", () => {
    const asOf = new Date("2026-08-15T15:00:00Z"); // 08:00 PDT
    const resolved = resolveMealIntake({
      mealDate: "2026-08-16",
      mealType: "dinner",
      intakeIntent: "logged",
      asOf,
    });
    expect(resolved).toMatchObject({
      state: "logged",
      intent: "logged",
      source: "explicit",
      countsAsActual: true,
      countsAsProjected: true,
      nextTransitionAt: null,
    });
  });

  it("excludes skipped entries from both actual and projected totals", () => {
    const asOf = new Date("2026-08-16T05:00:00Z"); // 22:00 PDT on 2026-08-15
    const resolved = resolveMealIntake({
      mealDate: "2026-08-15",
      mealType: "dinner",
      intakeIntent: "skipped",
      asOf,
    });
    expect(resolved).toMatchObject({
      state: "skipped",
      intent: "skipped",
      source: "explicit",
      countsAsActual: false,
      countsAsProjected: false,
      nextTransitionAt: null,
    });
  });

  it("transitions planned entries at exact household mealtime boundary", () => {
    // 2026-08-15 dinner is 19:00 PDT = 2026-08-16T02:00:00.000Z
    const dinnerTime = mealTargetTime("2026-08-15", "dinner");
    expect(dinnerTime.toISOString()).toBe("2026-08-16T02:00:00.000Z");

    const before = resolveMealIntake({
      mealDate: "2026-08-15",
      mealType: "dinner",
      intakeIntent: "planned",
      asOf: new Date(dinnerTime.getTime() - 1),
    });
    expect(before).toMatchObject({
      state: "planned",
      intent: "planned",
      source: "explicit",
      countsAsActual: false,
      countsAsProjected: true,
      nextTransitionAt: dinnerTime,
    });

    const atExactBoundary = resolveMealIntake({
      mealDate: "2026-08-15",
      mealType: "dinner",
      intakeIntent: "planned",
      asOf: dinnerTime,
    });
    expect(atExactBoundary).toMatchObject({
      state: "assumed_eaten",
      intent: "planned",
      source: "planned_elapsed",
      countsAsActual: true,
      countsAsProjected: true,
      nextTransitionAt: null,
    });
  });

  it("handles DST spring-forward and fall-back boundaries in America/Los_Angeles", () => {
    // 2026-03-08 is spring-forward (PST -> PDT). 09:00 breakfast is UTC-7 = 16:00Z.
    const springBreakfast = mealTargetTime("2026-03-08", "breakfast");
    expect(springBreakfast.toISOString()).toBe("2026-03-08T16:00:00.000Z");

    const beforeSpring = resolveMealIntake({
      mealDate: "2026-03-08",
      mealType: "breakfast",
      intakeIntent: "planned",
      asOf: new Date("2026-03-08T15:59:59.999Z"),
    });
    expect(beforeSpring.state).toBe("planned");
    expect(beforeSpring.nextTransitionAt?.toISOString()).toBe(
      "2026-03-08T16:00:00.000Z",
    );

    // 2026-11-01 is fall-back (PDT -> PST). 09:00 breakfast is UTC-8 = 17:00Z.
    const fallBreakfast = mealTargetTime("2026-11-01", "breakfast");
    expect(fallBreakfast.toISOString()).toBe("2026-11-01T17:00:00.000Z");

    const atFall = resolveMealIntake({
      mealDate: "2026-11-01",
      mealType: "breakfast",
      intakeIntent: "planned",
      asOf: new Date("2026-11-01T17:00:00.000Z"),
    });
    expect(atFall.state).toBe("assumed_eaten");
  });

  it("defaults unslotted meals to dinner time (19:00 household local)", () => {
    const unslotted = mealTargetTime("2026-01-15", null);
    expect(unslotted.toISOString()).toBe("2026-01-16T03:00:00.000Z"); // 19:00 PST
  });

  it("preserves legacy past inference and confirmed portions while treating legacy future rows as planned", () => {
    // 2026-08-15 18:00 PDT = 2026-08-16T01:00:00Z (UTC date is already Aug 16!)
    const clock = createIntakeClock(new Date("2026-08-16T01:00:00Z"));
    expect(clock.today).toBe("2026-08-15");

    // Past day legacy food/portion without intent or confirmedAt -> legacy_inferred assumed_eaten
    const pastLegacy = resolveMealIntake({
      mealDate: "2026-08-14",
      mealType: "dinner",
      intakeIntent: null,
      confirmedAt: null,
      ...clock,
    });
    expect(pastLegacy).toMatchObject({
      state: "assumed_eaten",
      intent: null,
      source: "legacy_inferred",
      countsAsActual: true,
      countsAsProjected: true,
    });

    // Today legacy confirmed portion (before 19:00 dinner) -> legacy_confirmed logged immediately
    const todayConfirmed = resolveMealIntake({
      mealDate: "2026-08-15",
      mealType: "dinner",
      intakeIntent: null,
      confirmedAt: new Date("2026-08-15T18:00:00Z"),
      ...clock,
    });
    expect(todayConfirmed).toMatchObject({
      state: "logged",
      intent: null,
      source: "legacy_confirmed",
      countsAsActual: true,
      countsAsProjected: true,
      nextTransitionAt: null,
    });

    // Future legacy portion even if old PortionSheet stamped confirmedAt -> planned
    const futureLegacyConfirmed = resolveMealIntake({
      mealDate: "2026-08-16",
      mealType: "lunch",
      intakeIntent: null,
      confirmedAt: new Date("2026-08-15T18:00:00Z"),
      ...clock,
    });
    expect(futureLegacyConfirmed).toMatchObject({
      state: "planned",
      intent: null,
      source: "legacy_inferred",
      countsAsActual: false,
      countsAsProjected: true,
    });
    expect(futureLegacyConfirmed.nextTransitionAt?.toISOString()).toBe(
      "2026-08-16T19:00:00.000Z", // 12:00 PDT
    );
  });

  it("computes the earliest non-null transition across entries", () => {
    const lunch = new Date("2026-08-15T19:00:00Z");
    const dinner = new Date("2026-08-16T02:00:00Z");
    expect(earliestTransition([null, dinner, undefined, lunch])).toEqual(lunch);
    expect(earliestTransition([null, undefined])).toBeNull();
  });

  it("resolves write defaults and legacy confirmed mapping cleanly", () => {
    // 2026-08-15 18:00 PDT (UTC day is 2026-08-16)
    const clock = createIntakeClock(new Date("2026-08-16T01:00:00Z"));
    expect(defaultIntakeIntentForDate("2026-08-15", clock.asOf)).toBe("logged");
    expect(defaultIntakeIntentForDate("2026-08-14", clock.asOf)).toBe("logged");
    expect(defaultIntakeIntentForDate("2026-08-16", clock.asOf)).toBe(
      "planned",
    );

    expect(
      resolvePortionWriteIntent({
        explicitIntent: "skipped",
        legacyConfirmed: true,
        mealDate: "2026-08-15",
        ...clock,
      }),
    ).toBe("skipped");
    expect(
      resolvePortionWriteIntent({
        legacyConfirmed: true,
        mealDate: "2026-08-16",
        ...clock,
      }),
    ).toBe("planned");
    expect(
      resolvePortionWriteIntent({
        legacyConfirmed: true,
        mealDate: "2026-08-15",
        ...clock,
      }),
    ).toBe("logged");
    expect(
      resolvePortionWriteIntent({
        legacyConfirmed: false,
        mealDate: "2026-08-15",
        ...clock,
      }),
    ).toBe("planned");
    expect(
      resolvePortionWriteIntent({
        priorIntent: "planned",
        mealDate: "2026-08-15",
        ...clock,
      }),
    ).toBe("planned");
  });
});
