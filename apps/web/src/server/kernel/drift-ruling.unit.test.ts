import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import type { Computed } from "./compute";
import { writes, type DriftPolicy } from "./define";
import { driftPlan } from "./drift-ruling";
import { bindingWrites } from "./registry";
import { fixturePurchase } from "./testing/kernel.fixtures";

const purchase = writes(fixturePurchase, ["orderRef", "amountMinor"], {
  review: { money: ["amountMinor"], ownership: [] },
});
const scope = { kind: "fixture.purchase", key: "SYN-1" };
const PURCHASE_ID = "00000000-0000-4000-8000-000000000001";
const recorded = { orderRef: "SYN-1", amountMinor: 1250 };
/** A read-back that always matches; the approval guard does the real read. */
const readBack: DriftPolicy = { conserved: async () => ({}) };
const proof = {
  fact: { kind: "manualEntry", id: "synthetic-entry" },
  eventKey: "synthetic-event",
  basis: "proven" as const,
};
const snapshot = {
  fact: { kind: "manualEntry", id: "synthetic-cutover" },
  eventKey: "baseline:snapshot:synthetic",
  basis: "baseline" as const,
};

function computed(
  options: {
    amountMinor?: number;
    bindings?: (typeof proof)[];
    drift?: DriftPolicy;
    attachments?: { target: typeof purchase; naturalKey: string; id: string }[];
    disagreements?: string[];
  } = {},
): Computed {
  return fromPartial<Computed>({
    scope,
    reconciler: {
      scope: scope.kind,
      lane: "money",
      writes: [purchase, bindingWrites],
      ...(options.drift ? { drift: options.drift } : {}),
    },
    desired: {
      records: [
        {
          id: PURCHASE_ID,
          shortcode: null,
          target: purchase,
          naturalKey: "SYN-1",
          values: { ...recorded, amountMinor: options.amountMinor ?? 1250 },
          provenance: {},
        },
      ],
      patches: [],
      retired: [],
      merges: [],
      bindings: options.bindings ?? [],
      attachments: options.attachments ?? [],
      disagreements: options.disagreements ?? [],
      gaps: [],
      emits: [],
      changeFollowups: [],
      asks: [],
    },
    owned: [
      {
        target: purchase,
        naturalKey: "SYN-1",
        entityId: PURCHASE_ID,
        minted: true,
        rejected: false,
        stored: recorded,
      },
    ],
    patched: new Map(),
    storedBindings: [snapshot, proof],
    missing: [],
    decisions: [],
  });
}

describe("kept-baseline Drift ruling", () => {
  // The visible derivation drops a proven manual proof the released one keeps.
  const released = computed({ bindings: [proof], drift: readBack });

  it("sends a binding-only proposal to Cubby's drift check", () => {
    const plan = driftPlan(computed({ drift: readBack }), released);
    expect(plan).toMatchObject({ releaseBaseline: false, ruling: "rewrite" });
    expect(plan.diff.bindingsRemove).toEqual([proof]);
    expect(plan.diff.inserts).toEqual([]);
    expect(plan.diff.updates).toEqual([]);
  });

  it("holds it when no proof can approve it", () => {
    expect(
      driftPlan(computed(), computed({ bindings: [proof] })),
    ).toMatchObject({ releaseBaseline: false, ruling: "hold" });
  });

  it("holds a kept-baseline money change even with a read-back", () => {
    const plan = driftPlan(
      computed({ amountMinor: 1300, drift: readBack }),
      released,
    );
    expect(plan).toMatchObject({ releaseBaseline: false, ruling: "hold" });
    expect(plan.diff.updates).toHaveLength(1);
  });

  it("holds when the released view disagrees or a record is attached", () => {
    expect(
      driftPlan(
        computed({ drift: readBack }),
        computed({
          bindings: [proof],
          drift: readBack,
          disagreements: ["synthetic contradiction"],
        }),
      ).ruling,
    ).toBe("hold");
    expect(
      driftPlan(
        computed({
          drift: readBack,
          attachments: [
            {
              target: purchase,
              naturalKey: "SYN-2",
              id: "00000000-0000-4000-8000-000000000002",
            },
          ],
        }),
        released,
      ).ruling,
    ).toBe("hold");
  });

  it("leaves a released money change without a read-back to a member", () => {
    const plan = driftPlan(
      computed({ bindings: [proof] }),
      computed({ amountMinor: 1300, bindings: [proof] }),
    );
    expect(plan).toMatchObject({ releaseBaseline: true, ruling: "hold" });
  });
});
