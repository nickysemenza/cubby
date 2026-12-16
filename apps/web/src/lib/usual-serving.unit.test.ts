import { describe, expect, it } from "vite-plus/test";

import {
  lastConfirmedAmount,
  learnUsualServing,
  type ServingObservation,
} from "./usual-serving";

const entry = (
  day: number,
  value: number | null,
  overrides: Partial<ServingObservation> & { unit?: string } = {},
): ServingObservation => {
  const { unit = "g", ...rest } = overrides;
  return {
    amount: value == null ? null : { value, unit },
    intakeState: "logged",
    mealType: "lunch",
    date: `2024-05-${String(day).padStart(2, "0")}`,
    createdAt: new Date(Date.UTC(2024, 4, day, 12)),
    ...rest,
  };
};

it("keeps the last confirmed amount separate from the most common or assumed amount", () => {
  expect(
    lastConfirmedAmount([
      entry(3, 90),
      entry(2, 60),
      entry(1, 60),
      entry(4, 100, { intakeState: "assumed_eaten" }),
      entry(5, 20, { intakeState: "planned" }),
    ]),
  ).toEqual({ value: 90, unit: "g" });
});

describe("learnUsualServing", () => {
  it("picks the most frequent amount over the latest one", () => {
    expect(
      learnUsualServing([entry(1, 150), entry(2, 150), entry(3, 90)]),
    ).toEqual({ value: 150, unit: "g" });
  });

  it("breaks ties by date, then by when the entry was made", () => {
    expect(learnUsualServing([entry(4, 90), entry(1, 150)])).toEqual({
      value: 90,
      unit: "g",
    });
    expect(
      learnUsualServing([
        entry(4, 60, { createdAt: new Date("2024-05-04T20:00:00Z") }),
        entry(4, 90, { createdAt: new Date("2024-05-04T08:00:00Z") }),
      ]),
    ).toEqual({ value: 60, unit: "g" });
  });

  it("keeps equal numbers in different units apart", () => {
    expect(
      learnUsualServing([
        entry(1, 2, { unit: "serving" }),
        entry(2, 2, { unit: "serving" }),
        entry(3, 2, { unit: "cup" }),
      ]),
    ).toEqual({ value: 2, unit: "serving" });
  });

  it("learns from eaten entries only", () => {
    const uneaten = [
      entry(2, 300, { intakeState: "planned" }),
      entry(3, 300, { intakeState: "skipped" }),
    ];
    expect(learnUsualServing(uneaten)).toBeNull();
    expect(
      learnUsualServing([
        ...uneaten,
        entry(1, 120, { intakeState: "assumed_eaten" }),
      ]),
    ).toEqual({ value: 120, unit: "g" });
  });

  it("prefers the requested slot and falls back to any slot", () => {
    const rows = [
      entry(1, 200, { mealType: "dinner" }),
      entry(2, 200, { mealType: "dinner" }),
      entry(3, 80, { mealType: "breakfast" }),
    ];
    expect(learnUsualServing(rows, "breakfast")?.value).toBe(80);
    expect(learnUsualServing(rows, "snack")?.value).toBe(200);
    expect(learnUsualServing(rows)?.value).toBe(200);
  });

  it("falls back when the slot's entries have no amount", () => {
    expect(
      learnUsualServing(
        [entry(2, null, { mealType: "snack" }), entry(1, 75)],
        "snack",
      )?.value,
    ).toBe(75);
    expect(learnUsualServing([entry(1, null)])).toBeNull();
    expect(learnUsualServing([])).toBeNull();
  });
});
