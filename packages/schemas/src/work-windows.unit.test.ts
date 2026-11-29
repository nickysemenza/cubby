import { describe, expect, it } from "vitest";

import {
  editWorkScheduleSchema,
  resolveWorkWindows,
  routineEligibleAt,
} from "./kernel/work-windows";

const at = (iso: string) => new Date(iso);
const iso = (date: Date | null | undefined) => date?.toISOString();

describe("work windows", () => {
  it("opens at 07:00 and 19:00 Pacific across both daylight-saving changes", () => {
    // Spring forward (2026-03-08) and fall back (2026-11-01).
    expect(
      iso(resolveWorkWindows(at("2026-03-08T14:00:00Z")).current?.start),
    ).toBe("2026-03-08T14:00:00.000Z");
    expect(resolveWorkWindows(at("2026-03-08T15:00:00Z")).current).toBeNull();
    expect(
      resolveWorkWindows(at("2026-11-01T15:00:00Z")).current,
    ).toMatchObject({
      occurrence: "2026-11-01T07",
      householdDate: "2026-11-01",
      opens: ["mail.new", "maintenance.daily"],
    });
    expect(
      resolveWorkWindows(at("2026-11-02T03:00:00Z")).current,
    ).toMatchObject({
      occurrence: "2026-11-01T19",
      opens: ["mail.new"],
    });
    expect(resolveWorkWindows(at("2026-11-01T14:00:00Z")).current).toBeNull();
  });

  it("opens minute-precision windows once through skipped and repeated local times", () => {
    const spec = {
      startHour: 2,
      startMinute: 17,
      durationMinutes: 20,
      opens: ["maintenance.daily" as const],
    };
    expect(
      resolveWorkWindows(at("2026-03-08T10:17:00Z"), { windows: [spec] })
        .current?.occurrence,
    ).toBe("2026-03-08T02:17");
    expect(
      resolveWorkWindows(at("2026-03-08T10:18:00Z"), {
        windows: [spec],
      }).current?.start.toISOString(),
    ).toBe("2026-03-08T10:17:00.000Z");
    const fall = { windows: [{ ...spec, startHour: 1 }] };
    expect(
      resolveWorkWindows(at("2026-11-01T08:17:00Z"), fall).current?.occurrence,
    ).toBe("2026-11-01T01:17");
    expect(
      resolveWorkWindows(at("2026-11-01T09:17:00Z"), fall).current,
    ).toBeNull();
    expect(
      editWorkScheduleSchema.safeParse({
        expectedVersion: 1,
        windows: [spec, { ...spec, startHour: 3 }],
      }).success,
    ).toBe(false);
    expect(
      editWorkScheduleSchema.safeParse({
        expectedVersion: 1,
        windows: [
          { ...spec, startHour: 23, startMinute: 55 },
          { ...spec, startHour: 0, startMinute: 5 },
        ],
      }).success,
    ).toBe(false);
  });

  it("defers routine work past a window's admission to the next opening", () => {
    // 07:10 admits; 07:39 is past the 07:38:30 admission; the 12h20m
    // fall-back night still lands on the next morning's opening.
    expect(iso(routineEligibleAt(at("2026-11-28T15:10:00Z")))).toBe(
      "2026-11-28T15:10:00.000Z",
    );
    expect(iso(routineEligibleAt(at("2026-11-28T15:39:00Z")))).toBe(
      "2026-11-29T03:00:00.000Z",
    );
    expect(iso(routineEligibleAt(at("2026-10-31T02:40:00Z")))).toBe(
      "2026-10-31T14:00:00.000Z",
    );
    expect(iso(routineEligibleAt(at("2026-11-01T02:40:00Z")))).toBe(
      "2026-11-01T15:00:00.000Z",
    );
    // A provider deadline days ahead resolves against its own windows.
    expect(iso(routineEligibleAt(at("2026-12-05T20:00:00Z")))).toBe(
      "2026-12-06T03:00:00.000Z",
    );
  });

  it("reports the current and next window", () => {
    const open = resolveWorkWindows(at("2026-11-28T15:20:00Z"));
    expect(open.current?.occurrence).toBe("2026-11-28T07");
    expect(open.next.occurrence).toBe("2026-11-28T19");
    const closed = resolveWorkWindows(at("2026-11-28T16:00:00Z"));
    expect(closed.current).toBeNull();
    expect(closed.next.occurrence).toBe("2026-11-28T19");
  });
});
