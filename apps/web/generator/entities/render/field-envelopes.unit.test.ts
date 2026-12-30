import { renderEntityManifest } from "./swift-catalog.ts";
import { renderSchemaWrapperArtifacts } from "./schema-wrappers.ts";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { compileEntity, compileEntityDeclarations } from "../compile.ts";
import { renderKernelBindingsArtifacts } from "./kernel-bindings.ts";
import {
  loadEntityDeclarations,
  loadEntityDeclarationBundle,
} from "../declarations.ts";
import {
  governedFields,
  renderFieldEnvelopeArtifacts,
} from "./field-envelopes.ts";

describe("recursive field projections", () => {
  it("derives default edit intents and reference filters, and requires a repository port", async () => {
    const { declarations } = await loadEntityDeclarationBundle();
    const source = z
      .looseObject({
        extensions: z.looseObject({ ports: z.looseObject({}) }),
        capabilities: z.looseObject({}),
        model: z.looseObject({}),
      })
      .parse(
        declarations.find((declaration) => declaration.key === "ledgerParty"),
      );
    // Its page draws relations other entities own, so it compiles beside them.
    const partyWith = (changes: object) => {
      const party = compileEntityDeclarations(
        declarations.map((declaration) =>
          declaration.key === "ledgerParty"
            ? {
                ...source,
                extensions: {
                  ...source.extensions,
                  ports: { ...source.extensions.ports, repository: undefined },
                },
                capabilities: { ...source.capabilities, merge: false },
                model: { ...source.model, intents: undefined },
                ...changes,
              }
            : declaration,
        ),
      ).find(({ key }) => key === "ledgerParty");
      if (!party) throw new Error("ledgerParty did not compile");
      return party;
    };
    const compiled = partyWith({});
    expect(compiled.fieldModel.intents).toMatchObject({
      fields: {
        create: compiled.fieldModel.create,
        full: compiled.fieldModel.update,
      },
      create: ["create"],
      update: ["full"],
    });
    const referenceSource = z
      .looseObject({
        extensions: z.looseObject({ ports: z.looseObject({}) }),
        filters: z.looseObject({
          descriptors: z.array(z.looseObject({ columnId: z.string() })),
        }),
      })
      .parse(
        declarations.find((declaration) => declaration.key === "planting"),
      );
    const references = compileEntity(
      {
        ...referenceSource,
        extensions: {
          ...referenceSource.extensions,
          ports: { ...referenceSource.extensions.ports, repository: undefined },
        },
        filters: {
          ...referenceSource.filters,
          descriptors: referenceSource.filters.descriptors.filter(
            (descriptor) => descriptor.columnId !== "locationId",
          ),
        },
      },
      0,
    );
    expect(
      references.filterDescriptors.find(
        (descriptor) => descriptor.columnId === "locationId",
      ),
    ).toMatchObject({
      kind: "idMulti",
      brandRef: { entity: "location" },
      stored: { columns: ["locationId"] },
      deriveSchema: true,
    });
    const createOnly = partyWith({ fields: { update: null } });
    expect(createOnly.fieldModel.intents).toMatchObject({
      fields: { create: createOnly.fieldModel.create },
      create: ["create"],
      update: [],
    });
    expect(() => renderKernelBindingsArtifacts([compiled])).toThrow(
      "kernel entity must declare extensions.ports.repository",
    );
  });
  it("rejects stored-result projections whose path or scalar type cannot exist", async () => {
    const { declarations } = await loadEntityDeclarationBundle();
    const shipment = z
      .looseObject({
        model: z.looseObject({
          derived: z.record(z.string(), z.unknown()),
          stored: z.record(z.string(), z.unknown()),
        }),
      })
      .parse(
        declarations.find((declaration) => declaration.key === "shipment"),
      );
    const project = (path: string[]) =>
      compileEntity(
        {
          ...shipment,
          model: {
            ...shipment.model,
            derived: {
              ...shipment.model.derived,
              eventCount: {
                type: "number",
                fromResult: { key: "eventSummary", path },
              },
            },
          },
        },
        0,
      );
    expect(() => project(["missingCount"])).toThrow("fromResult path");
    expect(() => project(["firstEventDate"])).toThrow(
      "does not match the declared number projection",
    );
    const selectReference = (array: string[], key: string) =>
      compileEntity(
        {
          ...shipment,
          model: {
            ...shipment.model,
            stored: {
              ...shipment.model.stored,
              eventSummary: {
                ...z
                  .looseObject({
                    inputs: z.array(z.record(z.string(), z.unknown())),
                  })
                  .parse(shipment.model.stored.eventSummary),
                resultSchema: z.object({
                  facts: z.array(
                    z.object({
                      purchaseId: z.guid(),
                      purchaseShortcode: z.string(),
                    }),
                  ),
                }),
                inputs: [
                  {
                    table: "Purchase",
                    match: { id: "id" },
                    targetWhere: { deletedAt: null },
                    selection: {
                      key: "purchaseEvidence",
                      retained: { array, key },
                    },
                  },
                ],
              },
            },
          },
        },
        0,
      );
    expect(() => selectReference(["missingFacts"], "purchaseId")).toThrow(
      "array of UUID references",
    );
    expect(() => selectReference(["facts"], "purchaseShortcode")).toThrow(
      "array of UUID references",
    );
  });
  it("publishes canonical wrappers while declaration inputs remain raw", async () => {
    const entities = await loadEntityDeclarations();
    const wrappers = renderSchemaWrapperArtifacts(entities);
    const nativeCatalog = renderEntityManifest(entities, {});
    const nativeCategories = z
      .array(
        z.object({
          key: z.string(),
          primarySearch: z.object({ key: z.string() }).optional(),
        }),
      )
      .parse(JSON.parse(nativeCatalog.source))
      .filter(
        (entry) =>
          entry.key === "productCategory" || entry.key === "spendingCategory",
      );
    // Native sends the wire parameter, never the promoted browser column id.
    expect(nativeCategories.map((entry) => entry.primarySearch?.key)).toEqual([
      "search",
      "search",
    ]);

    expect(
      entities.find((entity) => entity.key === "recipe")?.contract?.list,
    ).toMatchObject({
      module: "@cubby/schemas/entity-contracts/recipe",
      export: "recipeRawListItemOut",
    });
    for (const artifact of wrappers) {
      expect(artifact.source).not.toContain("definition.readSchemas");
      expect(artifact.source).not.toContain("withEntityListMedia");
    }
    const planting = wrappers.find((artifact) =>
      artifact.relativePath.endsWith("/planting.gen.ts"),
    );
    expect(planting?.source).toContain(
      "plantingOut = plantingFieldEnvelopeSchemas.output",
    );
    expect(planting?.source).toContain(
      "plantingListItemOut = plantingFieldEnvelopeSchemas.list",
    );
    expect(
      entities.find((entity) => entity.key === "planting")?.contract?.output,
    ).toMatchObject({
      module: "@cubby/schemas/entity-contracts/planting",
      export: "plantingRawOut",
    });
  });
  it("emits a typed lazy Location fixpoint without expanding Recipe scalar snapshots", async () => {
    const artifacts = renderFieldEnvelopeArtifacts(
      await loadEntityDeclarations(),
    );
    const location = artifacts.find((artifact) =>
      artifact.relativePath.endsWith("entity-field-envelopes.location.gen.ts"),
    );
    const recipe = artifacts.find((artifact) =>
      artifact.relativePath.endsWith("entity-field-envelopes.recipe.gen.ts"),
    );
    expect(location?.source).toContain("export type LocationDetailNode =");
    expect(location?.source).toContain("children?: LocationDetailNode[];");
    expect(location?.source).toContain("parent?: LocationDetailNode;");
    expect(location?.source).toContain(
      'detail: [{"key":"children","array":true,"optional":true},{"key":"parent","array":false,"optional":true}]',
    );
    expect(recipe?.source).not.toContain("RecipeDetailNode");
  });

  it("envelopes shared Image attachments without making raw declarations depend on media", async () => {
    const artifacts = renderFieldEnvelopeArtifacts(
      await loadEntityDeclarations(),
    );
    const product = artifacts.find((artifact) =>
      artifact.relativePath.endsWith("entity-field-envelopes.product.gen.ts"),
    );
    expect(product?.source).toContain(
      '{ path: ["images"], fields: imageFieldEnvelopeFields, publicReads: imagePublicReadFields }',
    );
    expect(product?.source).toContain(
      '{ path: ["labelImages"], fields: imageFieldEnvelopeFields, publicReads: imagePublicReadFields }',
    );
    const inventory = artifacts.find((artifact) =>
      artifact.relativePath.endsWith("entity-field-envelopes.inventory.gen.ts"),
    );
    expect(inventory?.source).toContain(
      '{ path: ["product","images"], fields: imageFieldEnvelopeFields, publicReads: imagePublicReadFields }',
    );
    const nested = artifacts.find((artifact) =>
      artifact.relativePath.endsWith("entity-field-envelope-nested.gen.ts"),
    );
    expect(nested?.source).toContain('{"path":["images"],"entity":"image"}');
  });

  it("rejects a live Image leaf without its declared embedding", async () => {
    const entities = await loadEntityDeclarations();
    expect(() =>
      renderFieldEnvelopeArtifacts(
        entities.map((entity) =>
          entity.key === "product" && entity.contract
            ? {
                ...entity,
                contract: {
                  ...entity.contract,
                  embedded: entity.contract.embedded.filter(
                    (binding) => binding.path.join(".") !== "images",
                  ),
                },
              }
            : entity,
        ),
      ),
    ).toThrow("product.images requires a declared image embedding");
  });

  it("emits declared domain envelope ports without importing repository adapters", async () => {
    const entities = await loadEntityDeclarations();
    const artifacts = renderFieldEnvelopeArtifacts(entities);
    const port = artifacts.find((artifact) =>
      artifact.relativePath.endsWith("entity-field-envelope-projectors.gen.ts"),
    );
    expect(port?.source).toContain(
      'from "~/domains/product/server/repo/field-envelope"',
    );
    expect(port?.source).toContain('"product":productFieldEnvelopeProjector');
    expect(port?.source).not.toContain("productRepository");
    const assignments = artifacts.find((artifact) =>
      artifact.relativePath.endsWith(
        "entity-field-envelope-assignments.gen.ts",
      ),
    );
    expect(assignments?.source).toContain(
      "export const entityFieldEnvelopeDependencies = ",
    );
    expect(assignments?.source).toContain(
      `export const entityFieldEnvelopeKeys = {${entities
        .filter((entity) => entity.contract !== null)
        .map(
          (entity) =>
            `${JSON.stringify(entity.key)}:${JSON.stringify(governedFields(entity).map((field) => field.key))}`,
        )
        .join(",")}} as const;`,
    );
    expect(assignments?.source).toContain(
      '"product":{"cost":["price","pricing"],"unitPrice":["price","pricing"],"unitPriceLabel":["price","pricing"],"unitPriceDetailLabel":["price","pricing"]}',
    );
    expect(assignments?.source).toContain('"email":{}');
    expect(assignments?.source).not.toContain("import ");
    const invalidDependencies: Record<string, string[]>[] = [
      { cost: ["unknownField"] },
      { unknownField: ["price"] },
      { cost: ["price"], price: ["cost"] },
    ];
    for (const dependencies of invalidDependencies) {
      expect(() =>
        renderFieldEnvelopeArtifacts(
          entities.map((entity) =>
            entity.key === "product" && entity.ports.fieldEnvelope
              ? {
                  ...entity,
                  ports: {
                    ...entity.ports,
                    fieldEnvelope: {
                      ...entity.ports.fieldEnvelope,
                      dependencies,
                    },
                  },
                }
              : entity,
          ),
        ),
      ).toThrow(/field envelope dependenc/u);
    }
    const checks = renderKernelBindingsArtifacts(entities).filter((artifact) =>
      artifact.relativePath.includes("entity-port-checks"),
    );
    expect(checks.map((artifact) => artifact.source).join("\n")).toContain(
      "projectProductFieldEnvelopes",
    );
  });

  it("rejects a public snapshot alias that names no published derived value", async () => {
    const { declarations } = await loadEntityDeclarationBundle();
    const locationDefinition = z
      .looseObject({
        model: z.looseObject({
          fields: z.array(z.looseObject({ key: z.string() })),
        }),
      })
      .parse(
        declarations.find((declaration) => declaration.key === "location"),
      );
    expect(() =>
      compileEntity(
        {
          ...locationDefinition,
          model: {
            ...locationDefinition.model,
            fields: locationDefinition.model.fields.map((field) =>
              field.key === "valuation"
                ? { ...field, storedKey: "missingSnapshot" }
                : field,
            ),
          },
        },
        0,
      ),
    ).toThrow("storedKey must name a published stored derived value");
  });

  it("rejects recursive edges targeting another entity", async () => {
    const entities = await loadEntityDeclarations();
    const location = entities.find((entity) => entity.key === "location");
    if (!location?.contract)
      throw new Error("Expected the Location declaration");
    const invalid = {
      ...location,
      contract: {
        ...location.contract,
        embedded: [
          ...location.contract.embedded,
          {
            path: ["product"],
            entity: "product",
            recursive: true,
            projections: ["detail" as const],
          },
        ],
      },
    };
    expect(() =>
      renderFieldEnvelopeArtifacts(
        entities.map((entity) =>
          entity.key === "location" ? invalid : entity,
        ),
      ),
    ).toThrow("recursive embeddings require a direct self edge");
  });
});
