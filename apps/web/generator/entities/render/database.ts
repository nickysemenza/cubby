import { tsModule, tsReference } from "../../artifacts.ts";
import { stringValue } from "../declarations.ts";
import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";
import {
  renderEntityTableDefinitionsArtifact,
  renderIdentityStorageTablesArtifact,
} from "./tables.ts";
import { renderEntityEdgesArtifact } from "./physical-edges.ts";
import { lowerCamelCase } from "./routes.ts";

export const renderEntityDatabaseArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const definitions = renderEntityTableDefinitionsArtifact(entities);
  const shortcodeTableEntities = entities
    .flatMap((entity) => {
      const { dbTable } = entity.descriptor;
      if (
        entity.shortcode === null ||
        dbTable === null ||
        dbTable === undefined
      )
        return [];
      return [
        {
          key: entity.key,
          dbTable: stringValue(dbTable, `${entity.key}.descriptor.dbTable`),
        },
      ];
    })
    .sort((left, right) => left.key.localeCompare(right.key));
  const shortcodeTableImportNames = [
    ...new Set(
      shortcodeTableEntities.map(({ dbTable }) => lowerCamelCase(dbTable)),
    ),
  ].sort((left, right) => left.localeCompare(right));
  return [
    renderEntityEdgesArtifact(entities),
    {
      relativePath:
        "apps/web/src/server/db/generated/entity-table-definitions.gen.ts",
      source: definitions,
    },
    {
      relativePath:
        "apps/web/src/server/db/generated/identity-storage-tables.gen.ts",
      source: renderIdentityStorageTablesArtifact(entities),
    },
    {
      relativePath: "apps/web/src/server/generated/shortcode-tables.gen.ts",
      source: tsModule({
        imports: [
          {
            from: "~/server/db/generated/entity-table-definitions.gen",
            names: shortcodeTableImportNames,
          },
        ],
        consts: [
          {
            name: "SHORTCODE_TABLE",
            value: Object.fromEntries(
              shortcodeTableEntities.map(({ key, dbTable }) => [
                key,
                tsReference(lowerCamelCase(dbTable)),
              ]),
            ),
          },
        ],
      }),
    },
  ];
};
