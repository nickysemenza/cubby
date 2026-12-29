import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { InventoryShelfCare } from "@cubby/schemas/inventory-shelf";
import { describe, expect, it } from "vite-plus/test";

import {
  emptyInventoryShelfCare,
  inventoryShelfCareAfterDiscard,
  inventoryShelfCareAfterRecount,
  mergeInventoryShelfCare,
  nextInventoryShelfCare,
  splitInventoryShelfCare,
} from "./inventory-shelf-care-plan";

const each = (value: number) => ({ value, unit: "each" });
const kg = (value: number) => ({ value, unit: "kg" });
const group = (quantity: number, ...tags: string[]) => ({ tags, quantity });
const tailoring = {
  tag: "Needs tailoring",
  id: parseShortcodeFor("task", "TSK-TEST"),
  dueDate: "2027-02-07",
  done: false,
};
const repair = {
  tag: "Repair",
  id: parseShortcodeFor("task", "TSK-BEST"),
  dueDate: "2027-02-08",
  done: true,
};
const stockCare = (
  groups: InventoryShelfCare["groups"],
  rest?: Partial<Omit<InventoryShelfCare, "groups">>,
): InventoryShelfCare => ({ ...emptyInventoryShelfCare, groups, ...rest });

describe("stock tag groups", () => {
  it("canonicalizes tag sets, counting overlapping tags on one piece only once", () => {
    const change = {
      kind: "tags",
      groups: [
        group(1, "To discard", "  Needs   tailoring "),
        group(1, "Needs tailoring", "To discard", "To discard"),
        group(1, "Repair"),
      ],
    } as const;
    const edit = { ...change, groups: [...change.groups] };
    expect(nextInventoryShelfCare(undefined, edit, 3, "each").groups).toEqual([
      group(2, "Needs tailoring", "To discard"),
      group(1, "Repair"),
    ]);
    expect(() => nextInventoryShelfCare(undefined, edit, 2, "each")).toThrow(
      /fit the stock quantity/,
    );
    expect(() =>
      nextInventoryShelfCare(
        undefined,
        { kind: "tags", groups: [group(0.5, "Repair"), group(0.5, "Repair")] },
        1,
        "each",
      ),
    ).toThrow(/whole pieces/);
  });

  it("clears only the links of tags removed from every group, even after task completion", () => {
    const care = stockCare(
      [group(1, "Needs tailoring", "Repair"), group(1, "Needs tailoring")],
      { notes: "Sleeves fit", reminders: [tailoring, repair] },
    );
    const changed = nextInventoryShelfCare(
      care,
      {
        kind: "tags",
        groups: [group(1, "Needs tailoring"), group(1, "To discard")],
      },
      2,
      "each",
    );
    expect(changed).toEqual(
      stockCare([group(1, "Needs tailoring"), group(1, "To discard")], {
        notes: "Sleeves fit",
        reminders: [tailoring],
      }),
    );
    expect(
      nextInventoryShelfCare(
        changed,
        { kind: "notes", notes: "  Check sleeves  " },
        2,
        "each",
      ),
    ).toEqual({ ...changed, notes: "Check sleeves" });
  });

  it("combines identical groups and preserves compatible notes and independent reminders", () => {
    const target = stockCare([group(1, "Needs tailoring")], {
      reminders: [tailoring],
    });
    const incoming = stockCare(
      [group(1, "Needs tailoring"), group(1, "Repair", "To discard")],
      { notes: "Sleeves fit", reminders: [repair] },
    );
    expect(mergeInventoryShelfCare(target, each(2), incoming, each(3))).toEqual(
      stockCare(
        [group(2, "Needs tailoring"), group(1, "Repair", "To discard")],
        {
          notes: "Sleeves fit",
          reminders: [tailoring, repair],
        },
      ),
    );
    expect(() =>
      mergeInventoryShelfCare(
        { ...target, notes: "Needs shorter sleeves" },
        each(2),
        incoming,
        each(3),
      ),
    ).toThrow(/different stock notes/);
    expect(() =>
      mergeInventoryShelfCare(
        target,
        each(2),
        { ...incoming, reminders: [{ ...repair, tag: tailoring.tag }] },
        each(3),
      ),
    ).toThrow(/different stock reminders/);
  });

  it("splits only an unambiguous stock quantity without duplicating task links", () => {
    const care = stockCare([group(1, "Needs tailoring")], {
      notes: "Sleeves fit",
    });
    expect(() => splitInventoryShelfCare(care, each(2), 1)).toThrow(
      /groups with different tags/,
    );
    expect(splitInventoryShelfCare(care, each(2), 2)).toEqual({
      remaining: undefined,
      moved: care,
    });
    const uniform = { ...care, groups: [group(2, "Needs tailoring")] };
    expect(splitInventoryShelfCare(uniform, each(2), 1)).toEqual({
      remaining: care,
      moved: care,
    });
    expect(() =>
      splitInventoryShelfCare(
        { ...uniform, reminders: [tailoring] },
        each(2),
        1,
      ),
    ).toThrow(/linked stock reminders/);
  });

  it("discards the identified stock first and preserves unrelated remaining tags and notes", () => {
    const care = stockCare(
      [
        group(1, "Needs tailoring"),
        group(1, "Needs tailoring", "Repair", "To discard"),
      ],
      {
        notes: "Sleeves fit",
        reminders: [tailoring, { ...repair, dueDate: null }],
      },
    );
    expect(inventoryShelfCareAfterDiscard(care, 3, 1, "each")).toEqual(
      stockCare([group(1, "Needs tailoring")], {
        notes: "Sleeves fit",
        reminders: [tailoring],
      }),
    );
    expect(inventoryShelfCareAfterDiscard(care, 3, 3, "each")).toEqual(
      emptyInventoryShelfCare,
    );
    expect(() =>
      inventoryShelfCareAfterDiscard(
        { ...care, groups: [...care.groups, group(1, "To discard")] },
        3,
        1,
        "each",
      ),
    ).toThrow(/groups with different tags/);
    expect(() =>
      inventoryShelfCareAfterDiscard(undefined, 2, 3, "each"),
    ).toThrow(/in stock/);
  });

  it("adds untagged pieces and holds ambiguous recounts or linked removals", () => {
    const care = stockCare([group(1, "Needs tailoring")]);
    expect(inventoryShelfCareAfterRecount(care, each(2), each(3))).toEqual(
      care,
    );
    expect(() =>
      inventoryShelfCareAfterRecount(care, each(2), each(1)),
    ).toThrow(/groups with different tags/);
    expect(
      inventoryShelfCareAfterRecount(
        stockCare([group(2, "Needs tailoring")]),
        each(2),
        each(1),
      ),
    ).toEqual(care);
    expect(() =>
      inventoryShelfCareAfterRecount(
        { ...care, reminders: [tailoring] },
        each(1),
        each(0),
      ),
    ).toThrow(/Clear the stock reminder/);
  });

  it("keeps measured stock tags on the whole entry through changes in quantity", () => {
    expect(() =>
      nextInventoryShelfCare(
        undefined,
        { kind: "tags", groups: [group(0.5, "Repair")] },
        1.25,
        "kg",
      ),
    ).toThrow(/whole entry/);
    const care = nextInventoryShelfCare(
      undefined,
      { kind: "tags", groups: [group(1.25, "Repair")] },
      1.25,
      "kg",
    );
    const remaining = stockCare([group(1, "Repair")]);
    const moved = stockCare([group(0.25, "Repair")]);
    expect(splitInventoryShelfCare(care, kg(1.25), 0.25)).toEqual({
      remaining,
      moved,
    });
    expect(inventoryShelfCareAfterRecount(care, kg(1.25), kg(1))).toEqual(
      remaining,
    );
    expect(inventoryShelfCareAfterDiscard(care, 1.25, 0.25, "kg")).toEqual(
      remaining,
    );
    expect(mergeInventoryShelfCare(remaining, kg(1), moved, kg(0.25))).toEqual(
      care,
    );
    expect(() =>
      mergeInventoryShelfCare(remaining, kg(1), undefined, kg(0.25)),
    ).toThrow(/whole entry/);
  });

  it("accepts whole-entry tags on fractional each stock and refuses partial allocations", () => {
    const groups = [group(0.5, "Repair", "Keep covered")];
    expect(
      nextInventoryShelfCare(undefined, { kind: "tags", groups }, 0.5, "each"),
    ).toEqual(stockCare([group(0.5, "Keep covered", "Repair")]));
    expect(() =>
      nextInventoryShelfCare(
        undefined,
        { kind: "tags", groups: [group(0.25, "Repair")] },
        0.5,
        "each",
      ),
    ).toThrow(/whole entry/);
    expect(() =>
      nextInventoryShelfCare(
        undefined,
        {
          kind: "tags",
          groups: [group(0.25, "Repair"), group(0.25, "Keep covered")],
        },
        0.5,
        "each",
      ),
    ).toThrow(/whole entry/);
  });

  it("resizes uniform tags when recounts cross the whole quantity threshold", () => {
    const half = stockCare([group(0.5, "Repair")], { reminders: [repair] });
    const whole = { ...half, groups: [group(1, "Repair")] };
    expect(inventoryShelfCareAfterRecount(half, each(0.5), each(1))).toEqual(
      whole,
    );
    expect(inventoryShelfCareAfterRecount(whole, each(1), each(0.5))).toEqual(
      half,
    );
    expect(inventoryShelfCareAfterRecount(whole, each(1), each(2))).toEqual(
      whole,
    );
    expect(() =>
      inventoryShelfCareAfterRecount(whole, each(2), each(1.5)),
    ).toThrow(/groups with different tags/);
    expect(() =>
      inventoryShelfCareAfterRecount(half, each(0.5), each(0)),
    ).toThrow(/Clear the stock reminder/);
  });

  it("preserves tags on measured splits and discards and combines equivalent fractions", () => {
    const half = stockCare([group(0.5, "Repair")]);
    const quarter = stockCare([group(0.25, "Repair")]);
    expect(splitInventoryShelfCare(half, each(0.5), 0.25)).toEqual({
      remaining: quarter,
      moved: quarter,
    });
    expect(inventoryShelfCareAfterDiscard(half, 0.5, 0.25, "each")).toEqual(
      quarter,
    );
    expect(mergeInventoryShelfCare(half, each(0.5), half, each(0.5))).toEqual(
      stockCare([group(1, "Repair")]),
    );
    expect(() =>
      mergeInventoryShelfCare(half, each(0.5), undefined, each(0.5)),
    ).toThrow(/whole pieces/);
  });
});
