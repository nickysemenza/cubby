import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  emptyWardrobeCare,
  mergeWardrobeCare,
  nextWardrobeCare,
  splitWardrobeCare,
  wardrobeCareAfterDiscard,
  wardrobeCareAfterRecount,
} from "./wardrobe-care";

const each = (value: number) => ({ value, unit: "each" });
const reminder = {
  id: parseShortcodeFor("task", "TSK-TEST"),
  dueDate: "2027-02-07",
};

describe("wardrobe care quantities", () => {
  it("counts an overlapping piece once and rejects impossible allocations", () => {
    const edit = {
      kind: "actions",
      tailoringCount: 2,
      discardCount: 2,
      bothCount: 1,
    } as const;
    expect(nextWardrobeCare(undefined, edit, 3, "each")).toMatchObject(
      editCounts,
    );
    expect(() => nextWardrobeCare(undefined, edit, 2, "each")).toThrow(
      /overlap/,
    );
    expect(() =>
      nextWardrobeCare(undefined, { ...edit, bothCount: 3 }, 3, "each"),
    ).toThrow(/overlap/);
    expect(() => nextWardrobeCare(undefined, edit, 3.5, "each")).toThrow(
      /whole/,
    );
    expect(() => nextWardrobeCare(undefined, edit, 4, "kg")).toThrow(/whole/);
  });

  it("sums all marker cohorts and preserves compatible fit notes and reminders", () => {
    const target = { ...emptyWardrobeCare, tailoringCount: 1, reminder };
    const incoming = {
      ...emptyWardrobeCare,
      tailoringCount: 1,
      discardCount: 2,
      bothCount: 1,
      fitNotes: "Sleeves fit",
    };
    expect(mergeWardrobeCare(target, each(2), incoming, each(3))).toEqual({
      tailoringCount: 2,
      discardCount: 2,
      bothCount: 1,
      fitNotes: "Sleeves fit",
      reminder,
    });
    expect(() =>
      mergeWardrobeCare(
        { ...target, fitNotes: "Needs shorter sleeves" },
        each(2),
        incoming,
        each(3),
      ),
    ).toThrow(/different fit notes/);
    expect(() =>
      mergeWardrobeCare(
        target,
        each(2),
        {
          ...incoming,
          reminder: { ...reminder, id: parseShortcodeFor("task", "TSK-BEST") },
        },
        each(3),
      ),
    ).toThrow(/different tailoring reminders/);
  });

  it("refuses a partial move when the source has different marker cohorts", () => {
    const care = { ...emptyWardrobeCare, tailoringCount: 1 };
    expect(() => splitWardrobeCare(care, each(2), 1)).toThrow(
      /different care markers/,
    );
    expect(splitWardrobeCare(care, each(2), 2)).toEqual({
      remaining: undefined,
      moved: care,
    });
    expect(
      splitWardrobeCare({ ...care, tailoringCount: 2 }, each(2), 1),
    ).toEqual({
      remaining: care,
      moved: care,
    });
    expect(() =>
      splitWardrobeCare({ ...care, tailoringCount: 2, reminder }, each(2), 1),
    ).toThrow(/reminder/);
  });

  it("uses to-discard pieces first and keeps other markers on stock", () => {
    const care = {
      ...emptyWardrobeCare,
      tailoringCount: 2,
      discardCount: 1,
      bothCount: 1,
      reminder,
    };
    expect(wardrobeCareAfterDiscard(care, 3, 1, "each")).toEqual({
      ...emptyWardrobeCare,
      tailoringCount: 1,
      reminder,
    });
    expect(wardrobeCareAfterDiscard(care, 3, 3, "each")).toEqual(
      emptyWardrobeCare,
    );
    expect(() =>
      wardrobeCareAfterDiscard({ ...care, discardCount: 2 }, 3, 1, "each"),
    ).toThrow(/different care markers/);
    expect(() => wardrobeCareAfterDiscard(undefined, 2, 3, "each")).toThrow(
      /in stock/,
    );
  });

  it("adds unmarked stock and refuses a recount that cannot identify a cohort", () => {
    const care = { ...emptyWardrobeCare, tailoringCount: 1 };
    expect(wardrobeCareAfterRecount(care, each(2), each(3))).toEqual(care);
    expect(() => wardrobeCareAfterRecount(care, each(2), each(1))).toThrow(
      /different care markers/,
    );
    expect(
      wardrobeCareAfterRecount(
        { ...care, tailoringCount: 2 },
        each(2),
        each(1),
      ),
    ).toEqual(care);
    expect(() =>
      wardrobeCareAfterRecount({ ...care, reminder }, each(1), each(0)),
    ).toThrow(/Clear the tailoring reminder/);
  });
});

const editCounts = { tailoringCount: 2, discardCount: 2, bothCount: 1 };
