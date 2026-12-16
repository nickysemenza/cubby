import { pascalCase } from "@cubby/schemas/values/text-case";
import { tsModule, tsReference } from "../../artifacts.ts";
import { entityContractName } from "../contracts.ts";
import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";

/** Public contracts have one standard surface; domain modules compose only their refinements. */
export const renderSchemaWrapperArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] =>
  entities.flatMap((entity) => {
    if (entity.contract === null) return [];
    const name = entityContractName(entity.key);
    const pascal = pascalCase(name);
    // Domain write refinements keep their declared owner. Publishing a second
    // unrefined schema under the standard name would bypass those contracts.
    const ordinaryInput = (operation: "create" | "update") =>
      entity.contract?.[operation]?.module ===
      `@cubby/schemas/entity-contracts/${entity.key}`;
    const create = ordinaryInput("create");
    const update = ordinaryInput("update");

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
    }> = [
      ...(update
        ? [{ name: "entityKey", exported: false, value: entity.key }]
        : []),
      ...envelopeSpecs.map((spec) => ({
        name: spec.name,
        value: tsReference(`${entity.key}FieldEnvelopeSchemas`, spec.field),
      })),
    ];

    const bindings = [
      ...(update
        ? [
            {
              name: `${name}UpdateInput`,
              factory: "compileUpdateInputSchema",
              args: [
                tsReference("entityKey"),
                tsReference(`${name}UpdateData`),
              ],
            },
          ]
        : []),
      {
        name: `${name}FiltersSchema`,
        factory: "objectSchema",
        args: [tsReference(`${name}FilterFields`)],
      },
    ];

    const types = [
      ...envelopeSpecs.map((spec) => ({
        name: pascalCase(spec.name),
        target: `SchemaOutput<typeof ${spec.name}>`,
      })),
      ...(update
        ? [
            {
              name: `${pascal}UpdateInput`,
              target: `SchemaOutput<typeof ${name}UpdateInput>`,
            },
            {
              name: `${pascal}UpdateData`,
              target: `SchemaOutput<typeof ${name}UpdateData>`,
            },
          ]
        : []),
      {
        name: `${pascal}Filters`,
        target: `SchemaOutput<typeof ${name}FiltersSchema>`,
      },
      ...(create
        ? [
            {
              name: `${pascal}CreateInput`,
              target: `SchemaOutput<typeof ${name}CreateInput>`,
            },
          ]
        : []),
    ];

    const contractImportNames = [
      `${name}FilterFields`,
      ...(create ? [`${name}CreateInput`] : []),
      ...(update ? [`${name}UpdateData`] : []),
    ];
    const contractExportNames = [...contractImportNames];
    const helperNames = [
      "objectSchema",
      ...(update ? ["compileUpdateInputSchema"] : []),
    ];

    return [
      {
        relativePath: `packages/schemas/src/generated/entities/${entity.key}.gen.ts`,
        source: tsModule({
          imports: [
            { from: "../../entity-contract-helpers", names: helperNames },
            {
              from: "../../entity-contract-helpers",
              typeOnly: true,
              names: ["SchemaOutput"],
            },
            {
              from: `../entity-contracts.${entity.key}.gen`,
              names: contractImportNames,
            },
            {
              from: `../entity-field-envelopes.${entity.key}.gen`,
              names: [`${entity.key}FieldEnvelopeSchemas`],
            },
          ],
          consts,
          bindings,
          types,
          exports: [
            {
              from: `../entity-contracts.${entity.key}.gen`,
              names: contractExportNames,
            },
          ],
        }),
      },
    ];
  });
