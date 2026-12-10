import { pascalCase } from "@cubby/shared/text-case";
import { tsModule, tsReference } from "../../artifacts.ts";
import type { UsedGeneratedImports } from "../../used-imports.ts";
import { entityContractName } from "../contracts.ts";
import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";

const entitySelfWrapperUsed = (entity: CompiledEntity): Set<string> => {
  const used = new Set<string>();
  const moduleName = `@cubby/schemas/entities/${entity.key}`;
  const refs = [
    entity.contract?.create,
    entity.contract?.update,
    entity.contract?.output,
    entity.contract?.list,
    entity.contract?.detail,
    entity.contract?.mcpOutput,
    entity.contract?.mcpList,
    entity.contract?.mcpDetail,
    entity.filterSchema,
  ];
  for (const ref of refs) {
    if (ref?.module === moduleName) used.add(ref.export);
  }
  return used;
};

/** Public contracts have one standard surface; domain modules compose only their refinements. */
export const renderSchemaWrapperArtifacts = (
  entities: readonly CompiledEntity[],
  usedImports?: UsedGeneratedImports,
): {
  readonly artifacts: EntityArtifacts[];
  readonly neededContractImports: ReadonlyMap<string, ReadonlySet<string>>;
} => {
  const artifacts: EntityArtifacts[] = [];
  const neededContractImports = new Map<string, Set<string>>();

  for (const entity of entities) {
    if (entity.contract === null) continue;
    const name = entityContractName(entity.key);
    const pascal = pascalCase(name);
    // Domain write refinements keep their declared owner. Publishing a second
    // unrefined schema under the standard name would bypass those contracts.
    const ordinaryInput = (operation: "create" | "update") =>
      entity.contract?.[operation]?.module ===
      `@cubby/schemas/entity-contracts/${entity.key}`;
    const create = ordinaryInput("create");
    const update = ordinaryInput("update");

    const scanned = usedImports?.entityWrappers.get(entity.key);
    const selfUsed = entitySelfWrapperUsed(entity);
    const isUsed = (symbol: string): boolean =>
      usedImports === undefined ||
      scanned === null ||
      (scanned?.has(symbol) ?? false) ||
      selfUsed.has(symbol);

    const envelopeSpecs = [
      { name: `${name}Out`, field: "output" },
      { name: `${name}ListItemOut`, field: "list" },
      { name: `${name}DetailOut`, field: "detail" },
      { name: `${name}McpOut`, field: "mcpOutput" },
      { name: `${name}McpListItemOut`, field: "mcpList" },
      { name: `${name}McpDetailOut`, field: "mcpDetail" },
    ] as const;

    const consts: Array<{
      name: string;
      value: unknown;
      exported?: boolean;
    }> = [];
    const bindings: Array<{
      name: string;
      factory: string;
      args: readonly ReturnType<typeof tsReference>[];
      exported?: boolean;
    }> = [];
    const types: Array<{ name: string; target: string }> = [];
    const contractImportNames = new Set<string>();
    const contractExportNames = new Set<string>();

    let usesEnvelopeSchemas = false;
    for (const spec of envelopeSpecs) {
      const typeName = pascalCase(spec.name);
      const wantValue = isUsed(spec.name);
      const wantType = isUsed(typeName);
      if (wantValue || wantType) {
        usesEnvelopeSchemas = true;
        consts.push({
          name: spec.name,
          value: tsReference(`${entity.key}FieldEnvelopeSchemas`, spec.field),
          ...(wantValue ? {} : { exported: false }),
        });
      }
      if (wantType) {
        types.push({
          name: typeName,
          target: `SchemaOutput<typeof ${spec.name}>`,
        });
      }
    }

    let usesCompileUpdate = false;
    if (update) {
      const updateInputName = `${name}UpdateInput`;
      const updateInputType = `${pascal}UpdateInput`;
      const wantValue = isUsed(updateInputName);
      const wantType = isUsed(updateInputType);
      if (wantValue || wantType) {
        usesCompileUpdate = true;
        consts.unshift({
          name: "entityKey",
          exported: false,
          value: entity.key,
        });
        contractImportNames.add(`${name}UpdateData`);
        bindings.push({
          name: updateInputName,
          factory: "compileUpdateInputSchema",
          args: [tsReference("entityKey"), tsReference(`${name}UpdateData`)],
          ...(wantValue ? {} : { exported: false }),
        });
      }
      if (wantType) {
        types.push({
          name: updateInputType,
          target: `SchemaOutput<typeof ${updateInputName}>`,
        });
      }
    }

    let usesObjectSchema = false;
    const filtersSchemaName = `${name}FiltersSchema`;
    const filtersTypeName = `${pascal}Filters`;
    const wantFiltersValue = isUsed(filtersSchemaName);
    const wantFiltersType = isUsed(filtersTypeName);
    if (wantFiltersValue || wantFiltersType) {
      usesObjectSchema = true;
      contractImportNames.add(`${name}FilterFields`);
      bindings.push({
        name: filtersSchemaName,
        factory: "objectSchema",
        args: [tsReference(`${name}FilterFields`)],
        ...(wantFiltersValue ? {} : { exported: false }),
      });
    }
    if (wantFiltersType) {
      types.push({
        name: filtersTypeName,
        target: `SchemaOutput<typeof ${filtersSchemaName}>`,
      });
    }

    if (create) {
      const createInputName = `${name}CreateInput`;
      const createInputType = `${pascal}CreateInput`;
      if (isUsed(createInputName)) contractExportNames.add(createInputName);
      if (isUsed(createInputType)) {
        contractImportNames.add(createInputName);
        types.push({
          name: createInputType,
          target: `SchemaOutput<typeof ${createInputName}>`,
        });
      }
    }

    if (update) {
      const updateDataName = `${name}UpdateData`;
      const updateDataType = `${pascal}UpdateData`;
      if (isUsed(updateDataName)) contractExportNames.add(updateDataName);
      if (isUsed(updateDataType)) {
        contractImportNames.add(updateDataName);
        types.push({
          name: updateDataType,
          target: `SchemaOutput<typeof ${updateDataName}>`,
        });
      }
    }

    const filterFieldsName = `${name}FilterFields`;
    if (isUsed(filterFieldsName)) contractExportNames.add(filterFieldsName);

    const allContractRefs = new Set([
      ...contractImportNames,
      ...contractExportNames,
    ]);
    if (allContractRefs.size > 0) {
      neededContractImports.set(entity.key, allContractRefs);
    }

    if (
      consts.length === 0 &&
      bindings.length === 0 &&
      types.length === 0 &&
      contractExportNames.size === 0
    ) {
      continue;
    }

    const helperNames = [
      ...(usesObjectSchema ? ["objectSchema"] : []),
      ...(usesCompileUpdate ? ["compileUpdateInputSchema"] : []),
    ];

    artifacts.push({
      relativePath: `packages/schemas/src/generated/entities/${entity.key}.gen.ts`,
      source: tsModule({
        imports: [
          ...(helperNames.length > 0
            ? [{ from: "../../entity-contract-helpers", names: helperNames }]
            : []),
          ...(types.length > 0
            ? [
                {
                  from: "../../entity-contract-helpers",
                  typeOnly: true,
                  names: ["SchemaOutput"],
                },
              ]
            : []),
          ...(contractImportNames.size > 0
            ? [
                {
                  from: `../entity-contracts.${entity.key}.gen`,
                  names: [...contractImportNames].sort(),
                },
              ]
            : []),
          ...(usesEnvelopeSchemas
            ? [
                {
                  from: `../entity-field-envelopes.${entity.key}.gen`,
                  names: [`${entity.key}FieldEnvelopeSchemas`],
                },
              ]
            : []),
        ],
        consts,
        bindings,
        types,
        exports:
          contractExportNames.size > 0
            ? [
                {
                  from: `../entity-contracts.${entity.key}.gen`,
                  names: [...contractExportNames].sort(),
                },
              ]
            : [],
      }),
    });
  }

  return { artifacts, neededContractImports };
};
