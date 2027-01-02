import { entityFieldByKey } from "@cubby/schemas/entity-fields";
import { describe, expect, it } from "vite-plus/test";

import { decisionCatalogRows } from "./decision-catalog";
import { PURCHASE_IMPORT_EXPENSE_LINE_ROLE_FEATURE } from "./policy/features";
import { fieldDecisionRows } from "./policy/field-decisions";

describe("decisionCatalogRows", () => {
  it("attaches distinct canonical option icons to expense.lineKind, expense.trade, and purchase-line-role", () => {
    const rows = decisionCatalogRows();

    const lineKind = rows.find((row) => row.key === "expense.lineKind");
    expect(lineKind).toBeDefined();
    expect(lineKind?.options).toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "principal" })]),
    );
    const lineKindGlyphs = lineKind?.options.map((option) => option.glyph);
    expect(lineKindGlyphs?.every(Boolean)).toBe(true);
    expect(new Set(lineKindGlyphs).size).toBe(lineKind?.options.length);

    const trade = rows.find((row) => row.key === "expense.trade");
    expect(trade).toBeDefined();
    expect(trade?.options.every((option) => Boolean(option.glyph))).toBe(true);
    expect(
      trade?.options.find((option) => option.value === "electrical")?.glyph,
    ).toBe("electrical");

    const purchaseLineRole = rows.find(
      (row) => row.key === PURCHASE_IMPORT_EXPENSE_LINE_ROLE_FEATURE.feature,
    );
    expect(purchaseLineRole).toBeDefined();
    expect(
      purchaseLineRole?.options.map((option) => ({
        value: option.value,
        glyph: option.glyph,
      })),
    ).toEqual(
      lineKind?.options
        .filter((option) => option.value !== "unclassified")
        .map((option) => ({ value: option.value, glyph: option.glyph })),
    );
  });

  it("attaches canonical field metadata icons to every basis field", () => {
    const rows = decisionCatalogRows().filter(
      (row): row is typeof row & { entity: NonNullable<typeof row.entity> } =>
        row.entity !== null && row.basis.length > 0,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      for (const item of row.basis) {
        expect(item.icon).toBe(entityFieldByKey(row.entity, item.key)?.icon);
      }
    }
  });

  it("keeps automatic edit thresholds out of review and picker prompts", () => {
    const rows = fieldDecisionRows().filter(({ apply }) => apply !== "auto");
    expect(rows.map((row) => row.apply)).toContain("review");
    expect(rows.map((row) => row.apply)).toContain("offer");
    for (const row of rows) {
      expect(row.rules).not.toMatch(/filled automatically/i);
      expect(JSON.stringify(row.prompt.input)).not.toMatch(
        /filled automatically/i,
      );
    }
  });

  it("keeps fieldDecisionRows free of UI icon fields so policy fingerprints stay stable", () => {
    const rows = fieldDecisionRows();
    expect(rows.some((row) => row.basis.length > 0)).toBe(true);
    expect(rows.some((row) => row.options.length > 0)).toBe(true);
    for (const row of rows) {
      for (const item of row.basis) {
        expect("icon" in item).toBe(false);
      }
      for (const option of row.options) {
        expect("glyph" in option).toBe(false);
        expect("color" in option).toBe(false);
        expect("role" in option).toBe(false);
      }
    }
  });
});
