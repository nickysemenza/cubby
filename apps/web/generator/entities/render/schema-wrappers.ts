import { pascalCase } from "@cubby/shared/text-case";
import { tsModule, tsReference } from "../../artifacts.ts";
import { entityContractName } from "../contracts.ts";
import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";

/** Public contracts have one standard surface; domain modules compose only their refinements. */
export const renderSchemaWrapperArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] =>
  entities
    .filter((entity) => entity.contract !== null)
    .map((entity) => {
      const name = entityContractName(entity.key);
      // Domain write refinements keep their declared owner. Publishing a second
      // unrefined schema under the standard name would bypass those contracts.
      const ordinaryInput = (operation: "create" | "update") =>
        entity.contract?.[operation]?.module ===
        `@cubby/schemas/entity-contracts/${entity.key}`;
      const create = ordinaryInput("create");
      const update = ordinaryInput("update");
      const publicInputs = [
        ...(create ? [`${name}CreateInput`] : []),
        ...(update ? [`${name}UpdateData`] : []),
        `${name}FilterFields`,
      ];
      const values = [
        ...publicInputs.filter((value) => !value.endsWith("FilterFields")),
        `${name}Out`,
        `${name}ListItemOut`,
        `${name}DetailOut`,
        `${name}McpOut`,
        `${name}McpListItemOut`,
        `${name}McpDetailOut`,
      ];
      return {
        relativePath: `packages/schemas/src/generated/entities/${entity.key}.gen.ts`,
        source: tsModule({
          imports: [
            {
              from: "../../entity-contract-helpers",
              names: [
                "objectSchema",
                ...(update ? ["compileUpdateInputSchema"] : []),
              ],
            },
            {
              from: "../../entity-contract-helpers",
              typeOnly: true,
              names: ["SchemaOutput"],
            },
            {
              from: `../entity-contracts.${entity.key}.gen`,
              names: publicInputs,
            },
            {
              from: `../entity-field-envelopes.${entity.key}.gen`,
              names: [`${entity.key}FieldEnvelopeSchemas`],
            },
          ],
          consts: [
            ...(update
              ? [{ name: "entityKey", exported: false, value: entity.key }]
              : []),
            {
              name: `${name}Out`,
              value: tsReference(`${entity.key}FieldEnvelopeSchemas`, "output"),
            },
            {
              name: `${name}ListItemOut`,
              value: tsReference(`${entity.key}FieldEnvelopeSchemas`, "list"),
            },
            {
              name: `${name}DetailOut`,
              value: tsReference(`${entity.key}FieldEnvelopeSchemas`, "detail"),
            },
            {
              name: `${name}McpOut`,
              value: tsReference(
                `${entity.key}FieldEnvelopeSchemas`,
                "mcpOutput",
              ),
            },
            {
              name: `${name}McpListItemOut`,
              value: tsReference(
                `${entity.key}FieldEnvelopeSchemas`,
                "mcpList",
              ),
            },
            {
              name: `${name}McpDetailOut`,
              value: tsReference(
                `${entity.key}FieldEnvelopeSchemas`,
                "mcpDetail",
              ),
            },
          ],
          bindings: [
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
          ],
          types: [
            {
              name: `${pascalCase(name)}Filters`,
              target: `SchemaOutput<typeof ${name}FiltersSchema>`,
            },
            ...values.map((value) => ({
              name: pascalCase(value),
              target: `SchemaOutput<typeof ${value}>`,
            })),
            ...(update
              ? [
                  {
                    name: `${pascalCase(name)}UpdateInput`,
                    target: `SchemaOutput<typeof ${name}UpdateInput>`,
                  },
                ]
              : []),
          ],
          exports: [
            {
              from: `../entity-contracts.${entity.key}.gen`,
              names: publicInputs,
            },
          ],
        }),
      };
    });
