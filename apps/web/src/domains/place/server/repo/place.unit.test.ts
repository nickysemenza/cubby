import type { PlaceId } from "@cubby/schemas/identifiers";
import { formatPlaceLocality } from "@cubby/schemas/outing-fields";
import { describe, expect, it } from "vite-plus/test";

import { resolvePlaceInheritanceFromGraph } from "./place";

const PLC_COMPLEX = "00000000-0000-4000-8000-000000000501" as PlaceId;
const PLC_HALL = "00000000-0000-4000-8000-000000000502" as PlaceId;
const PLC_STAGE = "00000000-0000-4000-8000-000000000503" as PlaceId;

describe("formatPlaceLocality", () => {
  it("formats US localities as City, Region", () => {
    expect(
      formatPlaceLocality({
        city: "Portland",
        region: "OR",
        country: "US",
      }),
    ).toBe("Portland, OR");
  });

  it("formats Canadian localities as City, Region", () => {
    expect(
      formatPlaceLocality({
        city: "Montreal",
        region: "QC",
        country: "CA",
      }),
    ).toBe("Montreal, QC");
  });

  it("formats other countries as City, Country", () => {
    expect(
      formatPlaceLocality({
        city: "Tokyo",
        region: "Kanto",
        country: "Japan",
      }),
    ).toBe("Tokyo, Japan");
  });

  it("returns null when all fields are empty", () => {
    expect(
      formatPlaceLocality({ city: null, region: null, country: null }),
    ).toBeNull();
  });
});

describe("resolvePlaceInheritanceFromGraph", () => {
  it("inherits nearest non-null city, region, and country dynamically from ancestors", () => {
    const graph = new Map([
      [
        PLC_COMPLEX,
        {
          id: PLC_COMPLEX,
          shortcode: "PLC-AAA2",
          name: "Harbor Arts Campus",
          kind: "festival_grounds" as const,
          parentPlaceId: null,
          city: "Seattle",
          region: "WA",
          country: "US",
        },
      ],
      [
        PLC_HALL,
        {
          id: PLC_HALL,
          shortcode: "PLC-AAA3",
          name: "North Pavilion",
          kind: "venue" as const,
          parentPlaceId: PLC_COMPLEX,
          city: null,
          region: null,
          country: null,
        },
      ],
      [
        PLC_STAGE,
        {
          id: PLC_STAGE,
          shortcode: "PLC-AAA4",
          name: "East Lawn Stage",
          kind: "other" as const,
          parentPlaceId: PLC_HALL,
          city: null,
          region: null,
          country: null,
        },
      ],
    ]);

    const resolved = resolvePlaceInheritanceFromGraph(graph, PLC_STAGE);
    expect(resolved.parentPlaceName).toBe("North Pavilion");
    expect(resolved.ancestors.map((a) => a.name)).toEqual([
      "Harbor Arts Campus",
      "North Pavilion",
    ]);
    expect(resolved.effectiveCity).toBe("Seattle");
    expect(resolved.effectiveRegion).toBe("WA");
    expect(resolved.effectiveCountry).toBe("US");
    expect(resolved.effectiveLocality).toBe("Seattle, WA");
  });

  it("terminates safely if an unexpected cycle exists in memory", () => {
    const graph = new Map([
      [
        PLC_COMPLEX,
        {
          id: PLC_COMPLEX,
          shortcode: "PLC-BBB2",
          name: "Loop A",
          kind: "venue" as const,
          parentPlaceId: PLC_HALL,
          city: "Austin",
          region: "TX",
          country: "US",
        },
      ],
      [
        PLC_HALL,
        {
          id: PLC_HALL,
          shortcode: "PLC-BBB3",
          name: "Loop B",
          kind: "other" as const,
          parentPlaceId: PLC_COMPLEX,
          city: null,
          region: null,
          country: null,
        },
      ],
    ]);

    const resolved = resolvePlaceInheritanceFromGraph(graph, PLC_HALL);
    expect(resolved.effectiveLocality).toBe("Austin, TX");
    expect(resolved.ancestors).toHaveLength(1);
  });
});
