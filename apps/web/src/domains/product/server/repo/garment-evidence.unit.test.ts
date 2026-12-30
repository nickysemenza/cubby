import { garmentSearchTerms } from "@cubby/schemas/garment";
import {
  agreeingProductSwatch,
  nearbyProductColors,
} from "@cubby/schemas/product-color";
import { describe, expect, it } from "vite-plus/test";

import { decideField } from "~/server/ai/policy/field-rules";

import {
  corroboratedGarmentColor,
  garmentEvidenceValue,
  type GarmentPhoto,
} from "./garment-evidence";

const front: GarmentPhoto = {
  analysisId: "front-analysis",
  sourceHash: "front",
  cutout: null,
  observation: {
    view: "front",
    type: "Spaghetti-strap tank",
    primary: "Black",
    secondary: "White",
    colorUncertain: false,
  },
};
const back: GarmentPhoto = {
  ...front,
  analysisId: "back-analysis",
  sourceHash: "back",
  observation: { ...front.observation, view: "back" },
};

describe("garment photo evidence", () => {
  const primary = (
    photos: readonly GarmentPhoto[],
    row: Readonly<Record<string, unknown>> = {},
  ) => corroboratedGarmentColor(row, photos)?.primary ?? null;
  const seen = (
    photo: GarmentPhoto,
    observation: Partial<GarmentPhoto["observation"]>,
  ): GarmentPhoto => ({
    ...photo,
    observation: { ...photo.observation, ...observation },
  });

  it("uses agreeing views for the exact type and color", () => {
    expect(garmentEvidenceValue({}, [front, back])).toBe(
      "Spaghetti-strap tank",
    );
    expect(primary([front, back])).toBe("Black");
  });

  it("rejects repeated frames, difficult light, and conflicting primary colors", () => {
    for (const second of [
      { ...back, sourceHash: front.sourceHash },
      seen(back, { colorUncertain: true }),
      seen(back, { primary: "Navy" }),
    ])
      expect(primary([front, second])).toBeNull();
  });

  it("rejects color when two views disagree about the garment", () => {
    const dressFront = seen(front, { type: "Dress", primary: "Blue" });
    const dressBack = seen(dressFront, { view: "back" });
    const second = (type: GarmentPhoto["observation"]["type"]) => ({
      ...seen(dressBack, { type }),
      sourceHash: "back",
    });
    expect(primary([dressFront, second("Shirt")])).toBeNull();
    expect(primary([dressFront, second(null)])).toBeNull();
    expect(
      primary([dressFront, second("Dress")], { garmentType: "Boot" }),
    ).toBeNull();
    expect(
      primary([dressFront, second("Dress")], { garmentType: "Dress" }),
    ).toBe("Blue");
  });

  it("treats a literal colorway as a conflict check and still requires two views", () => {
    expect(primary([front], { color: "BLACK" })).toBeNull();
    expect(primary([front, back], { color: "BLACK" })).toBe("Black");
    expect(primary([front, back], { color: "Navy" })).toBeNull();
  });

  it("keeps member assignments, explicit None, and an existing automatic fill", () => {
    const value = garmentEvidenceValue({}, [front, back]);
    const proposal = value
      ? { value, label: value, confidence: 1, runnerUp: null }
      : null;
    const inputs = {
      apply: "auto" as const,
      fillOnly: true,
      personHolds: false,
      current: null,
      currentUndecided: true,
      vetoed: [],
      replaced: [],
      proposal,
    };
    const kept = { current: "Dress", currentUndecided: false };
    expect(decideField(inputs).kind).toBe("write");
    expect(decideField({ ...inputs, personHolds: true }).kind).toBe("keep");
    expect(decideField({ ...inputs, personHolds: true, ...kept }).kind).toBe(
      "keep",
    );
    expect(decideField({ ...inputs, ...kept }).kind).toBe("keep");
  });
});

describe("garment display and search vocabulary", () => {
  it("only uses a measured shade when it agrees with the effective family", () => {
    expect(agreeingProductSwatch("Navy", "#22395f")).toBe("#22395F");
    expect(agreeingProductSwatch("Black", "#22395f")).toBe(
      agreeingProductSwatch("Black", null),
    );
    expect(agreeingProductSwatch(null, "#22395f")).toBeNull();
  });

  it("exposes broader garment terms and separate nearby families", () => {
    expect(garmentSearchTerms("Spaghetti-strap tank")).toEqual(
      expect.arrayContaining(["tank", "shirt", "top"]),
    );
    expect(garmentSearchTerms("Flip-flop")).toEqual(
      expect.arrayContaining(["sandal", "shoe"]),
    );
    expect(garmentSearchTerms(null)).toEqual([]);
    expect(nearbyProductColors("Black")).toContain("Navy");
    expect(nearbyProductColors("Black")).not.toContain("Black");
  });
});
