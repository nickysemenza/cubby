import { describe, expect, it } from "vite-plus/test";

import { buildFieldModelSchemas } from "./entity-definitions/definition/field-model-schema";
import { createSchemaPrimitives } from "./entity-definitions/definition/primitives";
import {
  buildSectionSchemas,
  sectionWhenSchema,
} from "./entity-definitions/definition/sections-schema";
import { evaluateSectionWhen, type SectionWhen } from "./record-page";

const envelopeOf = (value: unknown) => ({
  current: {
    assignment: null,
    controls: { kind: "readonly" as const, reason: "computed" as const },
  },
  result: {
    kind: "live" as const,
    decision: {
      outcome:
        value === null
          ? { kind: "empty" as const, reason: "unset" as const }
          : { kind: "value" as const, value },
      provenance: { kind: "computed" as const },
    },
  },
});

describe("evaluateSectionWhen", () => {
  it("returns true when predicate is null or undefined", () => {
    expect(evaluateSectionWhen(undefined, {})).toBe(true);
    expect(evaluateSectionWhen(null, null)).toBe(true);
  });

  it("evaluates scalar eq, neq, in, and notIn with undefined normalized to null", () => {
    const record = {
      purpose: "purchase_repair",
      status: "completed",
      missingNull: null,
      fields: {
        ownedByViewer: envelopeOf(true),
        purchaseId: envelopeOf(null),
      },
    };
    expect(
      evaluateSectionWhen(
        { path: "purpose", op: "eq", value: "purchase_repair" },
        record,
      ),
    ).toBe(true);
    expect(
      evaluateSectionWhen(
        { path: "ownedByViewer", op: "eq", value: true },
        record,
      ),
    ).toBe(true);
    expect(
      evaluateSectionWhen(
        { path: "purchaseId", op: "neq", value: null },
        record,
      ),
    ).toBe(false);
    expect(
      evaluateSectionWhen({ path: "absentKey", op: "eq", value: null }, record),
    ).toBe(true);
    expect(
      evaluateSectionWhen(
        { path: "absentKey", op: "neq", value: null },
        record,
      ),
    ).toBe(false);
    expect(
      evaluateSectionWhen(
        {
          path: "status",
          op: "notIn",
          values: ["running", "queued"],
        },
        record,
      ),
    ).toBe(true);
    expect(
      evaluateSectionWhen(
        {
          path: "purpose",
          op: "in",
          values: ["purchase_repair", "agent_work"],
        },
        record,
      ),
    ).toBe(true);
  });

  it("evaluates numeric comparisons and returns false for non-numeric or missing values", () => {
    const record = {
      amount: -25,
      fields: { expenseCount: envelopeOf(3) },
    };
    expect(
      evaluateSectionWhen({ path: "expenseCount", op: "gt", value: 0 }, record),
    ).toBe(true);
    expect(
      evaluateSectionWhen(
        { path: "expenseCount", op: "gte", value: 3 },
        record,
      ),
    ).toBe(true);
    expect(
      evaluateSectionWhen({ path: "amount", op: "lt", value: 0 }, record),
    ).toBe(true);
    expect(
      evaluateSectionWhen({ path: "amount", op: "lte", value: -25 }, record),
    ).toBe(true);
    expect(
      evaluateSectionWhen({ path: "missing", op: "gt", value: 0 }, record),
    ).toBe(false);
    expect(
      evaluateSectionWhen(
        { path: "expenseCount", op: "gt", value: 0 },
        { fields: { expenseCount: envelopeOf(null) } },
      ),
    ).toBe(false);
  });

  it("evaluates truthy, falsy, nonEmpty, empty, nested dotted paths, and [n] indexing", () => {
    const record = {
      ingredient: { id: "ING-1", name: "Salt" },
      unitMappings: [{ from: "cup", to: "g" }],
      allocations: [],
      ledgerTransferId: null,
      fields: {
        coverage: envelopeOf({ booking: "recorded" }),
      },
    };
    expect(
      evaluateSectionWhen({ path: "ingredient", op: "truthy" }, record),
    ).toBe(true);
    expect(
      evaluateSectionWhen({ path: "ledgerTransferId", op: "falsy" }, record),
    ).toBe(true);
    expect(
      evaluateSectionWhen({ path: "unitMappings", op: "nonEmpty" }, record),
    ).toBe(true);
    expect(
      evaluateSectionWhen({ path: "allocations", op: "empty" }, record),
    ).toBe(true);
    expect(
      evaluateSectionWhen({ path: "allocations", op: "nonEmpty" }, record),
    ).toBe(false);
    expect(
      evaluateSectionWhen(
        { path: "unitMappings[0].from", op: "eq", value: "cup" },
        record,
      ),
    ).toBe(true);
    expect(
      evaluateSectionWhen(
        { path: "coverage.booking", op: "eq", value: "recorded" },
        record,
      ),
    ).toBe(true);
  });

  it("evaluates composable all, any, and not predicates matching real domain rules", () => {
    const bookingWhen: SectionWhen = {
      any: [
        {
          path: "coverage.booking",
          op: "in",
          values: ["missing", "partial", "not_applicable"],
        },
        {
          all: [
            { path: "coverage.booking", op: "eq", value: "recorded" },
            { path: "ledgerTransferId", op: "falsy" },
          ],
        },
        {
          all: [
            { path: "kind", op: "eq", value: "income" },
            { path: "amount", op: "lt", value: 0 },
            { path: "allocations", op: "empty" },
          ],
        },
      ],
    };

    expect(
      evaluateSectionWhen(bookingWhen, {
        kind: "expense",
        amount: 10,
        allocations: [],
        ledgerTransferId: null,
        fields: { coverage: envelopeOf({ booking: "partial" }) },
      }),
    ).toBe(true);
    expect(
      evaluateSectionWhen(bookingWhen, {
        kind: "expense",
        amount: 10,
        allocations: [],
        ledgerTransferId: "LGT-1",
        fields: { coverage: envelopeOf({ booking: "recorded" }) },
      }),
    ).toBe(false);
    expect(
      evaluateSectionWhen(bookingWhen, {
        kind: "income",
        amount: -12,
        allocations: [],
        ledgerTransferId: null,
        fields: { coverage: envelopeOf({ booking: "complete" }) },
      }),
    ).toBe(true);
    expect(
      evaluateSectionWhen(
        { not: { path: "status", op: "eq", value: "running" } },
        { status: "completed" },
      ),
    ).toBe(true);
  });
});

describe("sections-schema manifest primitives", () => {
  const primitives = createSchemaPrimitives();
  const { sections } = buildSectionSchemas(primitives);

  it("accepts declarative when, report options, and relation.createSeed", () => {
    const parsed = sections.parse([
      {
        kind: "report",
        id: "reconciliation",
        title: "Does it add up?",
        report: "purchase.reconciliation",
        explains: "reconciliation",
        raiseWarnings: true,
        statedChecks: ["paperwork_mismatch"],
        when: { path: "expenseCount", op: "gt", value: 0 },
      },
      {
        kind: "report",
        id: "prices",
        title: "Prices",
        report: "product.prices",
        whenEmpty: "create:price",
        create: {
          entity: "price",
          intent: "capture",
          label: "Add price",
          seed: {
            productId: { from: "id" },
            estimated: { value: false },
          },
        },
      },
      {
        kind: "relation",
        id: "expenses",
        title: "Expenses",
        relation: "expenses",
        filter: { descriptor: "purchaseId" },
        createSeed: {
          vendorId: { from: "vendorId" },
          date: { from: "date" },
          kind: { value: "item" },
        },
      },
    ]);

    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({
      kind: "report",
      raiseWarnings: true,
      statedChecks: ["paperwork_mismatch"],
      when: { path: "expenseCount", op: "gt", value: 0 },
    });
    expect(parsed[1]).toMatchObject({
      kind: "report",
      create: {
        entity: "price",
        intent: "capture",
        label: "Add price",
        seed: { productId: { from: "id" }, estimated: { value: false } },
      },
    });
    expect(parsed[2]).toMatchObject({
      kind: "relation",
      createSeed: {
        vendorId: { from: "vendorId" },
        date: { from: "date" },
        kind: { value: "item" },
      },
    });
  });

  it("rejects workflow sections declaring when and malformed when predicates", () => {
    expect(() =>
      sections.parse([
        {
          kind: "custom",
          id: "work",
          title: "Work",
          weight: "answer",
          workflow: true,
          when: { path: "status", op: "eq", value: "running" },
          draws: ["view:work"],
        },
      ]),
    ).toThrow(/workflow cannot declare when/u);

    expect(
      sectionWhenSchema.safeParse({ path: "bad..path", op: "truthy" }).success,
    ).toBe(false);
    expect(sectionWhenSchema.safeParse({ all: [] }).success).toBe(false);
    expect(
      sectionWhenSchema.safeParse({ path: "status", op: "in", values: [] })
        .success,
    ).toBe(false);
  });
});

describe("FieldDisplay.cell schema", () => {
  const { entityFieldDisplayMetadataSchema: fieldDisplay } =
    buildFieldModelSchemas(createSchemaPrimitives());

  it("accepts each declarative cell kind and keeps cell optional", () => {
    expect(fieldDisplay.parse({}).cell).toBeUndefined();

    const cases = [
      { kind: "money", signed: true, tooltipPath: "costTotalLabel" },
      { kind: "badge", tone: "warning" },
      { kind: "chips", limit: 3 },
      { kind: "entityRef", entity: "product", thumbnail: true, limit: 2 },
      { kind: "count", noun: "serving", denominatorPath: "sourceRecipeCount" },
      { kind: "date", relative: true },
      { kind: "code" },
    ] as const;

    for (const cell of cases) {
      const parsed = fieldDisplay.parse({
        list: true,
        cell,
      });
      expect(parsed.cell).toEqual(cell);
    }

    expect(
      fieldDisplay.safeParse({
        list: true,
        cell: { kind: "unknown" },
      }).success,
    ).toBe(false);

    // Extra keys rejected by strictObject
    expect(
      fieldDisplay.safeParse({
        list: true,
        cell: { kind: "code", extra: true },
      }).success,
    ).toBe(false);
  });
});
