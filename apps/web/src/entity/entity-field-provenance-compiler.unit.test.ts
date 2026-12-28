import declaredPurchase from "@cubby/schemas/compiler/entity-definitions/12-purchase.entity";
import declaredVendorAccount from "@cubby/schemas/compiler/entity-definitions/21-vendorAccount.entity";
import { parseEntityDeclarationMetadata } from "@cubby/schemas/entity-definitions/definition";
import { describe, expect, it } from "vite-plus/test";

import {
  compileEntity,
  validateEntityIdentities,
} from "../../generator/entities/compile";
import { loadEntityDeclarationBundle } from "../../generator/entities/declarations";
import { deriveInverseRelations } from "../../generator/entities/derive";
import { renderEntitySchemaArtifacts } from "../../generator/entities/render/schema-contracts";

// Other entities declare the relations these sections list; compiled alone, a
// page drops them.
const purchaseDeclaration = {
  ...declaredPurchase,
  presentation: {
    ...declaredPurchase.presentation,
    sections: declaredPurchase.presentation.sections.filter(
      ({ id }) => !["shipments", "inventory", "shop-orders"].includes(id),
    ),
  },
};
const vendorAccountDeclaration = {
  ...declaredVendorAccount,
  presentation: {
    ...declaredVendorAccount.presentation,
    sections: declaredVendorAccount.presentation.sections.filter(
      ({ id }) => id !== "runs",
    ),
  },
};

describe("stored repository generation", () => {
  it("requires an explicit opt-in and preserves domain report ownership", () => {
    const path =
      "apps/web/src/server/generated/entity-repository.vendorAccount.gen.ts";
    const render = (ports: { repository: string; reports?: boolean }) =>
      renderEntitySchemaArtifacts([
        compileEntity(
          { ...vendorAccountDeclaration, extensions: { ports } },
          0,
        ),
      ]).find((artifact) => artifact.relativePath === path);

    expect(render(vendorAccountDeclaration.extensions.ports)).toBeUndefined();
    expect(() => render({ repository: "stored", reports: true })).toThrow(
      /stored requires a table and no custom search, report or merge operation/u,
    );
    const source = render({ repository: "stored" })?.source;
    expect(source).toContain("ENTITY_STORED_WRITES.vendorAccount");
    expect(source).toContain("crud.createWriter(writers.create");
    expect(source).toContain("crud.updateWriter(writers.update");
  });
});

describe("entity field provenance", () => {
  it("publishes a reference field's related entity", () => {
    const compiled = compileEntity(purchaseDeclaration, 0);
    const vendor = compiled.fieldModel.fields.find(
      (field) => field.key === "vendorId",
    );

    expect(vendor?.provenance).toEqual({
      kind: "reference",
      sources: [{ entity: "vendor", label: null, relation: null }],
    });
  });

  it("publishes declared derived sources and their inspectable relation", () => {
    const declaration = {
      ...purchaseDeclaration,
      model: {
        ...purchaseDeclaration.model,
        fields: purchaseDeclaration.model.fields.map((field) =>
          field.key === "financialReconciliation"
            ? {
                ...field,
                provenance: {
                  kind: "derived" as const,
                  sources: [
                    {
                      entity: "financialTransaction",
                      relation: "financial-transactions",
                    },
                  ],
                },
              }
            : field,
        ),
      },
    };

    const compiled = compileEntity(declaration, 0);
    const settlement = compiled.fieldModel.fields.find(
      (field) => field.key === "financialReconciliation",
    );

    expect(settlement?.provenance).toEqual({
      kind: "derived",
      sources: [
        {
          entity: "financialTransaction",
          label: null,
          relation: "financial-transactions",
        },
      ],
    });
    expect(settlement?.control).toBeNull();
    expect(compiled.fieldModel.update).not.toContain("financialReconciliation");
  });

  it("rejects exposed storage-less fields without provenance", () => {
    const declaration = {
      ...vendorAccountDeclaration,
      model: {
        ...vendorAccountDeclaration.model,
        fields: vendorAccountDeclaration.model.fields.map((field) =>
          field.key === "inventoryOwnerDefaultEnabled"
            ? { ...field, column: undefined }
            : field,
        ),
      },
    };

    expect(() => compileEntity(declaration, 0)).toThrow(
      /model\.inventoryOwnerDefaultEnabled is exposed without storage, a reference, or declared provenance/u,
    );
  });

  it("derives a reference label when no override is declared", () => {
    const declaration = {
      ...purchaseDeclaration,
      model: {
        ...purchaseDeclaration.model,
        fields: purchaseDeclaration.model.fields.map((field) =>
          field.key === "vendorId" ? { ...field, label: undefined } : field,
        ),
      },
    };

    expect(
      compileEntity(declaration, 0).fieldModel.fields.find(
        (field) => field.key === "vendorId",
      )?.label,
    ).toBe("Vendor");
  });

  it("rejects an inspectable source whose relation targets another entity", () => {
    const declaration = {
      ...purchaseDeclaration,
      model: {
        ...purchaseDeclaration.model,
        fields: purchaseDeclaration.model.fields.map((field) =>
          field.key === "financialReconciliation"
            ? {
                ...field,
                provenance: {
                  kind: "derived" as const,
                  sources: [
                    { entity: "expense", relation: "financial-transactions" },
                  ],
                },
              }
            : field,
        ),
      },
    };

    expect(() => compileEntity(declaration, 0)).toThrow(
      /relation financial-transactions targets financialTransaction, not expense/u,
    );
  });

  it("rejects provenance that names an undeclared entity", () => {
    const compiled = compileEntity(purchaseDeclaration, 0);
    const settlement = compiled.fieldModel.fields.find(
      (field) => field.key === "financialReconciliation",
    );
    if (!settlement) throw new Error("missing financial reconciliation field");
    const invalid = {
      ...compiled,
      fieldModel: {
        ...compiled.fieldModel,
        fields: [
          {
            ...settlement,
            provenance: {
              kind: "derived" as const,
              sources: [
                {
                  entity: "notAnEntity",
                  label: null,
                  relation: null,
                },
              ],
            },
          },
        ],
      },
    };

    expect(() => validateEntityIdentities([invalid])).toThrow(
      /provenance names undeclared entity notAnEntity/u,
    );
  });
});

describe("relationship derivation", () => {
  const declarations = loadEntityDeclarationBundle().then(({ declarations }) =>
    Object.fromEntries(declarations.map((raw) => [String(raw.key), raw])),
  );

  it("derives Plant navigation, its inverse and back-filter without extending the cached declarations", async () => {
    const { plant, ingredient } = await declarations;
    const source = parseEntityDeclarationMetadata(plant, "plant");
    const target = parseEntityDeclarationMetadata(ingredient, "ingredient");
    expect(source.storage?.relations).not.toHaveProperty("ingredient");
    expect(target.relations.some((relation) => relation.key === "plants")).toBe(
      false,
    );
    expect(source.relations[0]).toMatchObject({
      key: "ingredient",
      target: "ingredient",
    });
    const [resolved, reverse] = deriveInverseRelations([source, target]);
    expect(
      resolved?.filters.descriptors.filter(
        (d) => d.columnId === "ingredientId",
      ),
    ).toHaveLength(1);
    expect(
      source.filters.descriptors.some((d) => d.columnId === "ingredientId"),
    ).toBe(false);
    expect(
      reverse?.relations.filter((r) => r.target === "plant").map((r) => r.key),
    ).toEqual(["plants"]);
  });

  it("preserves the named Task hierarchy and rejects colliding implicit transfer inverses", async () => {
    const {
      task,
      ledgerParty: party,
      ledgerTransfer: transfer,
    } = await declarations;
    const [self] = deriveInverseRelations([
      parseEntityDeclarationMetadata(task, "task"),
    ]);
    expect(
      self?.relations.filter((r) => r.target === "task").map((r) => r.key),
    ).toEqual(["subtasks", "parent", "blocked-by"]);
    const owner = parseEntityDeclarationMetadata(party, "ledgerParty");
    expect(() =>
      deriveInverseRelations([
        { ...owner, relations: [] },
        parseEntityDeclarationMetadata(transfer, "ledgerTransfer"),
      ]),
    ).toThrow(/already names another relation/u);
  });
});
