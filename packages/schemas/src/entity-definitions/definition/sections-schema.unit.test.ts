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

describe("sections schema workflow and exclusions", () => {
  const workflow = {
    kind: "custom",
    id: "work",
    title: "Work",
    workflow: true,
    draws: ["view:work"],
  };

  it("rejects a workflow in the side column, where its full view is a second place", () => {
    const parsed = schemas.sections.safeParse([
      { ...workflow, weight: "reference" },
    ]);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toMatch(/side column/u);
  });

  it.each([
    { weight: "answer" },
    { weight: "evidence" },
    { weight: "reference", tab: "always" },
  ])("accepts a workflow with one place: %o", (place) => {
    expect(
      schemas.sections.safeParse([{ ...workflow, ...place }]).success,
    ).toBe(true);
  });

  it("wants a surface and a reason for every output left out", () => {
    const entry = {
      output: "report:run.changes",
      surfaces: ["native"],
      reason: "Read on the web",
    };
    expect(schemas.leftOut.safeParse([entry]).success).toBe(true);
    expect(
      schemas.leftOut.safeParse([{ ...entry, surfaces: [] }]).success,
    ).toBe(false);
    expect(schemas.leftOut.safeParse([{ ...entry, reason: "" }]).success).toBe(
      false,
    );
  });
});
