import { describe, expect, it } from "vite-plus/test";

import {
  expectedHarvestFor,
  plantRoutesFor,
  type PlantMaturityDays,
} from "./windows";

const unknownDays: PlantMaturityDays = {
  daysFromSowMin: null,
  daysFromSowMax: null,
  daysFromTransplantMin: null,
  daysFromTransplantMax: null,
};

describe("expected first harvest", () => {
  it("attributes each endpoint to its anchor when they disagree", () => {
    const harvest = expectedHarvestFor({
      key: null,
      plant: {
        daysFromSowMin: 30,
        daysFromSowMax: 70,
        daysFromTransplantMin: 10,
        daysFromTransplantMax: 20,
      },
      sowedOn: "2026-06-01",
      transplantedOn: "2026-06-25",
    });
    expect(harvest).toMatchObject({
      start: "2026-07-05",
      end: "2026-08-10",
      startSource: "transplanting · cultivar packet",
      endSource: "sowing · cultivar packet",
      summary: expect.stringContaining(
        "Earliest from transplanting · cultivar packet. Latest from sowing · cultivar packet",
      ),
    });
  });

  it.each([
    {
      days: { daysFromTransplantMin: 30 },
      start: "2026-07-01",
      end: null,
      label: "From Jul 1",
    },
    {
      days: { daysFromTransplantMax: 30 },
      start: null,
      end: "2026-07-01",
      label: "By Jul 1",
    },
  ])("keeps the single bound $label", ({ days, start, end, label }) => {
    expect(
      expectedHarvestFor({
        key: null,
        plant: { ...unknownDays, ...days },
        sowedOn: null,
        transplantedOn: "2026-06-01",
      }),
    ).toMatchObject({ start, end, summary: expect.stringContaining(label) });
  });

  it("exposes the nursery deduction when using sow days from transplant", () => {
    expect(
      expectedHarvestFor({
        key: null,
        plant: { ...unknownDays, daysFromSowMin: 30 },
        sowedOn: null,
        transplantedOn: "2026-06-01",
      }),
    ).toMatchObject({
      start: "2026-06-17",
      end: null,
      startSource: "transplanting · cultivar packet, less 14 nursery days",
    });
  });

  it("explains why a conflicting latest date was dropped", () => {
    expect(
      expectedHarvestFor({
        key: null,
        plant: {
          ...unknownDays,
          daysFromSowMax: 30,
          daysFromTransplantMin: 20,
        },
        sowedOn: "2026-06-01",
        transplantedOn: "2026-06-25",
      }),
    ).toMatchObject({
      start: "2026-07-15",
      end: null,
      summary: expect.stringContaining(
        "The latest date from sowing · cultivar packet (Jul 1) falls before the earliest date",
      ),
    });
  });
});

describe("plantRoutesFor", () => {
  it("formats start routes in sentence case without raw keys", () => {
    const routes = plantRoutesFor("lettuce", 12);
    expect(routes).toContain("Direct sow:");
    expect(routes).toContain("Start in tray:");
    expect(routes).toContain("Buy starts:");
    expect(routes).not.toMatch(/(?:^|· )(?:direct|tray|indoor|bought):/);
  });
});
