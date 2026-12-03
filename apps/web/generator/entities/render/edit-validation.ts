import { tsModule, tsReference } from "../../artifacts.ts";
import {
  EntityDeclarationError,
  type CompiledEntity,
  type EntityArtifacts,
} from "../declarations.ts";

export const bulkFieldSpecsFor = (entity: CompiledEntity) => {
  if (entity.bulkUpdateFields === null) return null;
  if (!entity.contract?.update)
    throw new EntityDeclarationError(
      `${entity.key}.bulkUpdate requires an update contract.`,
    );
  return entity.bulkUpdateFields.map((key) => {
    const field = entity.fieldModel.fields.find(
      (candidate) => candidate.key === key,
    );
    return field?.collection || field?.reference?.multiple === true
      ? {
          key,
          collection: {
            key: field?.collection?.key ?? "value",
            id: `${entity.key}${key}BulkCollection`,
          },
        }
      : { key };
  });
};

/** Demand-loaded canonical edit contracts share the ordinary bulk compiler. */
export const renderEntityEditValidationArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const editable = entities.filter(
    (entity) => entity.fieldModel.intents !== null,
  );
  const slices = editable.map((entity): EntityArtifacts => {
    const contract = entity.contract;
    if (!contract)
      throw new EntityDeclarationError(
        `${entity.key} editing requires a contract.`,
      );
    const bulkFields = bulkFieldSpecsFor(entity);
    const contractImports = [contract.create, contract.update]
      .filter((ref) => ref !== null)
      .map((ref) => ({ from: ref.module, names: [ref.export] }));
    return {
      relativePath: `packages/schemas/src/generated/entity-edit-validation.${entity.key}.gen.ts`,
      source: tsModule({
        imports: [
          ...contractImports,
          ...(bulkFields !== null
            ? [
                {
                  from: "@cubby/schemas/entity-collection",
                  names: ["compileBulkUpdateInputSchema"],
                },
              ]
            : []),
        ],
        consts: [
          {
            name: "create",
            value: contract.create ? tsReference(contract.create.export) : null,
          },
          {
            name: "update",
            value: contract.update ? tsReference(contract.update.export) : null,
          },
          ...(bulkFields === null
            ? [{ name: "bulkUpdate", value: null }]
            : [
                {
                  name: "bulkFields",
                  exported: false,
                  value: bulkFields,
                },
              ]),
        ],
        bindings:
          bulkFields === null
            ? []
            : [
                {
                  name: "bulkUpdate",
                  factory: "compileBulkUpdateInputSchema",
                  args: [
                    tsReference(contract.update!.export),
                    tsReference("bulkFields"),
                  ],
                },
              ],
      }),
    };
  });
  return [
    ...slices,
    {
      relativePath:
        "apps/web/src/entity/generated/entity-edit-validation-map.gen.ts",
      source: tsModule({
        imports: editable.map(({ key }, index) => ({
          from: `@cubby/schemas/compiler/generated/entity-edit-validation/${key}`,
          names: [
            `create as create${index}`,
            `update as update${index}`,
            `bulkUpdate as bulkUpdate${index}`,
          ],
        })),
        consts: [
          {
            name: "editValidationSchemas",
            value: Object.fromEntries(
              editable.map(({ key }, index) => [
                key,
                {
                  create: tsReference(`create${index}`),
                  update: tsReference(`update${index}`),
                  bulkUpdate: tsReference(`bulkUpdate${index}`),
                },
              ]),
            ),
          },
        ],
      }),
    },
    {
      relativePath:
        "apps/web/src/entity/generated/entity-edit-validation-types.gen.ts",
      source: tsModule({
        imports: [
          {
            from: "@cubby/schemas/entity-collection",
            typeOnly: true,
            names: ["EditValidationOutputsMap"],
          },
          {
            from: "./entity-edit-validation-map.gen",
            typeOnly: true,
            names: ["editValidationSchemas"],
          },
        ],
        consts: [
          {
            name: "generatedEditableEntities",
            value: editable.map(({ key }) => key),
          },
          {
            name: "generatedBulkEditEntities",
            value: entities
              .filter(
                (entity) =>
                  entity.shortcode !== null && entity.bulkUpdateFields !== null,
              )
              .map(({ key }) => key),
          },
        ],
        types: [
          {
            name: "EntityEditValidationInputs",
            target: "EditValidationOutputsMap<typeof editValidationSchemas>",
          },
        ],
      }),
    },
  ];
};
