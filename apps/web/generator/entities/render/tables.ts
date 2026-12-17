import { getTableName, is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { generatedHeader, rawSource } from "../../artifacts.ts";
import type {
  CompiledEntity,
  CompiledEntityTable,
  EntityArtifacts,
  EntityTableColumn,
  EntityTableIndex,
  EntityTableRelation,
  EntityStorageField,
} from "../declarations.ts";
import { declarationModules, EntityDeclarationError } from "../declarations.ts";
import { sqlTemplate } from "../table-storage.ts";
import {
  renderStorageColumn,
  referencedImports,
  storageColumnImportsFor,
} from "./columns.ts";

/**
 * To-many relations into soft-deletable tables load live rows only, so nested
 * reads never repeat the liveness filter. To-one relations stay unfiltered: a
 * deleted parent still resolves, and readers decide how to present it.
 */
const liveRelationWhere = "where: { deletedAt: { isNull: true } }";

type TabledEntity = CompiledEntity & { table: CompiledEntityTable };

const declaredColumnTypeImports = (
  tables: readonly TabledEntity[],
  imports = new Map<string, Set<string>>(),
): Map<string, Set<string>> => {
  for (const { table, fieldModel } of tables)
    for (const { type } of [...table.columns, ...fieldModel.storage]) {
      if (type == null) continue;
      const names = imports.get(type.module) ?? new Set<string>();
      names.add(type.export);
      imports.set(type.module, names);
    }
  return imports;
};

const renderTypeImports = (
  imports: ReadonlyMap<string, ReadonlySet<string>>,
): string =>
  [...imports]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(
      ([module, names]) =>
        `import type { ${[...names].sort().join(", ")} } from ${JSON.stringify(module)};\n`,
    )
    .join("");

// Compilation ownership roots; actual FK dependencies determine the closed group.
const identityStorageRoots = ["product", "vendor"] as const;

const tableDependencyClosure = (
  entities: readonly CompiledEntity[],
  roots: readonly string[],
): readonly TabledEntity[] => {
  const tables = new Map(
    entities
      .filter((entity): entity is TabledEntity => entity.table !== null)
      .map((entity) => [entity.key, entity]),
  );
  const owned = new Set(roots.filter((key) => tables.has(key)));
  for (const key of owned) {
    const entity = tables.get(key)!;
    const dependencies = [
      ...entity.fieldModel.storage.map((field) => field.reference),
      ...entity.table.columns.map((column) => column.reference),
      ...entity.table.foreignKeys.map((key) => key.table),
    ];
    for (const target of dependencies) {
      if (target === null) continue;
      if (!tables.has(target))
        throw new Error(
          `Storage table group ${key} has an external FK to ${target}.`,
        );
      owned.add(target);
    }
  }
  return entities.filter(
    (entity): entity is TabledEntity =>
      owned.has(entity.key) && entity.table !== null,
  );
};

const columnBuilders = {
  text: "text",
  "text-array": "text",
  boolean: "boolean",
  identifier: "uuid",
  integer: "integer",
  timestamp: "timestamp",
  timestamptz: "timestamp",
  json: "jsonb",
} as const;

const renderTableColumn = (column: EntityTableColumn) => {
  const name = JSON.stringify(column.key);
  let expression =
    column.kind === "timestamptz"
      ? `timestamp(${name},{mode:"date",withTimezone:true})`
      : column.kind === "timestamp"
        ? `timestamp(${name},{mode:"date"})`
        : column.kind === "text-array"
          ? `text(${name}).array()`
          : `${columnBuilders[column.kind]}(${name})`;
  if (column.notNull) expression += ".notNull()";
  if (column.type !== null) expression += `.$type<${column.type.export}>()`;
  if (column.defaultValue !== null)
    expression += `.default(${JSON.stringify(column.defaultValue)})`;
  return `${name}:${expression}`;
};

const renderIndex = (index: EntityTableIndex) => {
  const parts = index.on.map((part) =>
    "sql" in part
      ? sqlTemplate(part.sql)
      : `table.${part.column}${part.desc ? ".desc()" : ""}`,
  );
  const builder = `${index.unique ? "uniqueIndex" : "index"}(${JSON.stringify(index.name)})`;
  const columns =
    index.using === "gin"
      ? `.using("gin", ${parts.join(", ")})`
      : `.on(${parts.join(", ")})`;
  const where =
    index.where === null ? "" : `.where(${sqlTemplate(index.where)})`;
  const options = index.fastupdate === false ? `.with({fastupdate:"off"})` : "";
  return `${builder}${columns}${options}${where}`;
};

const renderTable = (
  entity: TabledEntity,
  exportOf: (entity: string) => string,
) => {
  const { table } = entity;
  const columns = [
    ...entity.fieldModel.storage.map((field) =>
      renderStorageColumn(entity, field),
    ),
    ...table.columns.map((column) => renderTableColumn(column)),
  ];
  const hasShortcode = entity.fieldModel.storage.some(
    ({ key }) => key === "shortcode",
  );
  const columnReferences = [
    ...entity.fieldModel.storage.flatMap((field) =>
      field.reference === null
        ? []
        : [
            {
              key: field.key,
              column: field.column,
              target:
                field.reference === "user" ? "user" : exportOf(field.reference),
              targetColumn: field.referenceOptions?.column ?? "id",
              onDelete: field.referenceOptions?.onDelete,
              onUpdate: field.referenceOptions?.onUpdate,
            },
          ],
    ),
    ...table.columns.flatMap((column) =>
      column.reference === null
        ? []
        : [
            {
              key: column.key,
              column: column.key,
              target:
                column.reference === "user"
                  ? "user"
                  : exportOf(column.reference),
              targetColumn: "id",
              onDelete: undefined,
              onUpdate: undefined,
            },
          ],
    ),
  ];
  const constraints = [
    ...columnReferences.map(
      (ref) =>
        `foreignKey({name: [${JSON.stringify(table.name)}, ${JSON.stringify(ref.column)}, getTableName(${ref.target}), ${JSON.stringify(ref.targetColumn)}, "fk"].join("_").slice(0,63), columns:[table.${ref.key}], foreignColumns:[${ref.target}.${ref.targetColumn}]})${ref.onDelete ? `.onDelete(${JSON.stringify(ref.onDelete)})` : ""}${ref.onUpdate ? `.onUpdate(${JSON.stringify(ref.onUpdate)})` : ""}`,
    ),

    // Whole-table on purpose, soft-deleted rows included: a code is never
    // reused, so a deleted row's code stays a permanent tombstone. A partial
    // `deletedAt IS NULL` index would hand it to a second entity.
    ...(hasShortcode
      ? [
          `uniqueIndex(${JSON.stringify(`${table.name}_shortcode_unique`)}).on(table.shortcode)`,
          `entityIdentityFk(${JSON.stringify(table.name)}, table)`,
        ]
      : []),
    ...table.indexes.map(renderIndex),
    ...table.uniqueKeys.map(
      (key) =>
        `unique(${JSON.stringify(key.name)}).on(${key.columns.map((column) => `table.${column}`).join(",")})`,
    ),
    ...table.checks.map(
      (check) =>
        `check(${JSON.stringify(check.name)}, ${check.bare ? `sql.raw(${JSON.stringify(check.sql)})` : sqlTemplate(check.sql)})`,
    ),
    ...table.foreignKeys.map(
      (key) =>
        `foreignKey({ name: ${JSON.stringify(key.name)}, columns: [${key.columns.map((column) => `table.${column}`).join(",")}], foreignColumns: [${key.references.map((column) => `${exportOf(key.table)}.${column}`).join(",")}] })${key.onDelete ? `.onDelete(${JSON.stringify(key.onDelete)})` : ""}${key.onUpdate ? `.onUpdate(${JSON.stringify(key.onUpdate)})` : ""}`,
    ),
  ];
  return `export const ${table.exportName} = pgTable(${JSON.stringify(table.name)}, {${columns.join(",")}}, (${constraints.some((constraint) => /\btable\b/.test(constraint)) ? "table" : "_table"}): PgTableExtraConfigValue[] => [${constraints.join(",")}]);`;
};

const renderRelations = (
  table: CompiledEntityTable,
  exportOf: (entity: string) => string,
  storage: readonly EntityStorageField[],
  softDeleted: ReadonlySet<string>,
  reverseMany: ReadonlySet<string>,
) => {
  const targetOf = (relation: EntityTableRelation) =>
    "entity" in relation.target
      ? exportOf(relation.target.entity)
      : relation.target.table;
  const entries = table.relations.map((relation) => {
    const target = targetOf(relation);
    const config = [
      ...(relation.kind === "one" && relation.fields.length > 0
        ? [
            `from: [${relation.fields.map((field) => `r.${table.exportName}.${field}`).join(", ")}]`,
            `to: [${relation.references.map((column) => `r.${target}.${column}`).join(", ")}]`,
            ...(relation.fields.every(
              (field) =>
                table.columns.find((column) => column.key === field)?.notNull ??
                storage.find((column) => column.key === field)?.nullable ===
                  false,
            )
              ? ["optional: false"]
              : []),
          ]
        : []),
      ...(relation.relationName === null
        ? []
        : [`alias: ${JSON.stringify(relation.relationName)}`]),
      ...(relation.kind === "many" && softDeleted.has(target)
        ? [liveRelationWhere]
        : []),
    ];
    return `${relation.name}: r.${relation.kind}.${target}({ ${config.join(", ")} })`;
  });
  // Every declared reference column also gets a to-one relation, named after
  // the column without its `Id` suffix, unless a declared relation covers it,
  // the name is taken, or multiple references would make a reverse join ambiguous.
  const taken = new Set([
    ...table.relations.map((relation) => relation.name),
    ...storage.map((field) => field.key),
    ...table.columns.map((column) => column.key),
  ]);
  const covered = new Set(
    table.relations.flatMap((relation) =>
      relation.kind === "one" ? relation.fields : [],
    ),
  );
  const references = [
    ...storage.map((field) => ({
      key: field.key,
      reference: field.reference,
      nullable: field.nullable,
      column: field.referenceOptions?.column ?? "id",
    })),
    ...table.columns.map((column) => ({
      key: column.key,
      reference: column.reference,
      nullable: !column.notNull,
      column: "id",
    })),
  ];
  for (const { key, reference, nullable, column } of references) {
    if (reference === null || covered.has(key) || !key.endsWith("Id")) continue;
    const name = key.slice(0, -2);
    const target = reference === "user" ? "user" : exportOf(reference);
    if (
      taken.has(name) ||
      (reverseMany.has(`${target}->${table.exportName}`) &&
        references.some(
          (other) => other.key !== key && other.reference === reference,
        ))
    )
      continue;
    taken.add(name);
    entries.push(
      `${name}: r.one.${target}({ from: [r.${table.exportName}.${key}], to: [r.${target}.${column}]${nullable ? "" : ", optional: false"} })`,
    );
  }
  return `${table.exportName}: {${entries.join(",")}}`;
};

/** Entity table definitions only; hand-written child/infrastructure tables live under `db/`. */
export const renderEntityTableDefinitionsArtifact = (
  entities: readonly CompiledEntity[],
): string => {
  const tabled = entities.filter(
    (entity): entity is TabledEntity => entity.table !== null,
  );
  const identityTables = tableDependencyClosure(entities, identityStorageRoots);
  const identityKeys = new Set(identityTables.map((entity) => entity.key));
  const identityExports = identityTables.map(
    (entity) => entity.table.exportName,
  );
  const exports = new Map(
    tabled.map((entity) => [entity.key, entity.table.exportName]),
  );
  // Non-entity FK targets resolve to hand-written Drizzle exports from
  // `retained-tables.ts` and are validated against the loaded module in Stage 2.
  const exportOf = (target: string) => exports.get(target) ?? target;
  const entityTableExports = new Set(exports.values());
  const externalTables = [
    ...new Set(
      tabled.flatMap((entity) => [
        ...entity.fieldModel.storage.flatMap(({ reference }) =>
          reference !== null &&
          reference !== "user" &&
          reference !== "entityIdentity" &&
          !exports.has(reference)
            ? [reference]
            : [],
        ),
        ...entity.table.columns.flatMap(({ reference }) =>
          reference !== null &&
          reference !== "user" &&
          reference !== "entityIdentity" &&
          !exports.has(reference)
            ? [reference]
            : [],
        ),
        ...entity.table.foreignKeys.flatMap(({ table }) =>
          !entityTableExports.has(table) &&
          table !== "user" &&
          table !== "entityIdentity"
            ? [table]
            : [],
        ),
      ]),
    ),
  ].sort();
  const typeImports = declaredColumnTypeImports(
    tabled.filter((entity) => !identityKeys.has(entity.key)),
  );
  const definitionSource = tabled
    .filter((entity) => !identityKeys.has(entity.key))
    .map((entity) => renderTable(entity, exportOf))
    .join("\n\n");
  const externalTableModules: Readonly<Record<string, string>> = {
    externalSource: "~/server/db/external-identifier-tables",
    imageDerivative: "~/server/db/tables/media",
    imageProcessingSubmission: "~/server/db/tables/media",
    orderMail: "~/server/db/tables/mail",
  };
  const externalImportsByModule = new Map<string, string[]>();
  for (const name of externalTables) {
    const modulePath =
      externalTableModules[name] ?? "~/server/db/retained-tables";
    const list = externalImportsByModule.get(modulePath) ?? [];
    list.push(name);
    externalImportsByModule.set(modulePath, list);
  }
  const retainedImports = [...externalImportsByModule.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([modulePath, names]) =>
        `import { ${names.join(", ")} } from "${modulePath}";\n`,
    )
    .join("");
  const sharedImports =
    'import { user } from "~/server/db/auth.schema";\n' +
    'import { entityIdentity, entityIdentityFk } from "~/server/db/entity-identity-schema";\n';
  return rawSource(
    generatedHeader +
      storageColumnImportsFor(
        definitionSource,
        renderTypeImports(typeImports),
      ) +
      referencedImports(
        'import { sql, getTableName } from "drizzle-orm";\n' +
          'import { type AnyPgColumn, type PgTableExtraConfigValue, bigint, boolean, check, date, doublePrecision, foreignKey, index, integer, jsonb, pgTable, real, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";\n' +
          sharedImports +
          retainedImports,
        definitionSource,
      ) +
      (identityExports.length
        ? `import { ${identityExports.join(", ")} } from "~/server/generated/identity-storage-tables.gen";\nexport { ${identityExports.join(", ")} };\n`
        : "") +
      "\n" +
      definitionSource +
      "\n",
  );
};

/** Drizzle relations for generated entity tables, using introspected soft-delete sets. */
export const renderEntityTableRelationsArtifact = (
  entities: readonly CompiledEntity[],
  softDeletedTables: ReadonlySet<string>,
): EntityArtifacts => {
  const tabled = entities.filter(
    (entity): entity is TabledEntity => entity.table !== null,
  );
  const exports = new Map(
    tabled.map((entity) => [entity.key, entity.table.exportName]),
  );
  const exportOf = (target: string) => exports.get(target) ?? target;
  const softDeleted = new Set<string>([
    ...tabled
      .filter(({ table, fieldModel }) =>
        [...table.columns, ...fieldModel.storage].some(
          (column) => column.key === "deletedAt",
        ),
      )
      .map(({ table }) => table.exportName),
    ...softDeletedTables,
  ]);
  const reverseMany = new Set(
    tabled.flatMap(({ table }) =>
      table.relations.flatMap((relation) =>
        relation.kind === "many"
          ? [`${table.exportName}->${relation.target.table}`]
          : [],
      ),
    ),
  );
  const relationSource = tabled
    .map(({ table, fieldModel }) =>
      renderRelations(
        table,
        exportOf,
        fieldModel.storage,
        softDeleted,
        reverseMany,
      ),
    )
    .join(",\n");
  return {
    relativePath: "apps/web/src/server/generated/entity-tables.gen.ts",
    source: rawSource(
      generatedHeader +
        'export * from "~/server/generated/entity-table-definitions.gen";\n' +
        'import type { RelationsBuilder, ExtractTablesFromSchema } from "drizzle-orm";\n' +
        'import * as definitions from "~/server/generated/entity-table-definitions.gen";\n' +
        'import * as retained from "~/server/db/retained-tables";\n' +
        "export const relationTables = {...definitions, ...retained};\n" +
        "export const generatedRelations = (r: RelationsBuilder<ExtractTablesFromSchema<typeof relationTables>>) => ({\n" +
        relationSource +
        "\n});\n" +
        "/** Each record an EntityAttachment row may name, one per entity that declares image storage. */\n" +
        "export const generatedAttachmentOwnerRelations = (r: RelationsBuilder<ExtractTablesFromSchema<typeof relationTables>>) => ({\n" +
        tabled
          .filter((entity) => entity.descriptor.imageStorage !== false)
          .map(
            ({ key, table }) =>
              `  ${key}: r.one.${table.exportName}({ from: [r.entityAttachment.entityId], to: [r.${table.exportName}.id] })`,
          )
          .join(",\n") +
        "\n});\n",
    ),
  };
};

/** Type-only FK edges of non-entity Drizzle tables for `relationship-catalog.ts`. */
export const renderChildEdgesArtifact = (
  entities: readonly CompiledEntity[],
  schemaModule: Record<string, unknown>,
): EntityArtifacts => {
  const entityTableNames = new Set(
    entities.flatMap((entity) => (entity.table ? [entity.table.name] : [])),
  );
  const edges = new Map<string, { key: string; from: string; to: string }>();
  for (const value of Object.values(schemaModule)) {
    if (!is(value, PgTable)) continue;
    const config = getTableConfig(value);
    if (entityTableNames.has(config.name)) continue;
    for (const fk of config.foreignKeys) {
      const ref = fk.reference();
      const target = getTableName(ref.foreignTable);
      for (const column of ref.columns) {
        const key = `${config.name}.${column.name}`;
        edges.set(`${key}->${target}`, { key, from: config.name, to: target });
      }
    }
  }
  const members = [...edges.values()]
    .sort((a, b) => `${a.key}\0${a.to}`.localeCompare(`${b.key}\0${b.to}`))
    .map(
      ({ key, from, to }) =>
        `  | { key: ${JSON.stringify(key)}; from: ${JSON.stringify(from)}; to: ${JSON.stringify(to)} }`,
    );
  const body = members.length
    ? `export type ChildTableEdge =\n${members.join("\n")};\n`
    : "export type ChildTableEdge = never;\n";
  const definitions = entities.map(({ key }) => {
    const declaration = declarationModules.get(key);
    if (!declaration)
      throw new EntityDeclarationError(`Missing declaration for ${key}`);
    return `  | typeof import(${JSON.stringify(declaration.path)}).definition`;
  });
  return {
    relativePath: "packages/schemas/src/entity-definitions/child-edges.gen.ts",
    source: rawSource(
      generatedHeader +
        body +
        `
export type EntityDefinitions =
${definitions.join("\n")};\n`,
    ),
  };
};

/** Canonical FK-closed definitions; relations remain in the full assembly. */
export const renderIdentityStorageTablesArtifact = (
  entities: readonly CompiledEntity[],
): string => {
  const tables = tableDependencyClosure(entities, identityStorageRoots);
  const names = new Map(
    tables.map((entity) => [entity.key, entity.table.exportName]),
  );
  const source = tables
    .map((entity) =>
      renderTable(entity, (target) => {
        const name = names.get(target);
        if (!name)
          throw new Error(
            `Identity storage references unowned table ${target}.`,
          );
        return name;
      }),
    )
    .join("\n\n");
  return rawSource(
    generatedHeader +
      storageColumnImportsFor(
        source,
        renderTypeImports(declaredColumnTypeImports(tables)),
      ) +
      'import { sql, getTableName } from "drizzle-orm";\n' +
      referencedImports(
        'import { type AnyPgColumn, type PgTableExtraConfigValue, bigint, boolean, check, date, doublePrecision, foreignKey, index, integer, jsonb, pgTable, real, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";\n',
        source,
      ) +
      'import { entityIdentityFk } from "~/server/db/entity-identity-schema";\n\n' +
      source +
      "\n",
  );
};
