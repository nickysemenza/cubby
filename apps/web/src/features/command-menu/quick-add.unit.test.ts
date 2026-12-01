import { describe, expect, it } from "vitest";

import { parseQuickAdd } from "./quick-add";

describe("parseQuickAdd", () => {
  it("parses the five verbs into drafts", () => {
    expect(parseQuickAdd("buy oat milk")).toEqual({
      verb: "buy",
      item: "oat milk",
    });
    expect(parseQuickAdd("log lunch: lentil soup")).toEqual({
      verb: "log",
      mealType: "lunch",
      text: "lentil soup",
    });
    expect(parseQuickAdd("Log toast and jam")).toEqual({
      verb: "log",
      mealType: null,
      text: "toast and jam",
    });
    expect(parseQuickAdd("where’s the drill?")).toEqual({
      verb: "where",
      term: "drill",
    });
    expect(parseQuickAdd("add 2 lb bread flour → pantry shelf 2")).toEqual({
      verb: "add",
      amount: { value: 2, unit: "lb" },
      thing: "bread flour",
      place: "pantry shelf 2",
    });
    expect(parseQuickAdd("add 1.5kg rice to hall closet")).toEqual({
      verb: "add",
      amount: { value: 1.5, unit: "kg" },
      thing: "rice",
      place: "hall closet",
    });
    expect(parseQuickAdd("add 3 eggs")).toEqual({
      verb: "add",
      amount: { value: 3, unit: "each" },
      thing: "eggs",
      place: null,
    });
    expect(parseQuickAdd("task fix gate latch")).toEqual({
      verb: "task",
      title: "fix gate latch",
    });
  });

  it("leaves ordinary search and incomplete verbs alone", () => {
    expect(parseQuickAdd("flour")).toBeNull();
    expect(parseQuickAdd("buy")).toBeNull();
    expect(parseQuickAdd("log dinner")).toBeNull();
    expect(parseQuickAdd("add flour")).toBeNull();
    expect(parseQuickAdd("PRJ-4F8M")).toBeNull();
  });
});
