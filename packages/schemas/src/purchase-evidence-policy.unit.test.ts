import { describe, expect, it } from "vite-plus/test";
import purchaseDefinition from "./entity-definitions/12-purchase.entity";
import financialTransactionDefinition from "./entity-definitions/14-financialTransaction.entity";
import { fields as generatedTransactionFields } from "./generated/entity-metadata-fields.financialTransaction.gen";
import { fields as generatedPurchaseFields } from "./generated/entity-metadata-fields.purchase.gen";
import {
  evidenceCoverageOptionMeta,
  evidenceCoverageOptionsFor,
  financialTransactionCoverage,
  purchaseEvidenceCoverage,
} from "./purchase-evidence-policy";

const COVERAGE_KEYS = [
  "bookingCoverage",
  "documentCoverage",
  "itemizationCoverage",
  "productsCoverage",
] as const;

type CoverageField = {
  key: string;
  provenance?: { kind: string; sources: readonly { label?: string }[] } | null;
  control?: {
    kind: string;
    options?: readonly {
      value: string;
      label: string;
      color?: string;
      glyph?: string;
    }[];
  } | null;
  display?: {
    columnGroup?: string | null;
    columnLabel?: string | null;
    optionRole?: string | null;
    optionColor?: string | null;
  } | null;
  validation?: {
    read: { safeParse: (value: unknown) => { success: boolean } } | null;
    create: unknown;
    update: unknown;
  };
};

const coverageFieldsOf = (definition: {
  model?: { fields: readonly unknown[] };
}) => {
  const fields = (definition.model?.fields ?? []) as CoverageField[];
  return fields.filter((field) =>
    (COVERAGE_KEYS as readonly string[]).includes(field.key),
  );
};

describe("shared purchase and transaction evidence coverage presentation", () => {
  it("declares the four coverage fields in canonical order with shared display metadata", () => {
    const purchaseFields = coverageFieldsOf(purchaseDefinition);
    const txFields = coverageFieldsOf(financialTransactionDefinition);

    expect(purchaseFields.map((field) => field.key)).toEqual([
      ...COVERAGE_KEYS,
    ]);
    expect(txFields.map((field) => field.key)).toEqual([...COVERAGE_KEYS]);

    expect(purchaseFields.map((field) => field.display?.columnLabel)).toEqual([
      "Booked",
      "Documented",
      "Itemized",
      "Product links",
    ]);
    expect(txFields.map((field) => field.display?.columnLabel)).toEqual([
      "Booked",
      "Documented",
      "Itemized",
      "Products",
    ]);

    for (const field of [...purchaseFields, ...txFields]) {
      expect(field.display?.columnGroup).toBe("Evidence");
      expect(field.display?.optionRole).toBe("status");
      expect(field.display?.optionColor).toBe("neutral-status");
      expect(field.provenance).toEqual({
        kind: "derived",
        sources: [{ label: "Source evidence and booked expenses" }],
      });
      expect(field.validation?.create).toBeNull();
      expect(field.validation?.update).toBeNull();
    }
  });

  it("derives select options strictly from each owner's allowed values with shared labels, colors, and glyphs", () => {
    const purchaseByKey = new Map(
      coverageFieldsOf(purchaseDefinition).map((field) => [field.key, field]),
    );
    const txByKey = new Map(
      coverageFieldsOf(financialTransactionDefinition).map((field) => [
        field.key,
        field,
      ]),
    );

    expect(purchaseByKey.get("bookingCoverage")?.control?.options).toEqual([
      evidenceCoverageOptionMeta.missing,
      evidenceCoverageOptionMeta.partial,
      evidenceCoverageOptionMeta.recorded,
    ]);
    expect(purchaseByKey.get("documentCoverage")?.control?.options).toEqual([
      evidenceCoverageOptionMeta.missing,
      evidenceCoverageOptionMeta.present,
      evidenceCoverageOptionMeta.not_expected,
      evidenceCoverageOptionMeta.unknown,
    ]);
    expect(purchaseByKey.get("itemizationCoverage")?.control?.options).toEqual([
      evidenceCoverageOptionMeta.missing,
      evidenceCoverageOptionMeta.present,
      evidenceCoverageOptionMeta.not_expected,
      evidenceCoverageOptionMeta.unknown,
    ]);
    expect(purchaseByKey.get("productsCoverage")?.control?.options).toEqual([
      evidenceCoverageOptionMeta.missing,
      evidenceCoverageOptionMeta.partial,
      evidenceCoverageOptionMeta.present,
      evidenceCoverageOptionMeta.not_expected,
      evidenceCoverageOptionMeta.unknown,
    ]);

    expect(txByKey.get("bookingCoverage")?.control?.options).toEqual([
      evidenceCoverageOptionMeta.missing,
      evidenceCoverageOptionMeta.partial,
      evidenceCoverageOptionMeta.recorded,
      evidenceCoverageOptionMeta.not_applicable,
      evidenceCoverageOptionMeta.unclassified,
    ]);
    expect(txByKey.get("documentCoverage")?.control?.options).toEqual(
      evidenceCoverageOptionsFor(financialTransactionCoverage.shape.document),
    );
    expect(txByKey.get("itemizationCoverage")?.control?.options).toEqual(
      evidenceCoverageOptionsFor(
        financialTransactionCoverage.shape.itemization,
      ),
    );
    expect(txByKey.get("productsCoverage")?.control?.options).toEqual(
      evidenceCoverageOptionsFor(financialTransactionCoverage.shape.products),
    );

    expect(evidenceCoverageOptionMeta.unknown.glyph).toBe("unknown");
    expect(evidenceCoverageOptionMeta.unclassified.glyph).toBe("unknown");
    expect(evidenceCoverageOptionMeta.missing.color).toBe("destructive");
    expect(evidenceCoverageOptionMeta.partial.color).toBe("warning");
    expect(evidenceCoverageOptionMeta.recorded.color).toBe("positive");
    expect(evidenceCoverageOptionMeta.present.color).toBe("positive");
  });

  it("keeps Purchase validators narrow and rejects transaction-only states", () => {
    const purchaseByKey = new Map(
      coverageFieldsOf(purchaseDefinition).map((field) => [field.key, field]),
    );
    const txByKey = new Map(
      coverageFieldsOf(financialTransactionDefinition).map((field) => [
        field.key,
        field,
      ]),
    );

    const purchaseBooking =
      purchaseByKey.get("bookingCoverage")?.validation?.read;
    const txBooking = txByKey.get("bookingCoverage")?.validation?.read;
    expect(purchaseBooking?.safeParse("not_applicable").success).toBe(false);
    expect(purchaseBooking?.safeParse("unclassified").success).toBe(false);
    expect(purchaseBooking?.safeParse("recorded").success).toBe(true);
    expect(txBooking?.safeParse("not_applicable").success).toBe(true);
    expect(txBooking?.safeParse("unclassified").success).toBe(true);

    const purchaseDoc = purchaseByKey.get("documentCoverage")?.validation?.read;
    const purchaseItemization = purchaseByKey.get("itemizationCoverage")
      ?.validation?.read;
    const txDoc = txByKey.get("documentCoverage")?.validation?.read;
    const txItemization = txByKey.get("itemizationCoverage")?.validation?.read;

    expect(purchaseDoc?.safeParse("partial").success).toBe(false);
    expect(purchaseItemization?.safeParse("partial").success).toBe(false);
    expect(txDoc?.safeParse("partial").success).toBe(true);
    expect(txItemization?.safeParse("partial").success).toBe(true);

    expect(
      purchaseEvidenceCoverage.safeParse({
        expectation: "required",
        booking: "not_applicable",
        document: "missing",
        itemization: "missing",
        products: "missing",
      }).success,
    ).toBe(false);
  });

  it("matches generated field order, column labels, option values, labels, colors, and glyphs", () => {
    const compareGenerated = (
      definition: { model?: { fields: readonly unknown[] } },
      generated: {
        readonly fields: readonly {
          readonly key: string;
          readonly display?: {
            readonly columnGroup?: string | null;
            readonly columnLabel?: string | null;
          };
          readonly control?: {
            readonly options?:
              | readonly {
                  readonly value: string;
                  readonly label: string;
                  readonly color?: string | null;
                  readonly glyph?: string | null;
                }[]
              | null;
          } | null;
        }[];
      },
    ) => {
      const declared = coverageFieldsOf(definition);
      const genCoverage = generated.fields.filter((field) =>
        (COVERAGE_KEYS as readonly string[]).includes(field.key),
      );
      expect(declared.map((f) => f.key)).toEqual(genCoverage.map((f) => f.key));
      for (let i = 0; i < declared.length; i += 1) {
        const d = declared[i]!;
        const g = genCoverage[i]!;
        expect(d.display?.columnGroup).toBe(g.display?.columnGroup);
        expect(d.display?.columnLabel).toBe(g.display?.columnLabel);
        const dOpts = d.control?.options ?? [];
        const gOpts = g.control?.options ?? [];
        expect(dOpts.map((o) => o.value)).toEqual(gOpts.map((o) => o.value));
        expect(dOpts.map((o) => o.label)).toEqual(gOpts.map((o) => o.label));
        expect(dOpts.map((o) => `var(--${o.color})`)).toEqual(
          gOpts.map((o) => o.color),
        );
        const declaredGlyphs = dOpts
          .filter((opt) => opt.glyph !== undefined)
          .map((opt) => [opt.value, opt.glyph]);
        const generatedGlyphs = declaredGlyphs.map(([value]) => [
          value,
          gOpts.find((o) => o.value === value)?.glyph,
        ]);
        expect(generatedGlyphs).toEqual(declaredGlyphs);
      }
    };

    compareGenerated(purchaseDefinition, generatedPurchaseFields);
    compareGenerated(
      financialTransactionDefinition,
      generatedTransactionFields,
    );
  });
});
