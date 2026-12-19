import type { OutingShortcode } from "@cubby/schemas/identifiers";
import type { PlotBucket, PlotEventsOutput } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { buildEventBandsLayout } from "./event-bands";

const outId = (code: string) =>
  `OUT-2${code.replaceAll("0", "A").replaceAll("1", "B")}` as OutingShortcode;

function dailyBuckets(startDay: number, count: number): PlotBucket[] {
  return Array.from({ length: count }, (_, i) => {
    const day = String(startDay + i).padStart(2, "0");
    const date = `2030-06-${day}`;
    return {
      key: date,
      label: `Jun ${startDay + i}`,
      start: date,
      end: date,
      isPartial: false,
    };
  });
}

describe("buildEventBandsLayout", () => {
  it("projects single-day and multi-day outings onto aligned bucket geometry", () => {
    const buckets = dailyBuckets(1, 10);
    const events: PlotEventsOutput["events"] = [
      {
        outingId: outId("001"),
        name: "Riverside Live",
        kind: "concert",
        start: "2030-06-02",
        end: "2030-06-02",
        attendedSetDates: ["2030-06-02"],
      },
      {
        outingId: outId("002"),
        name: "Summer Fields Festival",
        kind: "festival",
        start: "2030-06-06",
        end: "2030-06-08",
        attendedSetDates: ["2030-06-06", "2030-06-08"],
      },
    ];

    const layout = buildEventBandsLayout(events, buckets);
    expect(layout.outOfRangeCount).toBe(0);
    expect(layout.clusters).toHaveLength(2);

    const [concert, festival] = layout.clusters;
    expect(concert).toMatchObject({
      startIndex: 1,
      endIndex: 1,
      leftPct: 10,
      widthPct: 10,
      isCluster: false,
      isMultiDay: false,
      bucketLabel: "Jun 2",
    });
    expect(festival).toMatchObject({
      startIndex: 5,
      endIndex: 7,
      leftPct: 50,
      widthPct: 30,
      isCluster: false,
      isMultiDay: true,
      bucketLabel: "Jun 6 – Jun 8",
    });
    expect(festival?.events[0]?.spanDays).toBe(3);
  });

  it("clusters overlapping and crowded bands while preserving individual records", () => {
    const buckets = dailyBuckets(1, 20);
    const events: PlotEventsOutput["events"] = [
      {
        outingId: outId("010"),
        name: "Opening Night",
        kind: "concert",
        start: "2030-06-03",
        end: "2030-06-03",
        attendedSetDates: [],
      },
      {
        outingId: outId("011"),
        name: "Harbor Festival",
        kind: "festival",
        start: "2030-06-03",
        end: "2030-06-05",
        attendedSetDates: ["2030-06-03"],
      },
      {
        outingId: outId("012"),
        name: "Late Set",
        kind: "concert",
        start: "2030-06-06",
        end: "2030-06-06",
        attendedSetDates: [],
      },
      {
        outingId: outId("013"),
        name: "Distant Show",
        kind: "concert",
        start: "2030-06-18",
        end: "2030-06-18",
        attendedSetDates: [],
      },
    ];

    // Gap between Jun 5 (rightPct=25%) and Jun 6 (leftPct=25%) is 0% < 1.5%, so first three cluster.
    const layout = buildEventBandsLayout(events, buckets);
    expect(layout.clusters).toHaveLength(2);
    expect(layout.clusters[0]?.isCluster).toBe(true);
    expect(layout.clusters[0]?.events.map((e) => e.event.name)).toEqual([
      "Harbor Festival",
      "Opening Night",
      "Late Set",
    ]);
    expect(layout.clusters[0]?.startIndex).toBe(2);
    expect(layout.clusters[0]?.endIndex).toBe(5);
    expect(layout.clusters[1]?.isCluster).toBe(false);
    expect(layout.clusters[1]?.events[0]?.event.name).toBe("Distant Show");
  });

  it("marks events clipped by the window edges and excludes out-of-range events", () => {
    const buckets = dailyBuckets(10, 5); // Jun 10 – Jun 14
    const events: PlotEventsOutput["events"] = [
      {
        outingId: outId("020"),
        name: "Before Window",
        kind: "concert",
        start: "2030-06-01",
        end: "2030-06-02",
        attendedSetDates: [],
      },
      {
        outingId: outId("021"),
        name: "Straddling Start",
        kind: "festival",
        start: "2030-06-08",
        end: "2030-06-11",
        attendedSetDates: ["2030-06-10"],
      },
      {
        outingId: outId("022"),
        name: "Straddling End",
        kind: "festival",
        start: "2030-06-13",
        end: "2030-06-16",
        attendedSetDates: ["2030-06-14"],
      },
    ];

    const layout = buildEventBandsLayout(events, buckets);
    expect(layout.outOfRangeCount).toBe(1);
    expect(layout.visibleEvents).toHaveLength(2);
    expect(layout.visibleEvents[0]).toMatchObject({
      clippedStart: true,
      clippedEnd: false,
      startIndex: 0,
      endIndex: 1,
    });
    expect(layout.visibleEvents[1]).toMatchObject({
      clippedStart: false,
      clippedEnd: true,
      startIndex: 3,
      endIndex: 4,
    });
  });

  it("returns an empty layout when buckets or events are empty", () => {
    expect(buildEventBandsLayout([], dailyBuckets(1, 5))).toEqual({
      clusters: [],
      visibleEvents: [],
      outOfRangeCount: 0,
    });
    const layout = buildEventBandsLayout(
      [
        {
          outingId: outId("030"),
          name: "Solo Show",
          kind: "concert",
          start: "2030-06-01",
          end: "2030-06-01",
          attendedSetDates: [],
        },
      ],
      [],
    );
    expect(layout.clusters).toEqual([]);
    expect(layout.outOfRangeCount).toBe(1);
  });
});
