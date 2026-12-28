import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { describe, expect, it } from "vite-plus/test";

import {
  readDisplayReferenceField,
  readReferenceField,
} from "./entity-references";

const field = (entity: keyof typeof entityFieldModels, key: string) => {
  const found = entityFieldModels[entity].fields.find((f) => f.key === key);
  if (!found) throw new Error(`${entity}.${key} is not a declared field`);
  return found;
};

describe("readReferenceField", () => {
  it("reads the manifest's Run account label on both stored and display paths", () => {
    const row = {
      vendorAccountId: "VACCT-4K7M",
      vendorAccountLabel: "Fixture store login",
    };
    const account = field("run", "vendorAccountId");
    for (const intent of ["stored", "display"] as const)
      expect(readReferenceField(row, account, intent)?.items).toEqual([
        { id: row.vendorAccountId, name: row.vendorAccountLabel },
      ]);
  });
  it("links a shortcode-bearing reference and labels it from the sibling name", () => {
    expect(
      readReferenceField(
        { projectId: "PRJ-DECK", projectName: "Deck rebuild" },
        field("task", "projectId"),
      ),
    ).toEqual({
      entity: "project",
      items: [{ id: "PRJ-DECK", name: "Deck rebuild" }],
    });
  });

  it("links an expanded reference carried under its read key", () => {
    expect(
      readReferenceField(
        {
          product: { id: "PRD-TOTE", name: "Fixture tote" },
        },
        field("location", "productId"),
      ),
    ).toEqual({
      entity: "product",
      items: [{ id: "PRD-TOTE", name: "Fixture tote" }],
    });
  });

  it("links a nested reference when the storage field has no read key", () => {
    expect(
      readReferenceField(
        {
          location: { id: "LOC-WORK", name: "Workshop" },
        },
        field("inventory", "locationId"),
      ),
    ).toEqual({
      entity: "location",
      items: [{ id: "LOC-WORK", name: "Workshop" }],
    });
  });

  // A count under a relation field must not be parsed as shortcodes.
  it("yields no reference for a count-bearing read key so it renders as a scalar", () => {
    expect(
      readReferenceField({ meals: 3 }, field("recipe", "meals")),
    ).toBeNull();
  });
});

// Display can diverge from assignment intent: inheritance changes the target,
// and allocated references can have multiple targets or unresolved shares.
describe("effective reference display", () => {
  it.each([
    { key: "spendingCategoryId", entity: "spendingCategory", id: "SPC-4K7M" },
    { key: "projectId", entity: "project", id: "PRJ-4K7M" },
  ])(
    "keeps the resolved $entity when the allocation breakdown is missing",
    ({ key, entity, id }) => {
      const reference = field("expense", key);
      const read = (outcome: object, shares?: object[]) =>
        readDisplayReferenceField(
          {
            fields: {
              [key]: {
                current: {
                  assignment: null,
                  controls: { kind: "readonly", reason: "allocated" },
                },
                result: {
                  kind: "live",
                  decision: { outcome, provenance: { kind: "allocated" } },
                },
              },
            },
            [key.replace(/Id$/u, "Allocations")]: shares,
          },
          reference,
        );
      for (const shares of [undefined, []]) {
        expect(read({ kind: "value", value: id }, shares)).toMatchObject({
          entity,
          items: [{ id }],
          incomplete: true,
        });
        expect(read({ kind: "empty", reason: "mixed" }, shares)).toMatchObject({
          entity,
          items: [],
          incomplete: true,
        });
      }
    },
  );

  it("uses effective allocation labels without overwriting the stored assignment", () => {
    const row = {
      spendingCategoryId: "SPC-4K7M",
      spendingCategoryName: "Stored category",
      fields: {
        spendingCategoryId: {
          current: {
            assignment: {
              kind: "value",
              value: "SPC-4K7M",
              ownership: { kind: "record" },
            },
            controls: { kind: "readonly", reason: "allocated" },
          },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "empty", reason: "mixed" },
              provenance: { kind: "allocated" },
            },
          },
        },
      },
      spendingCategoryAllocations: [
        {
          spendingCategoryId: "SPC-7M4K",
          spendingCategoryName: "Supplies",
          amount: 2,
          incomplete: false,
        },
        {
          spendingCategoryId: null,
          spendingCategoryName: null,
          amount: 1,
          incomplete: true,
        },
      ],
    };
    const reference = field("expense", "spendingCategoryId");
    expect(readDisplayReferenceField(row, reference)).toEqual({
      entity: "spendingCategory",
      items: [{ id: "SPC-7M4K", name: "Supplies", amount: 2 }],
      unclassifiedAllocations: [{ amount: 1 }],
      incomplete: true,
    });
    expect(readReferenceField(row, reference)?.items[0]?.id).toBe("SPC-4K7M");
  });

  it("marks the suggested category beside a share nobody can categorize", () => {
    const share = (id: string | null, suggested?: true) => ({
      spendingCategoryId: id,
      spendingCategoryName: id && "Supplies",
      amount: 1,
      incomplete: true,
      ...(suggested ? { suggested } : {}),
    });
    const read = (...shares: ReturnType<typeof share>[]) =>
      readDisplayReferenceField(
        {
          spendingCategoryId: null,
          fields: {
            spendingCategoryId: {
              current: {
                assignment: null,
                controls: { kind: "readonly", reason: "allocated" },
              },
              result: {
                kind: "live",
                decision: {
                  outcome: { kind: "empty", reason: "mixed" },
                  provenance: { kind: "allocated" },
                },
              },
            },
          },
          spendingCategoryAllocations: shares,
        },
        field("expense", "spendingCategoryId"),
      );
    expect(read(share("SPC-7M4K", true), share(null))).toMatchObject({
      items: [{ id: "SPC-7M4K", suggested: true }],
      incomplete: true,
    });
    expect(read(share("SPC-7M4K", true), share("SPC-4K7M"))).toMatchObject({
      items: [
        { id: "SPC-7M4K", suggested: true },
        expect.not.objectContaining({ suggested: true }),
      ],
      incomplete: true,
    });
    expect(read(share("SPC-7M4K", true))).toMatchObject({ incomplete: false });
  });

  it("never puts a stored target's name on a different effective target", () => {
    const row = {
      projectId: "PRJ-4K7M",
      projectName: "Stored project",
      fields: {
        projectId: {
          current: {
            assignment: { kind: "inherit" },
            controls: {
              kind: "editable",
              canSetNone: true,
              canConfirm: true,
              reset: {
                kind: "available",
                preview: {
                  kind: "ready",
                  result: {
                    kind: "live",
                    decision: {
                      outcome: { kind: "value", value: "PRJ-7M4K" },
                      provenance: null,
                    },
                  },
                },
              },
            },
          },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "value", value: "PRJ-7M4K" },
              provenance: { kind: "default", source: null },
            },
          },
        },
      },
      projectAllocations: [
        {
          projectId: "PRJ-7M4K",
          projectName: "Effective project",
          incomplete: false,
        },
      ],
    };
    expect(
      readDisplayReferenceField(row, field("expense", "projectId")),
    ).toEqual({
      entity: "project",
      items: [{ id: "PRJ-7M4K", name: "Effective project" }],
    });
  });
});

it("keeps an inherited effective target out of the stored picker baseline", () => {
  const row = {
    projectId: "PRJ-4K7M",
    projectName: "Inherited project",
    fields: {
      projectId: {
        current: {
          assignment: { kind: "inherit" },
          controls: {
            kind: "editable",
            canSetNone: true,
            canConfirm: true,
            reset: { kind: "unavailable" },
          },
        },
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: "PRJ-4K7M" },
            provenance: { kind: "default", source: null },
          },
        },
      },
    },
  };
  const reference = field("expense", "projectId");
  expect(readReferenceField(row, reference)?.items).toEqual([]);
  expect(readDisplayReferenceField(row, reference)?.items).toEqual([
    { id: "PRJ-4K7M", name: "Inherited project" },
  ]);
});
