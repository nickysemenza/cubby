import {
  generatedHeader,
  rawSource,
  tsModule,
  tsReference,
} from "../../artifacts.ts";
import {
  EntityDeclarationError,
  declaredGalleryEntities,
} from "../declarations.ts";
import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";
import { kernelEntitiesFor } from "./shared.ts";
import { entityProjectionMaps, kernelActionsFor } from "./capabilities.ts";

const bulkFieldSpecsFor = (entity: CompiledEntity) => {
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

const GALLERY_WRITE_KEYS = new Set([
  "pendingImageIds",
  "removeImageIds",
  "imageOrder",
]);

/** Whether an operation's ordinary writer syncs the entity's gallery. */
const ordinaryGalleryWrite = (
  entity: CompiledEntity,
  operation: "create" | "update",
) =>
  declaredGalleryEntities.has(entity.key) &&
  entity.fieldModel[operation].some((key) => GALLERY_WRITE_KEYS.has(key));

/** Direct stored values supported by the existing ordinary writer. */
const ordinaryWriteFields = (
  entity: CompiledEntity,
  operation: "create" | "update",
) => {
  const { fieldModel, contract } = entity;
  if (!contract) return null;
  // A gallery's image edits are not columns: the ordinary writer hands them
  // to the shared gallery sync after its own write.
  const gallery = declaredGalleryEntities.has(entity.key);
  const keys = fieldModel[operation].filter(
    (key) => !(gallery && GALLERY_WRITE_KEYS.has(key)),
  );
  if (!contract[operation] || keys.length === 0) return null;
  // A scalar whose reset only clears itself still writes one column; inherited
  // values and policies touching companion fields require their domain writer.
  const fields = keys.map((key) => {
    const field = fieldModel.fields.find((candidate) => candidate.key === key);
    const storage = fieldModel.storage.find(
      (candidate) => candidate.key === key,
    );
    if (
      !field ||
      !storage ||
      (field.collection && field.kind !== "text-array") ||
      field.reference?.multiple ||
      (field.reference !== null && storage.reference === null) ||
      (field.resolution !== null &&
        (field.resolution.inherit !== undefined ||
          field.resolution.chain !== undefined ||
          field.resolution.confirm !== null ||
          field.resolution.none !== null ||
          Object.keys(field.resolution.reset ?? {}).length !== 1 ||
          !Object.hasOwn(field.resolution.reset ?? {}, field.key))) ||
      (storage.kind === "json" && field.kind !== "json") ||
      (storage.specialized !== null &&
        storage.specialized !== "text-array" &&
        storage.specialized !== "double-precision" &&
        storage.specialized !== "bigint" &&
        !storage.specialized.startsWith("enum:") &&
        !(
          storage.kind === "json" &&
          field.kind === "json" &&
          storage.specialized.startsWith("json:")
        )) ||
      ![
        "text",
        "enum",
        "number",
        "boolean",
        "date",
        "timestamp",
        "text-array",
        "identifier",
        "json",
      ].includes(storage.kind) ||
      (storage.reference !== null &&
        field.reference?.entity !== storage.reference)
    )
      return null;
    return { key, storage };
  });
  if (fields.some((field) => field === null)) return null;
  if (
    operation === "create" &&
    fieldModel.storage.some(
      (storage) =>
        !storage.nullable &&
        storage.default === "none" &&
        storage.key !== "shortcode" &&
        !keys.includes(storage.key),
    )
  )
    return null;
  return fields.filter((field) => field !== null);
};

/** Opt-in only. Keep each concrete table and its inferred writer types together
 * so no dynamic lookup or widening is needed in the kernel. */
function storedRepository(entity: CompiledEntity): EntityArtifacts[] {
  const { key, ports } = entity;
  if (
    ports.repository?.module !==
    `~/server/generated/entity-repository.${key}.gen`
  )
    return [];
  if (
    !/^[a-z][a-zA-Z0-9]*$/u.test(key) ||
    !entity.table ||
    !entity.shortcode ||
    !ordinaryWriteFields(entity, "create") ||
    !ordinaryWriteFields(entity, "update")
  ) {
    throw new EntityDeclarationError(
      `${key}: stored repository requires ordinary stored create and update writers.`,
    );
  }
  return [
    {
      relativePath: `apps/web/src/server/generated/entity-repository.${key}.gen.ts`,
      source: rawSource(
        generatedHeader +
          `
import { ${key}RawOut } from "@cubby/schemas/entity-contracts/${key}";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { ${key}RepositoryReadSchema, ${key}SchemaBindings } from "~/entity/generated/entity-schema-bindings.${key}.gen";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { ${key} as table } from "~/server/db/schema";
import { asActor, createEntityCrud, defineRepository } from "~/server/entity-kernel/repo/repository";
import { ENTITY_STORED_WRITES } from "~/server/generated/entity-write-bindings.gen";
import { listScaffold } from "~/server/generic/list/repo/list";

const scaffold = listScaffold("${key}", table, {readSchema: ${key}RepositoryReadSchema});
const writers = ENTITY_STORED_WRITES.${key};
const crud = createEntityCrud({
  entity: "${key}", table, scaffold, output: ${key}RawOut,
  toUpdate: (data: Awaited<ReturnType<typeof writers.update>>["data"]) => buildPartialUpdateValues(data),
  auditUpdateFields: [...entityFieldModels.${key}.audit],
});
export const ${key}Repository = defineRepository("${key}", {
  schemas: ${key}SchemaBindings, scaffold,
  create: asActor(crud.createWriter(writers.create, (output, entityId) => ({ output, entityId }))),
  update: asActor(crud.updateWriter(writers.update, (output, entityId) => ({ output, entityId }))),
});
`,
      ),
    },
  ];
}

export const renderEntitySchemaArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const projections = entityProjectionMaps(entities);
  const schemaEntitySpecs = projections.schema;
  const kernelEntities = kernelEntitiesFor(entities);

  // Read-only loaders and full kernel commands must share canonical schema instances.
  const entitySchemaArtifacts: EntityArtifacts[] = schemaEntitySpecs.map(
    (entity) => {
      const { key, contract, filterSchema, inspector } = entity;
      if (entity.bulkUpdateFields !== null && contract.update === null) {
        throw new EntityDeclarationError(
          `${entity.key}.bulkUpdate requires an update contract.`,
        );
      }
      const bulkUpdateFields = bulkFieldSpecsFor(entity);
      const schemaImports = [
        contract.create,
        contract.update,
        contract.output,
        contract.list,
        contract.detail,
        contract.mcpOutput,
        contract.mcpList,
        contract.mcpDetail,
        filterSchema,
      ]
        .filter((ref) => ref !== null)
        .map((ref) => ({ from: ref.module, names: [ref.export] }));
      return {
        relativePath: `apps/web/src/entity/generated/entity-schema-bindings.${key}.gen.ts`,
        source: tsModule({
          imports: [
            {
              from: "@cubby/schemas/entity-schema-bindings",
              names: ["compileEntitySchemaBinding"],
            },
            {
              from: "~/entity/model/list-read-fields",
              names: ["compileRepositoryReadSchema"],
            },
            {
              from: `@cubby/schemas/compiler/generated/entity-field-envelopes/${key}`,
              names: [`${key}FieldEnvelopeSchemas`],
            },
            ...schemaImports,
          ],
          consts: [
            {
              name: "schemaSpec",
              exported: false,
              value: {
                entity: key,
                filterFields: filterSchema
                  ? tsReference(filterSchema.export)
                  : null,
                searchable: entity.descriptor.searchable === true,
                createInput: contract.create
                  ? tsReference(contract.create.export)
                  : null,
                updateInput: contract.update
                  ? tsReference(contract.update.export)
                  : null,
                bulkUpdateFields,
                output: tsReference(contract.output.export),
                detail: tsReference(contract.detail.export),
                list: tsReference(contract.list.export),
                mcpOutput: tsReference(contract.mcpOutput.export),
                mcpDetail: tsReference(contract.mcpDetail.export),
                mcpList: tsReference(contract.mcpList.export),
                envelopes: tsReference(`${key}FieldEnvelopeSchemas`),
              },
            },
            {
              name: "readSpec",
              exported: false,
              value: {
                entity: key,
                list: tsReference(contract.list.export),
                detail: tsReference(contract.detail.export),
                envelopeList: tsReference(`${key}FieldEnvelopeSchemas`, "list"),
                tree: inspector.list.tree !== null,
              },
            },
          ],
          bindings: [
            {
              name: `${key}SchemaBindings`,
              factory: "compileEntitySchemaBinding",
              args: [tsReference("schemaSpec")],
            },
            {
              name: `${key}RepositoryReadSchema`,
              factory: "compileRepositoryReadSchema",
              args: [tsReference("readSpec")],
            },
          ],
        }),
      };
    },
  );

  // Read contracts are client-reachable; preparation implementations belong only to server writers.
  const writeImports: { from: string; names: string[] }[] = [];
  const writeSpecs = Object.fromEntries(
    schemaEntitySpecs.map((entity) => {
      if (!entity.table || !entity.shortcode || !entity.contract) {
        return [entity.key, {}];
      }
      const create = ordinaryWriteFields(entity, "create");
      const update = ordinaryWriteFields(entity, "update");
      const entry: Record<string, unknown> = {};
      if (create && entity.contract.create) {
        writeImports.push({
          from: entity.contract.create.module,
          names: [entity.contract.create.export],
        });
        entry.create = {
          schema: tsReference(entity.contract.create.export),
          fields: create.map(({ key, storage }) => ({
            key,
            reference: storage.reference,
          })),
          ...(ordinaryGalleryWrite(entity, "create") ? { gallery: true } : {}),
        };
      }
      if (update && entity.contract.update) {
        writeImports.push({
          from: entity.contract.update.module,
          names: [entity.contract.update.export],
        });
        entry.update = {
          schema: tsReference(entity.contract.update.export),
          fields: update.map(({ key, storage }) => ({
            key,
            reference: storage.reference,
          })),
          ...(ordinaryGalleryWrite(entity, "update") ? { gallery: true } : {}),
        };
      }
      return [entity.key, entry];
    }),
  );

  const exposed = (entity: CompiledEntity, action: string, mcp: boolean) =>
    !mcp || entity.mcpActions.includes(action);
  const writeActionEntities = (action: "create" | "update", mcp = false) =>
    schemaEntitySpecs
      .filter(
        (entity) =>
          entity.contract[action] !== null &&
          kernelActionsFor(entity).includes(action) &&
          exposed(entity, action, mcp),
      )
      .map(({ key }) => key);
  const queryActionEntities = (action: "get" | "list", mcp = false) =>
    schemaEntitySpecs
      .filter((entity) => exposed(entity, action, mcp))
      .map(({ key }) => key);
  const bulkUpdateEntities = entities
    .filter(
      (entity) =>
        entity.bulkUpdateFields !== null && entity.contract?.update !== null,
    )
    .map(({ key }) => key);
  const mcpBulkUpdateEntities = entities
    .filter(
      (entity) =>
        entity.bulkUpdateFields !== null &&
        entity.contract?.update !== null &&
        Array.isArray(entity.descriptor.mcp) &&
        entity.descriptor.mcp.includes("bulkUpdate"),
    )
    .map(({ key }) => key);
  const mergeActionEntities = (mcp = false) =>
    kernelEntities
      .filter(
        (entity) =>
          kernelActionsFor(entity).includes("merge") &&
          exposed(entity, "merge", mcp),
      )
      .map((entity) => {
        if (entity.contract === null)
          throw new EntityDeclarationError(
            `${entity.key}.merge output is missing.`,
          );
        return entity.key;
      });
  const treeEntities = schemaEntitySpecs
    .filter((entity) => entity.inspector.list.tree !== null)
    .map(({ key }) => key);

  const editableEntities = entities.filter(
    (entity) => entity.fieldModel.intents !== null,
  );
  for (const entity of editableEntities) {
    if (!entity.contract) {
      throw new EntityDeclarationError(
        `${entity.key} editing requires a contract.`,
      );
    }
  }

  return [
    ...entitySchemaArtifacts,
    ...schemaEntitySpecs.flatMap(storedRepository),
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
          ...editableEntities.map(({ key }) => ({
            from: `./entity-schema-bindings.${key}.gen`,
            typeOnly: true,
            names: [`${key}SchemaBindings`],
          })),
        ],
        consts: [
          {
            name: "generatedEditableEntities",
            value: editableEntities.map(({ key }) => key),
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
            target: `EditValidationOutputsMap<{ ${editableEntities.map(({ key }) => `readonly ${key}: typeof ${key}SchemaBindings`).join("; ")} }>`,
          },
        ],
      }),
    },
    {
      relativePath:
        "apps/web/src/server/generated/entity-write-bindings.gen.ts",
      source: tsModule({
        imports: [
          {
            from: "~/server/entity-kernel/repo/stored-writes",
            names: ["buildEntityStoredWrites"],
          },
          ...writeImports,
        ],
        consts: [
          {
            name: "storedWriteSpecs",
            exported: false,
            value: writeSpecs,
          },
        ],
        bindings: [
          {
            name: "ENTITY_STORED_WRITES",
            factory: "buildEntityStoredWrites",
            args: [tsReference("storedWriteSpecs")],
          },
        ],
      }),
    },
    {
      relativePath: "apps/web/src/server/generated/entity-bindings.gen.ts",
      source: tsModule({
        imports: [
          {
            from: "~/entity/model/binding-contracts",
            names: [
              "buildBulkUpdateCommandFactory",
              "buildCreateCommandSchema",
              "buildEntityCrudBindings",
              "buildGetResultSchema",
              "buildListResultSchema",
              "buildMergeResultSchema",
              "buildMutationResultSchema",
              "buildUpdateCommandSchema",
            ],
          },
          {
            from: "~/entity/model/binding-contracts",
            typeOnly: true,
            names: ["EntitySchemaBindingKey", "ExactType"],
          },
          ...schemaEntitySpecs.map(({ key }) => ({
            from: `~/entity/generated/entity-schema-bindings.${key}.gen`,
            names: [`${key}SchemaBindings`, `${key}RepositoryReadSchema`],
          })),
        ],
        consts: [
          {
            name: "ENTITY_SCHEMA_BINDINGS",
            value: Object.fromEntries(
              schemaEntitySpecs.map(({ key }) => [
                key,
                tsReference(`${key}SchemaBindings`),
              ]),
            ),
          },
          {
            name: "ENTITY_REPOSITORY_READ_SCHEMAS",
            value: Object.fromEntries(
              schemaEntitySpecs.map(({ key }) => [
                key,
                tsReference(`${key}RepositoryReadSchema`),
              ]),
            ),
          },
          {
            name: "shortcodeEntities",
            exported: false,
            value: entities
              .filter((entity) => entity.shortcode !== null)
              .map(({ key }) => key),
          },
          {
            name: "createEntities",
            exported: false,
            value: writeActionEntities("create"),
          },
          {
            name: "updateEntities",
            exported: false,
            value: writeActionEntities("update"),
          },
          {
            name: "mcpCreateEntities",
            exported: false,
            value: writeActionEntities("create", true),
          },
          {
            name: "mcpUpdateEntities",
            exported: false,
            value: writeActionEntities("update", true),
          },
          {
            name: "bulkUpdateEntities",
            exported: false,
            value: bulkUpdateEntities,
          },
          {
            name: "mcpBulkUpdateEntities",
            exported: false,
            value: mcpBulkUpdateEntities,
          },
          {
            name: "createResultSpec",
            exported: false,
            value: {
              action: "create",
              entities: writeActionEntities("create"),
            },
          },
          {
            name: "updateResultSpec",
            exported: false,
            value: {
              action: "update",
              entities: writeActionEntities("update"),
            },
          },
          {
            name: "getResultSpec",
            exported: false,
            value: {
              projection: "detail",
              entities: queryActionEntities("get"),
            },
          },
          {
            name: "listResultSpec",
            exported: false,
            value: {
              projection: "list",
              entities: queryActionEntities("list"),
              treeEntities,
            },
          },
          {
            name: "mergeResultSpec",
            exported: false,
            value: { projection: "output", entities: mergeActionEntities() },
          },
          {
            name: "mcpGetResultSpec",
            exported: false,
            value: {
              projection: "mcpDetail",
              entities: queryActionEntities("get", true),
            },
          },
          {
            name: "mcpListResultSpec",
            exported: false,
            value: {
              projection: "mcpList",
              entities: queryActionEntities("list", true),
              treeEntities,
            },
          },
          {
            name: "mcpCreateResultSpec",
            exported: false,
            value: {
              action: "create",
              entities: writeActionEntities("create", true),
            },
          },
          {
            name: "mcpUpdateResultSpec",
            exported: false,
            value: {
              action: "update",
              entities: writeActionEntities("update", true),
            },
          },
          {
            name: "mcpMergeResultSpec",
            exported: false,
            value: {
              projection: "mcpOutput",
              entities: mergeActionEntities(true),
            },
          },
        ],
        bindings: [
          {
            name: "ENTITY_BINDINGS",
            factory: "buildEntityCrudBindings",
            args: [
              tsReference("ENTITY_SCHEMA_BINDINGS"),
              tsReference("shortcodeEntities"),
            ],
          },
          {
            name: "generatedEntityCreateCommandSchema",
            factory: "buildCreateCommandSchema",
            args: [
              tsReference("ENTITY_SCHEMA_BINDINGS"),
              tsReference("createEntities"),
            ],
          },
          {
            name: "generatedEntityUpdateCommandSchema",
            factory: "buildUpdateCommandSchema",
            args: [
              tsReference("ENTITY_SCHEMA_BINDINGS"),
              tsReference("updateEntities"),
            ],
          },
          {
            name: "generatedMcpEntityCreateCommandSchema",
            factory: "buildCreateCommandSchema",
            args: [
              tsReference("ENTITY_SCHEMA_BINDINGS"),
              tsReference("mcpCreateEntities"),
            ],
          },
          {
            name: "generatedMcpEntityUpdateCommandSchema",
            factory: "buildUpdateCommandSchema",
            args: [
              tsReference("ENTITY_SCHEMA_BINDINGS"),
              tsReference("mcpUpdateEntities"),
            ],
          },
          {
            name: "generatedEntityBulkUpdateCommandSchema",
            factory: "buildBulkUpdateCommandFactory",
            args: [
              tsReference("ENTITY_SCHEMA_BINDINGS"),
              tsReference("bulkUpdateEntities"),
            ],
          },
          {
            name: "generatedMcpEntityBulkUpdateCommandSchema",
            factory: "buildBulkUpdateCommandFactory",
            args: [
              tsReference("ENTITY_SCHEMA_BINDINGS"),
              tsReference("mcpBulkUpdateEntities"),
            ],
          },
          {
            name: "generatedEntityMutationCreateResultSchema",
            factory: "buildMutationResultSchema",
            args: [tsReference("createResultSpec")],
          },
          {
            name: "generatedEntityMutationUpdateResultSchema",
            factory: "buildMutationResultSchema",
            args: [tsReference("updateResultSpec")],
          },
          {
            name: "generatedEntityGetResultSchema",
            factory: "buildGetResultSchema",
            args: [tsReference("getResultSpec")],
          },
          {
            name: "generatedEntityListResultSchema",
            factory: "buildListResultSchema",
            args: [tsReference("listResultSpec")],
          },
          {
            name: "generatedEntityMergeResultSchema",
            factory: "buildMergeResultSchema",
            args: [tsReference("mergeResultSpec")],
          },
          {
            name: "generatedMcpEntityGetResultSchema",
            factory: "buildGetResultSchema",
            args: [tsReference("mcpGetResultSpec")],
          },
          {
            name: "generatedMcpEntityListResultSchema",
            factory: "buildListResultSchema",
            args: [tsReference("mcpListResultSpec")],
          },
          {
            name: "generatedMcpEntityMutationCreateResultSchema",
            factory: "buildMutationResultSchema",
            args: [tsReference("mcpCreateResultSpec")],
          },
          {
            name: "generatedMcpEntityMutationUpdateResultSchema",
            factory: "buildMutationResultSchema",
            args: [tsReference("mcpUpdateResultSpec")],
          },
          {
            name: "generatedMcpEntityMergeResultSchema",
            factory: "buildMergeResultSchema",
            args: [tsReference("mcpMergeResultSpec")],
          },
        ],
        types: [
          {
            name: "EntitySchemaBindingMap",
            target: "ExactType<typeof ENTITY_SCHEMA_BINDINGS>",
          },
          {
            name: "EntitySchemaBindingEntity",
            target: "EntitySchemaBindingKey<typeof ENTITY_SCHEMA_BINDINGS>",
          },
        ],
      }),
    },
  ];
};
