import { garmentSearchTerms } from "@cubby/schemas/garment";
import {
  agreeingProductSwatch,
  nearbyProductColors,
} from "@cubby/schemas/product-color";
import { describe, expect, it } from "vite-plus/test";

import { decideField } from "~/server/ai/policy/field-rules";

import { garmentEvidenceValue, type GarmentPhoto } from "./garment-evidence";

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

describe("garment field evidence", () => {
  it("uses agreeing views for the exact type and requires the selected primary for secondary", () => {
    const photos = [front, back];
    expect(garmentEvidenceValue("garmentType", {}, photos)).toBe(
      "Spaghetti-strap tank",
    );
    expect(garmentEvidenceValue("colorFamily", {}, photos)).toBe("Black");
    expect(garmentEvidenceValue("secondaryColorFamily", {}, photos)).toBeNull();
    expect(
      garmentEvidenceValue(
        "secondaryColorFamily",
        { colorFamily: "Black" },
        photos,
      ),
    ).toBe("White");
    expect(
      garmentEvidenceValue(
        "secondaryColorFamily",
        { colorFamily: "Navy" },
        photos,
      ),
    ).toBeNull();
    expect(
      garmentEvidenceValue(
        "colorFamily",
        { secondaryColorFamily: "Black" },
        photos,
      ),
    ).toBeNull();
  });

  it("rejects repeated frames, difficult light, and conflicting primary colors", () => {
    expect(
      garmentEvidenceValue("colorFamily", {}, [
        front,
        { ...back, sourceHash: front.sourceHash },
      ]),
    ).toBeNull();
    expect(
      garmentEvidenceValue("colorFamily", {}, [
        front,
        {
          ...back,
          observation: { ...back.observation, colorUncertain: true },
        },
      ]),
    ).toBeNull();
    expect(
      garmentEvidenceValue("colorFamily", {}, [
        front,
        {
          ...back,
          observation: { ...back.observation, primary: "Navy" },
        },
      ]),
    ).toBeNull();
    expect(
      garmentEvidenceValue("secondaryColorFamily", { colorFamily: "Black" }, [
        front,
        {
          ...back,
          observation: { ...back.observation, secondary: null },
        },
      ]),
    ).toBeNull();
  });

  it("requires compatible garment identity in both supporting views and the saved facts", () => {
    const dressFront: GarmentPhoto = {
      ...front,
      observation: { ...front.observation, type: "Dress", primary: "Blue" },
    };
    const secondView = (type: GarmentPhoto["observation"]["type"]) => ({
      ...back,
      observation: { ...dressFront.observation, view: "back" as const, type },
    });
    for (const [row, photos] of [
      [{}, [dressFront, secondView("Shirt")]],
      [{}, [dressFront, secondView(null)]],
      [{ garmentType: "Boot" }, [dressFront, secondView("Dress")]],
    ] as const) {
      expect(garmentEvidenceValue("colorFamily", row, photos)).toBeNull();
      expect(
        garmentEvidenceValue(
          "secondaryColorFamily",
          { ...row, colorFamily: "Blue" },
          photos,
        ),
      ).toBeNull();
    }
    expect(
      garmentEvidenceValue("colorFamily", { garmentType: "Dress" }, [
        dressFront,
        secondView("Dress"),
      ]),
    ).toBe("Blue");
  });

  it("treats a literal colorway as a conflict check and still requires two views", () => {
    expect(
      garmentEvidenceValue("colorFamily", { color: "BLACK" }, [front]),
    ).toBeNull();
    expect(
      garmentEvidenceValue("colorFamily", { color: "BLACK" }, [front, back]),
    ).toBe("Black");
    expect(
      garmentEvidenceValue("colorFamily", { color: "Night Garden" }, [front]),
    ).toBeNull();
    expect(
      garmentEvidenceValue("colorFamily", { color: "Navy" }, [front, back]),
    ).toBeNull();
    expect(
      garmentEvidenceValue(
        "secondaryColorFamily",
        { colorFamily: "Black", color: "Black" },
        [front],
      ),
    ).toBeNull();
  });

  it("keeps member assignments, explicit None, and an existing automatic fill", () => {
    const value = garmentEvidenceValue("colorFamily", {}, [front, back]);
    expect(value).toBe("Black");
    const proposal = value
      ? { value, label: value, confidence: 1, runnerUp: null }
      : null;
    const inputs = {
      apply: "auto" as const,
      fillOnly: true,
      current: null,
      currentUndecided: true,
      vetoed: [],
      replaced: [],
      proposal,
    };
    expect(decideField({ ...inputs, personHolds: false }).kind).toBe("write");
    expect(decideField({ ...inputs, personHolds: true }).kind).toBe("keep");
    expect(
      decideField({
        ...inputs,
        personHolds: true,
        current: "Navy",
        currentUndecided: false,
      }).kind,
    ).toBe("keep");
    expect(
      decideField({
        ...inputs,
        personHolds: false,
        current: "Navy",
        currentUndecided: false,
      }).kind,
    ).toBe("keep");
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
