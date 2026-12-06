import { describe, expect, it } from "vitest";

import {
  allocateFairSlots,
  createFairShareState,
  orderFairTurn,
  recordFairTurn,
  type FairShareBucket,
} from "./fair-share";

describe("fair-share WDRR scheduler", () => {
  describe("allocateFairSlots", () => {
    it("guarantees a single interactive item gets a slot alongside a 40k bulk backlog", () => {
      const state = createFairShareState(0);
      const buckets: FairShareBucket[] = [
        {
          id: "statement.bulk",
          item: "statement.bulk",
          weight: 1,
          maxSlots: 40_000,
        },
        { id: "image.process", item: "image.process", weight: 3, maxSlots: 1 },
      ];

      const allocation = allocateFairSlots(buckets, 4, state);
      const byId = new Map(allocation.map((entry) => [entry.id, entry.slots]));

      expect(byId.get("image.process")).toBe(1);
      expect(byId.get("statement.bulk")).toBe(3);
    });

    it("rotates across more active buckets than batch capacity without starving tail buckets", () => {
      const state = createFairShareState(0);
      const names = ["a", "b", "c", "d", "e", "f"];
      const buckets: FairShareBucket[] = names.map((id) => ({
        id,
        item: id,
        weight: 1,
      }));

      const servedCounts = new Map<string, number>();
      for (let round = 0; round < 6; round++) {
        for (const entry of allocateFairSlots(buckets, 4, state)) {
          servedCounts.set(
            entry.id,
            (servedCounts.get(entry.id) ?? 0) + entry.slots,
          );
        }
      }

      // 6 rounds * 4 slots = 24 total slots across 6 equal-weight buckets => exact 4 each.
      for (const name of names) {
        expect(servedCounts.get(name)).toBe(4);
      }
    });

    it("honors relative weights across sustained contention without starving weight-1 work", () => {
      const state = createFairShareState(0);
      const buckets: FairShareBucket[] = [
        { id: "interactive", item: "interactive", weight: 3 },
        { id: "bulk", item: "bulk", weight: 1 },
      ];

      const servedCounts = new Map<string, number>();
      for (let round = 0; round < 10; round++) {
        for (const entry of allocateFairSlots(buckets, 4, state)) {
          servedCounts.set(
            entry.id,
            (servedCounts.get(entry.id) ?? 0) + entry.slots,
          );
        }
      }

      expect(servedCounts.get("interactive")).toBe(30);
      expect(servedCounts.get("bulk")).toBe(10);
    });

    it("is work-conserving when high-weight buckets have limited demand", () => {
      const state = createFairShareState(0);
      const buckets: FairShareBucket[] = [
        {
          id: "image.metadata",
          item: "image.metadata",
          weight: 3,
          maxSlots: 2,
        },
        {
          id: "shop.discovery",
          item: "shop.discovery",
          weight: 1,
          maxSlots: 1,
        },
        { id: "bulk.sync", item: "bulk.sync", weight: 1, maxSlots: 10 },
      ];

      const allocation = allocateFairSlots(buckets, 8, state);
      const byId = new Map(allocation.map((entry) => [entry.id, entry.slots]));

      expect(byId.get("image.metadata")).toBe(2);
      expect(byId.get("shop.discovery")).toBe(1);
      expect(byId.get("bulk.sync")).toBe(5);
    });

    it.each([
      { capacity: 1, expectedHigh: 80, expectedLow: 20 },
      { capacity: 2, expectedHigh: 160, expectedLow: 40 },
      { capacity: 4, expectedHigh: 320, expectedLow: 80 },
      { capacity: 8, expectedHigh: 640, expectedLow: 160 },
    ])(
      "never starves low-weight buckets across 100 ticks at capacity $capacity",
      ({ capacity, expectedHigh, expectedLow }) => {
        const state = createFairShareState(0);
        const buckets: FairShareBucket[] = [
          { id: "high", item: "high", weight: 4, maxSlots: 100 },
          { id: "low", item: "low", weight: 1, maxSlots: 100 },
        ];

        const totals = new Map<string, number>();
        for (let tick = 0; tick < 100; tick++) {
          for (const entry of allocateFairSlots(buckets, capacity, state)) {
            totals.set(entry.id, (totals.get(entry.id) ?? 0) + entry.slots);
          }
        }

        expect(totals.get("high")).toBe(expectedHigh);
        expect(totals.get("low")).toBe(expectedLow);
      },
    );
  });

  describe("orderFairTurn and recordFairTurn", () => {
    it("gives immediate class 4:1 share over routine class without starving routine", () => {
      const state = createFairShareState(0);
      const classes: FairShareBucket<"immediate" | "routine">[] = [
        { id: "immediate", item: "immediate", weight: 4 },
        { id: "routine", item: "routine", weight: 1 },
      ];

      const served: string[] = [];
      for (let turn = 0; turn < 10; turn++) {
        const order = orderFairTurn(classes, state);
        const winner = order[0]!;
        served.push(winner.id);
        recordFairTurn(classes, winner.id, state);
      }

      expect(served.filter((id) => id === "immediate")).toHaveLength(8);
      expect(served.filter((id) => id === "routine")).toHaveLength(2);
    });

    it("never drops a bucket when earlier candidates are empty and a fallback runs", () => {
      const state = createFairShareState(0);
      const kinds: FairShareBucket[] = [
        { id: "bankEvent", item: "bankEvent", weight: 1 },
        { id: "purchaseEvent", item: "purchaseEvent", weight: 1 },
        { id: "fields", item: "fields", weight: 1 },
      ];

      // Simulate only bankEvent and fields having work (purchaseEvent always empty).
      const active = new Set(["bankEvent", "fields"]);
      const served: string[] = [];
      for (let turn = 0; turn < 6; turn++) {
        const order = orderFairTurn(kinds, state);
        const picked = order.find((bucket) => active.has(bucket.id))!;
        served.push(picked.id);
        recordFairTurn(kinds, picked.id, state);
      }

      expect(served.filter((id) => id === "bankEvent")).toHaveLength(3);
      expect(served.filter((id) => id === "fields")).toHaveLength(3);
    });
  });
});
