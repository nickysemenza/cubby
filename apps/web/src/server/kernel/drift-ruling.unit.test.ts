import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import type { Computed } from "./compute";
import { writes, type DriftPolicy } from "./define";
import { currentDriftPlan, proofHolds } from "./drift-proposals";
import { driftPlan, driftProof } from "./drift-ruling";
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

describe("conserved first allocation over an empty baseline", () => {
  const emptyBaseline = {
    fact: { kind: "manualEntry", id: "synthetic-empty-cutover" },
    eventKey: `baseline:empty:${scope.kind}:SYN-1`,
    basis: "baseline" as const,
  };
  /** The reconciler's read-back proves every booking; the ruling decides which reach it. */
  const firstAllocation: DriftPolicy = {
    conservesFirstAllocation: async () => ({ settled: "1250" }),
  };

  function booking(
    options: {
      baseline?: typeof snapshot;
      owned?: number;
      drift?: DriftPolicy;
      disagreements?: string[];
      asks?: number;
      retired?: boolean;
    } = {},
  ): Computed {
    return fromPartial<Computed>({
      scope,
      reconciler: {
        scope: scope.kind,
        lane: "money",
        writes: [purchase, bindingWrites],
        drift: options.drift ?? firstAllocation,
      },
      desired: {
        records: [
          {
            id: PURCHASE_ID,
            shortcode: null,
            target: purchase,
            naturalKey: "SYN-1",
            values: recorded,
            provenance: {},
          },
        ],
        patches: [],
        retired: options.retired
          ? [{ target: purchase, naturalKey: "SYN-OLD", disposition: "remove" }]
          : [],
        merges: [],
        bindings: [proof],
        attachments: [],
        disagreements: options.disagreements ?? [],
        gaps: [],
        emits: [],
        changeFollowups: [],
        asks: [],
      },
      owned: [
        ...(options.owned === undefined
          ? []
          : [
              {
                target: purchase,
                naturalKey: "SYN-1",
                entityId: PURCHASE_ID,
                minted: true,
                rejected: false,
                stored: { ...recorded, amountMinor: options.owned },
              },
            ]),
        ...(options.retired
          ? [
              {
                target: purchase,
                naturalKey: "SYN-OLD",
                entityId: "00000000-0000-4000-8000-000000000003",
                minted: true,
                rejected: false,
                stored: { orderRef: "SYN-OLD", amountMinor: 1250 },
              },
            ]
          : []),
      ],
      patched: new Map(),
      storedBindings: [options.baseline ?? emptyBaseline],
      missing: Array.from({ length: options.asks ?? 0 }, (_, index) => ({
        inputHash: `synthetic-ask-${index}`,
        fill: false,
      })),
      decisions: [],
    });
  }

  it("sends the first booking to Cubby's check on its own proof", () => {
    const plan = driftPlan(booking(), booking());
    expect(plan).toMatchObject({ releaseBaseline: true, ruling: "rewrite" });
    expect(plan.diff.bindingsRemove).toEqual([emptyBaseline]);
    expect(driftProof(plan.computed, plan.diff)).toEqual({
      kind: "firstAllocation",
      rows: [{ table: purchase.name, id: PURCHASE_ID, values: recorded }],
    });
  });

  it("prefers it to a rewrite read-back that sees no money before the booking", () => {
    const both = { ...readBack, ...firstAllocation };
    const plan = driftPlan(booking({ drift: both }), booking({ drift: both }));
    expect(driftProof(plan.computed, plan.diff)?.kind).toBe("firstAllocation");
  });

  it("holds when the proposed rows do not settle the charge exactly", async () => {
    const unproven: DriftPolicy = {
      conservesFirstAllocation: async () => null,
    };
    const plan = driftPlan(
      booking({ drift: unproven }),
      booking({ drift: unproven }),
    );
    expect(plan.ruling).toBe("rewrite");
    const proof = driftProof(plan.computed, plan.diff)!;
    const tx = fromPartial<Parameters<typeof proofHolds>[0]>({});
    await expect(proofHolds(tx, plan.computed, proof)).resolves.toEqual({
      holds: false,
    });
    await expect(currentDriftPlan(tx, plan)).resolves.toMatchObject({
      ruling: "hold",
    });
    await expect(
      proofHolds(tx, booking(), driftProof(plan.computed, plan.diff)!),
    ).resolves.toEqual({ holds: true, readBack: { settled: "1250" } });
  });

  it("holds a booking whose scope kept accepted history", () => {
    const plan = driftPlan(
      booking({ baseline: snapshot }),
      booking({ baseline: snapshot }),
    );
    expect(plan.ruling).toBe("hold");
    const both = { ...readBack, ...firstAllocation };
    const withReadBack = booking({ baseline: snapshot, drift: both });
    const rewrite = driftPlan(withReadBack, withReadBack);
    // The rewrite read-back refuses a new Purchase at approval.
    expect(driftProof(rewrite.computed, rewrite.diff)?.kind).toBe("conserved");
  });

  it("holds a change to a Purchase the scope already owns", () => {
    const plan = driftPlan(booking({ owned: 900 }), booking({ owned: 900 }));
    expect(plan.diff.updates).toHaveLength(1);
    expect(plan.ruling).toBe("hold");
  });

  it("holds a booking that also removes a record the scope owns", () => {
    const plan = driftPlan(
      booking({ retired: true }),
      booking({ retired: true }),
    );
    expect(plan.diff.removals).toHaveLength(1);
    expect(plan.ruling).toBe("hold");
  });

  it("leaves a disagreement or an ask to its own ruling", () => {
    expect(
      driftPlan(
        booking({ disagreements: ["synthetic contradiction"] }),
        booking({ disagreements: ["synthetic contradiction"] }),
      ).ruling,
    ).toBe("disagreement");
    expect(driftPlan(booking({ asks: 1 }), booking({ asks: 1 })).ruling).toBe(
      "hold",
    );
  });
});
