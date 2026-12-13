import type { ProvenanceFactRow } from "@cubby/schemas/field-explanation";
import { describe, expect, it } from "vite-plus/test";

import {
  contributionOf,
  PASSED_SEGMENT,
  segmentsFromBreakdown,
  segmentsFromQuality,
  type ExplainedCheck,
} from "~/entity/display/quality-segments";
import {
  formatPoints,
  pointsPerCheck,
} from "~/ui/machinery/score-contribution";

import {
  checksForFact,
  factContribution,
  precedenceLayerOf,
  resolvePeeledFact,
  sourcesOf,
} from "./provenance-helpers";

const candidate = (
  id: string,
  layerKey: ProvenanceFactRow["candidates"][number]["layerKey"],
  status: ProvenanceFactRow["candidates"][number]["status"],
  value: string,
  entityRef: ProvenanceFactRow["candidates"][number]["entityRef"] = null,
): ProvenanceFactRow["candidates"][number] => ({
  id,
  layerKey,
  tier: "primary_evidence",
  sourceLabel: `Synthetic ${layerKey}`,
  value,
  status,
  reason: null,
  entityRef,
  evidenceRef: null,
  observedAt: null,
});

const fact: ProvenanceFactRow = {
  id: "category",
  label: "Category",
  effectiveValue: "Synthetic pinned",
  state: "resolved",
  winningLayer: "manual",
  winningTier: "member_override",
  whyField: "categoryId",
  candidates: [
    // Out of rank order on purpose: peeling falls through by layer rank.
    candidate("policy", "policy", "fallback", "Synthetic derived"),
    candidate("parent", "policy", "fallback", "Synthetic inherited", {
      entityKind: "productCategory",
      entityId: "CAT-0000",
    }),
    candidate("bank", "bank", "overridden", "Synthetic settled"),
    candidate("manual", "manual", "won", "Synthetic pinned"),
  ],
};

const check = (
  key: string,
  state: ExplainedCheck["state"],
  overrides: Partial<ExplainedCheck> = {},
): ExplainedCheck => ({
  check: key,
  label: key,
  facet: "identity",
  kind: "missing",
  weight: 1,
  scoreCap: 100,
  state,
  stateLabel: state,
  weightLabel: "Check",
  description: "",
  exceptionReasons: [],
  ...overrides,
});

describe("precedence layers", () => {
  it("ranks a policy that names a parent record as inherited, else derived", () => {
    expect(precedenceLayerOf(fact.candidates[0]!)).toBe("derived");
    expect(precedenceLayerOf(fact.candidates[1]!)).toBe("inherited");
    expect(precedenceLayerOf(fact.candidates[2]!)).toBe("bank");
    expect(precedenceLayerOf(fact.candidates[3]!)).toBe("member");
  });

  it("cascades a peel to the next layer by rank, not candidate order", () => {
    expect(resolvePeeledFact(fact, new Set()).effectiveValue).toBe(
      "Synthetic pinned",
    );
    expect(resolvePeeledFact(fact, new Set(["member"]))).toMatchObject({
      effectiveValue: "Synthetic settled",
      changedByPeel: true,
    });
    expect(
      resolvePeeledFact(fact, new Set(["member", "bank"])).effectiveValue,
    ).toBe("Synthetic inherited");
    expect(
      resolvePeeledFact(fact, new Set(["member", "bank", "inherited"]))
        .effectiveValue,
    ).toBe("Synthetic derived");
    // Peeling a layer that does not decide keeps the winner.
    expect(resolvePeeledFact(fact, new Set(["evidence"])).changedByPeel).toBe(
      false,
    );
  });

  it("lists each source with the facts it supplies and shadows, top layer first", () => {
    const sources = sourcesOf({ facts: [fact], sources: [] });
    expect(sources.map((source) => source.layer)).toEqual([
      "member",
      "bank",
      "inherited",
      "derived",
    ]);
    expect([...sources[0]!.supplies]).toEqual(["category"]);
    expect([...sources[1]!.shadows]).toEqual(["category"]);
  });

  it("credits the peeled winner, and keeps layers and evidence apart", () => {
    const peeled = sourcesOf(
      { facts: [fact], sources: [] },
      new Set(["member"]),
    );
    const byLayer = new Map(peeled.map((source) => [source.layer, source]));
    // With L1 peeled the bank settlement decides, as the fact row shows.
    expect([...byLayer.get("bank")!.supplies]).toEqual(["category"]);
    expect(byLayer.get("member")!.supplies.size).toBe(0);
    expect(byLayer.get("member")!.shadows.size).toBe(0);

    const ref = { entityKind: "expense", entityId: "EXP-0000" } as const;
    const split: ProvenanceFactRow = {
      ...fact,
      candidates: [
        { ...candidate("a", "order", "won", "one", ref), evidenceRef: "ev:a" },
        {
          ...candidate("b", "order", "overridden", "two", ref),
          evidenceRef: "ev:b",
        },
        candidate("c", "bank", "overridden", "three", ref),
      ],
    };
    expect(sourcesOf({ facts: [split], sources: [] })).toHaveLength(3);
  });
});

describe("score contribution grammar", () => {
  const counts = { passed: 2, missing: 1 };

  it("splits 100 evenly across counted checks", () => {
    expect(pointsPerCheck(3)).toBeCloseTo(33.33, 2);
    expect(formatPoints(pointsPerCheck(3))).toBe("33");
    expect(formatPoints(pointsPerCheck(0))).toBe("0");
    expect(formatPoints(100 / 40)).toBe("2.5");
  });

  it("reads +pts, 0/pts, exempt and diagnostics", () => {
    expect(contributionOf(check("a", "satisfied"), counts)).toMatchObject({
      state: "pass",
    });
    expect(contributionOf(check("b", "gap"), counts).state).toBe("gap");
    expect(
      contributionOf(check("c", "gap", { kind: "defect" }), counts).state,
    ).toBe("defect");
    expect(contributionOf(check("d", "excepted"), counts)).toEqual({
      state: "exempt",
      points: pointsPerCheck(3),
    });
    expect(
      contributionOf(check("e", "satisfied", { weight: 0 }), counts),
    ).toEqual({ state: "diagnostic", points: 0 });
  });

  it("maps a fact to its field's checks and sums their points", () => {
    const checks = [
      check("product_category", "gap"),
      check("product_name", "satisfied"),
    ];
    const mapped = checksForFact(fact, checks);
    expect(mapped.map((item) => item.check)).toEqual(["product_category"]);
    expect(factContribution(mapped, counts)).toEqual({
      state: "gap",
      points: pointsPerCheck(3),
    });
    expect(factContribution([], counts)).toBeNull();
  });

  it("draws a record bar from its counts before the explanation loads", () => {
    expect(
      segmentsFromQuality({
        passed: 3,
        gaps: [
          {
            check: "product_orphaned",
            facet: "integrity",
            kind: "defect",
            targetType: "product",
            targetId: "x",
            message: "",
          },
          {
            check: "product_display_image",
            facet: "provenance",
            kind: "missing",
            targetType: "product",
            targetId: "x",
            message: "",
          },
          {
            check: "product_brand",
            facet: "identity",
            kind: "missing",
            targetType: "product",
            targetId: "x",
            message: "",
          },
        ],
        exceptions: [
          {
            check: "product_external_id",
            reason: "not_issued",
            note: "n",
            targetType: "product",
            targetId: "x",
            state: "active",
          },
        ],
      }).map((segment) => [segment.key, segment.state, segment.weight]),
    ).toEqual([
      [PASSED_SEGMENT, "pass", 3],
      // A diagnostic defect shows; a diagnostic missing gap stays out.
      ["product_orphaned", "defect", undefined],
      ["product_brand", "gap", undefined],
      ["product_external_id", "exempt", undefined],
    ]);
    expect(
      segmentsFromBreakdown({
        checks: [
          check("a", "satisfied"),
          check("b", "satisfied", { weight: 0 }),
          check("c", "excepted"),
        ],
      }).map((segment) => segment.state),
    ).toEqual(["pass", "exempt"]);
  });
});
