import { describe, expect, it } from "vite-plus/test";

import {
  activeSizeScaleChip,
  applySizeScaleChip,
  combineLegacySize,
  compareSizeLabels,
  decodeSizeFacetValue,
  encodeSizeFacetValue,
  isApparelShoeSizeText,
  parseSizeSortKey,
} from "./size";

describe("size helpers", () => {
  describe("combineLegacySize", () => {
    it("combines region systems with bare sizes and preserves explicit alpha scales", () => {
      expect(combineLegacySize("38", "IT")).toBe("IT 38");
      expect(combineLegacySize("6", "UK")).toBe("UK 6");
      expect(combineLegacySize("XS", "US")).toBe("US XS");
      expect(combineLegacySize("34", "FR")).toBe("FR 34");
      expect(combineLegacySize("38", "eur")).toBe("EU 38");
      expect(combineLegacySize("7.5", "USA")).toBe("US 7.5");
    });

    it("skips classification hints so it never creates Alpha M or waist 32x30", () => {
      expect(combineLegacySize("M", "Alpha")).toBe("M");
      expect(combineLegacySize("M", "letter")).toBe("M");
      expect(combineLegacySize("32x30", "waist")).toBe("32x30");
      expect(combineLegacySize("8", "numeric")).toBe("8");
    });

    it("avoids duplicating existing prefixes, gender-qualified scales, or unknown scales", () => {
      expect(combineLegacySize("EU 41", "EU")).toBe("EU 41");
      expect(combineLegacySize("EUR 38", "EU")).toBe("EUR 38");
      expect(combineLegacySize("38 IT", "IT")).toBe("38 IT");
      expect(combineLegacySize("US 7.5", "USA")).toBe("US 7.5");
      expect(combineLegacySize("US W 8", "US")).toBe("US W 8");
      expect(combineLegacySize("8 US W", "US W")).toBe("8 US W");
      expect(combineLegacySize("KR 250", "KR")).toBe("KR 250");
      expect(combineLegacySize("250", "KR")).toBe("KR 250");
    });

    it("preserves system-only values and nulls blank inputs", () => {
      expect(combineLegacySize(null, "IT")).toBe("IT");
      expect(combineLegacySize("", "  ")).toBeNull();
      expect(combineLegacySize("7.5 M", null)).toBe("7.5 M");
    });
  });

  describe("scale chips", () => {
    it("detects and swaps leading scales without losing widths, fractions, or clothing M", () => {
      expect(activeSizeScaleChip("US 7.5 M")).toBe("US");
      expect(activeSizeScaleChip("US W 7½")).toBe("US W");
      expect(activeSizeScaleChip("US M 9.5")).toBe("US M");
      expect(activeSizeScaleChip("US M ")).toBe("US M");
      expect(activeSizeScaleChip("US M")).toBe("US");
      expect(activeSizeScaleChip("M")).toBeNull();

      expect(applySizeScaleChip("7.5 M", "US W")).toBe("US W 7.5 M");
      expect(applySizeScaleChip("US 7.5 M", "IT")).toBe("IT 7.5 M");
      expect(applySizeScaleChip("US W 7½", "US W")).toBe("7½");
      expect(applySizeScaleChip("", "EU")).toBe("EU ");
      // Clothing size M: applying US -> "US M", switching to IT -> "IT M", toggling US -> "M".
      expect(applySizeScaleChip("M", "US")).toBe("US M");
      expect(applySizeScaleChip("US M", "IT")).toBe("IT M");
      expect(applySizeScaleChip("US M", "US")).toBe("M");
      // Empty-field chip tap ("US M ") still swaps/toggles cleanly.
      expect(applySizeScaleChip("", "US M")).toBe("US M ");
      expect(applySizeScaleChip("US M ", "US W")).toBe("US W ");
      expect(applySizeScaleChip("US M ", "US M")).toBe("");
    });
  });

  describe("exact facet encoding", () => {
    it("prevents literal sentinels from colliding with encoded size values", () => {
      const encoded = encodeSizeFacetValue("@unknown");
      expect(encoded).toBe("size:@unknown");
      expect(decodeSizeFacetValue("@unknown")).toBeNull();
      expect(decodeSizeFacetValue(encoded!)).toBe("@unknown");
      expect(encodeSizeFacetValue("  US   7.5 ")).toBe("size:us 7.5");
    });
  });

  describe("sorting and apparel guards", () => {
    it("recognizes shoe widths and scaled ranges as apparel sizes", () => {
      expect(isApparelShoeSizeText("7.5 M")).toBe(true);
      expect(isApparelShoeSizeText("EU 38/39")).toBe(true);
      expect(isApparelShoeSizeText("M 9.5 / W 10.5")).toBe(true);
      expect(isApparelShoeSizeText("38 IT")).toBe(true);
      expect(isApparelShoeSizeText("2 m")).toBe(false);
      expect(isApparelShoeSizeText("1 in x 55 yd")).toBe(false);
      expect(isApparelShoeSizeText("US 10 ft cord")).toBe(false);
      expect(isApparelShoeSizeText("DE 12 mm socket")).toBe(false);
      expect(isApparelShoeSizeText("EU 24 cm skillet")).toBe(false);
      expect(isApparelShoeSizeText("AU 50 ml bottle")).toBe(false);
    });

    it("sorts sizes naturally within each scale without converting across scales", () => {
      expect(
        ["Size 10.5", "Size 9.5", "7.5 M", "7½"].sort(compareSizeLabels),
      ).toEqual(["7.5 M", "7½", "Size 9.5", "Size 10.5"]);

      expect(["US 8", "US 7 1/2", "US 7"].sort(compareSizeLabels)).toEqual([
        "US 7",
        "US 7 1/2",
        "US 8",
      ]);

      expect(
        ["W11.5", "W10", "W9", "W10.5", "W11"].sort(compareSizeLabels),
      ).toEqual(["W9", "W10", "W10.5", "W11", "W11.5"]);

      expect(["M9.5", "M8", "M10"].sort(compareSizeLabels)).toEqual([
        "M8",
        "M9.5",
        "M10",
      ]);

      expect(
        ["L", "XS", "M", "S", "XL", "XXS"].sort(compareSizeLabels),
      ).toEqual(["XXS", "XS", "S", "M", "L", "XL"]);

      expect(
        ["IT 39", "IT 37.5", "IT 38", "38 IT"].sort(compareSizeLabels),
      ).toEqual(["IT 37.5", "38 IT", "IT 38", "IT 39"]);

      expect(parseSizeSortKey("US 8")?.group).toBe("us");
      expect(parseSizeSortKey("UK 8")?.group).toBe("uk");
      expect(parseSizeSortKey("US W 8")?.group).toBe("us w");
    });
  });
});
