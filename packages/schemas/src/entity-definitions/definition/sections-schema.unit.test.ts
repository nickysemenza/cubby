import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { buildSectionSchemas } from "./sections-schema";

const schemas = buildSectionSchemas({
  nonEmptyString: (message?: string) => z.string().min(1, message),
  list: <T extends z.ZodType>(item: T) => z.array(item).default([]),
});

describe("sections schema figure restrictions", () => {
  it("accepts figures with renderable outputs in the side column within budget", () => {
    const parsed = schemas.sections.safeParse([
      {
        kind: "figures",
        id: "totals",
        title: "Totals",
        figures: [
          { title: "Count", show: "field:productCount" },
          { title: "Direct", show: "relation:products" },
          { title: "Spend", show: "chart:expenses" },
        ],
      },
    ]);
    expect(parsed.success).toBe(true);
  });

  it.each(["photos", "documents", "timeline", "activity", "view:custom"])(
    "rejects unrenderable figure output %s",
    (show) => {
      const parsed = schemas.sections.safeParse([
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [{ title: "Bad", show }],
        },
      ]);
      expect(parsed.success).toBe(false);
    },
  );

  it.each(["answer", "content", "evidence"] as const)(
    "rejects figures placed in main column weight %s",
    (weight) => {
      const parsed = schemas.sections.safeParse([
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          weight,
          figures: [{ title: "Count", show: "field:productCount" }],
        },
      ]);
      expect(parsed.success).toBe(false);
    },
  );

  it("rejects tab-only or folded figures sections", () => {
    expect(
      schemas.sections.safeParse([
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          tab: "always",
          figures: [{ title: "Count", show: "field:productCount" }],
        },
      ]).success,
    ).toBe(false);
    expect(
      schemas.sections.safeParse([
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          fold: "folded",
          figures: [{ title: "Count", show: "field:productCount" }],
        },
      ]).success,
    ).toBe(false);
  });

  it("enforces the three-figure budget across multiple figures sections on one surface", () => {
    const over = schemas.sections.safeParse([
      {
        kind: "figures",
        id: "totals-a",
        title: "Totals A",
        figures: [
          { title: "A", show: "field:a" },
          { title: "B", show: "field:b" },
        ],
      },
      {
        kind: "figures",
        id: "totals-b",
        title: "Totals B",
        figures: [
          { title: "C", show: "field:c" },
          { title: "D", show: "field:d" },
        ],
      },
    ]);
    expect(over.success).toBe(false);

    const perSurface = schemas.sections.safeParse([
      {
        kind: "figures",
        id: "totals-web",
        title: "Totals",
        surfaces: ["page", "inspector"],
        figures: [
          { title: "A", show: "field:a" },
          { title: "B", show: "field:b" },
          { title: "C", show: "field:c" },
        ],
      },
      {
        kind: "figures",
        id: "totals-native",
        title: "Totals",
        surfaces: ["native"],
        figures: [
          { title: "A", show: "field:a" },
          { title: "B", show: "field:b" },
          { title: "C", show: "field:c" },
        ],
      },
    ]);
    expect(perSurface.success).toBe(true);
  });
});
