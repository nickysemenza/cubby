import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  projectSelection,
  readSelection,
  rowSelection,
  selectionReadFields,
  selectRow,
} from "./entity-field-selection";

describe("paged row selection", () => {
  const row = z.object({
    id: z.string(),
    label: z.string(),
    owner: z.object({
      id: z.string(),
      tags: z.array(z.object({ key: z.string() })),
    }),
    lines: z.array(z.object({ amount: z.number() })),
    logo: z.string().nullable(),
  });
  const value = {
    id: "SUG-4K7M",
    label: "Synthetic row",
    owner: { id: "LPY-4K7M", tags: [{ key: "synthetic" }] },
    lines: [{ amount: 12.5 }],
    logo: "https://example.com/logo.png",
  };

  it("selects dot paths beside the id and refuses unknown fields", () => {
    const selected = rowSelection("test.list", row, {
      fields: ["owner.tags.key"],
    });
    if (!selected) throw new Error("Expected a field selection");
    expect(selectRow(value, row, selected)).toEqual({
      id: "SUG-4K7M",
      owner: { tags: [{ key: "synthetic" }] },
    });
    expect(() => rowSelection("test.list", row, { fields: ["lable"] })).toThrow(
      'Unknown test.list field "lable"; expected one of label',
    );
  });

  it("preserves null elements in explicitly selected arrays", () => {
    const schema = z.object({
      lines: z.array(z.object({ amount: z.number().optional() }).nullable()),
    });
    const selected = rowSelection("test.list", schema, {
      fields: ["lines.amount"],
    });
    if (!selected) throw new Error("Expected a field selection");
    expect(
      selectRow({ lines: [null, { amount: 12 }, {}] }, schema, selected),
    ).toEqual({
      lines: [null, { amount: 12 }, {}],
    });
  });

  it("preserves shortcode arrays and native dates in compact rows", () => {
    const schema = z.object({
      cluster: z.object({ sample: z.array(z.string()) }),
      updatedAt: z.date(),
    });
    const selected = rowSelection("test.list", schema, {});
    if (!selected) throw new Error("Expected compact row selection");
    const value = {
      cluster: { sample: ["PRD-000200"] },
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    expect(selectRow(value, schema, selected)).toEqual(value);
  });
});

const locationType = {
  current: {
    assignment: { kind: "value", value: "room", ownership: { kind: "record" } },
    controls: {
      kind: "editable",
      canSetNone: false,
      canConfirm: false,
      reset: { kind: "unavailable" },
    },
  },
  result: {
    kind: "live",
    decision: {
      outcome: { kind: "value", value: "room" },
      provenance: { kind: "own", ownership: { kind: "record" } },
    },
  },
};

describe("canonical governed-field selection", () => {
  it("loads a canonical governed key through its flat repository key and validates its complete envelope", () => {
    const selection = readSelection({
      action: "list",
      entity: "location",
      fields: ["fields.type"],
    });
    if (!selection) throw new Error("Expected explicit selection");
    expect(selectionReadFields("location", "list", selection)).toEqual([
      "type",
    ]);
    const result = {
      action: "list",
      entity: "location",
      items: [{ id: "LOC-ABCD", fields: { type: locationType } }],
    };
    expect(projectSelection(result, selection)).toMatchObject({
      items: [{ id: "LOC-ABCD", fields: { type: locationType } }],
    });
    expect(() =>
      projectSelection(
        {
          ...result,
          items: [
            {
              id: "LOC-ABCD",
              fields: { type: { result: locationType.result } },
            },
          ],
        },
        selection,
      ),
    ).toThrow(/current/);
  });

  it("retains complete scalar and structured Cost envelopes in compact reads", () => {
    const productPrice = {
      ...locationType,
      current: {
        ...locationType.current,
        assignment: { kind: "value", value: 12, ownership: { kind: "record" } },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: 12 },
          provenance: { kind: "own", ownership: { kind: "record" } },
        },
      },
    };
    const productCost = {
      current: {
        assignment: null,
        controls: { kind: "readonly", reason: "computed" },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: { kind: "item", amount: 12 } },
          provenance: { kind: "own", ownership: { kind: "record" } },
        },
      },
    };
    for (const [entity, id, fields, expectedKeys] of [
      ["location", "LOC-ABCD", { type: locationType }, ["type"]],
      [
        "product",
        "PRD-ABCD",
        { price: productPrice, cost: productCost },
        ["price", "cost"],
      ],
    ] as const) {
      const selection = readSelection({
        action: "list",
        entity,
        resultDetail: "compact",
      });
      if (selection?.kind !== "compact")
        throw new Error("Expected compact selection");
      for (const key of expectedKeys)
        expect(selection.keys).toContain(`fields.${key}`);
      expect(selectionReadFields(entity, "list", selection)).toEqual(
        expect.arrayContaining([...expectedKeys]),
      );
      expect(
        projectSelection(
          { action: "list", entity, items: [{ id, fields }] },
          selection,
        ),
      ).toMatchObject({ items: [{ id, fields }] });
    }
  });
});
