import { isServerModule } from "#web/tooling/web-paths.ts";
import type { EdgeDefinition } from "@cubby/schemas/entity-definitions/edges";
import { renderEdgePolicyChecks } from "../edges.ts";
import {
  generatedHeader,
  rawSource,
  tsModule,
  tsReference,
} from "../../artifacts.ts";
import { EntityDeclarationError } from "../declarations.ts";
import type {
  CompiledEntity,
  EntityArtifacts,
  SourceRef,
} from "../declarations.ts";
import { kernelEntitiesFor } from "./shared.ts";

/**
 * A kernel entity's repository port names its `defineRepository(...)`
 * export, which is the kernel binding itself.
 */
const requireRepositoryPort = (entity: CompiledEntity): SourceRef => {
  if (!entity.ports.repository) {
    throw new EntityDeclarationError(
      `${entity.key}: kernel entity must declare extensions.ports.repository.`,
    );
  }
  return entity.ports.repository;
};

/**
 * The runtime kernel-entity binding module (each kernel entity's repository
 * adapter and its `defineEntityOperations` closure), plus a separate
 * type-level check (`EntityPortExportChecks`) that every declared port source
 * reference actually exists on its module — without importing it for real.
 *
 * Per-entity lazy read/report loading lives in `~/server/entity-kernel/plugins`
 * using lazy imports from the same ports as the eager operation bindings.
 *
 * The check lives in its own file that nothing imports: several ports are
 * client modules, and type-importing them from the server bindings tied every
 * server module to the route tree, so any edit re-checked most of the program
 * (`git show 18f8bd430:docs/reports/local-check-performance.md`).
 */
export const renderKernelBindingsArtifacts = (
  entities: readonly CompiledEntity[],
  edges: readonly EdgeDefinition[] = [],
): EntityArtifacts[] => {
  const kernelEntities = kernelEntitiesFor(entities);

  // `capabilities.timeline: "custom"` binds the declared port; `"default"`
  // entities are served by the shared default implementation and stay out.
  const timelineEntities = kernelEntities.filter(
    ({ ports, timeline }) => timeline === "custom" && ports.timeline !== null,
  );

  const portExportChecks = [
    ...new Map(
      entities.flatMap((entity) => {
        const { ports } = entity;
        const refs = [
          ports.repository,
          ports.scaffold,
          ports.reports,
          ports.fieldEnvelope,
          ports.timeline,
          ...entity.relationMutations.flatMap(
            ({ itemSchema, rowSchema, adapter }) => [
              itemSchema,
              rowSchema,
              adapter,
            ],
          ),
          // List-only relation ports (Product purchases) are declared
          // runtime ports too (#2275).
          ...entity.relationLists.flatMap(({ rowSchema, adapter }) => [
            rowSchema,
            adapter,
          ]),
          ...entity.filterDescriptors.flatMap((descriptor) => [
            descriptor.optionsRef,
            descriptor.expandRef,
          ]),
        ].filter((ref): ref is SourceRef => ref !== null);
        return refs.map((ref) => [`${ref.module}#${ref.export}`, ref] as const);
      }),
    ).values(),
  ].sort((left, right) =>
    `${left.module}#${left.export}`.localeCompare(
      `${right.module}#${right.export}`,
    ),
  );
  // A mixed check file joins both programs even though nothing imports it.
  // Keep every export check, rooted in the program that owns its module.
  const portChecks = (server: boolean): EntityArtifacts => {
    const refs = portExportChecks.filter(
      (ref) => isServerModule(ref.module) === server,
    );
    const aliases = new Map(
      [...new Set(refs.map((ref) => ref.module))]
        .sort()
        .map((module, index) => [module, `entityPortModule${index}`]),
    );
    return {
      relativePath: `apps/web/src/${server ? "server" : "entity"}/generated/entity-port-checks.gen.ts`,
      source: rawSource(
        generatedHeader +
          "// Rooted independently in the owning client/server program; nothing imports this file.\n" +
          [...aliases]
            .map(
              ([module, alias]) =>
                `import type * as ${alias} from ${JSON.stringify(module)};`,
            )
            .join("\n") +
          "\n\n/** Every declared module/export reference must exist. */\n" +
          `export type EntityPortExportChecks = readonly [${refs.map((ref) => `typeof ${aliases.get(ref.module)}[${JSON.stringify(ref.export)}]`).join(", ")}];\n` +
          (server ? renderEdgePolicyChecks(edges) : ""),
      ),
    };
  };

  const lazyImport = (port: SourceRef) =>
    `() => import(${JSON.stringify(port.module)}).then(m => m[${JSON.stringify(port.export)}])`;
  const loaders = kernelEntities.map((entity) => {
    const { key, inspector, table, fieldModel, ports } = entity;
    const title = fieldModel.storage.find(
      (field) => field.key === inspector.titleField,
    );
    const titleSql =
      table && title ? `"${table.name}"."${title.column}"::text` : null;
    const reports = ports.reports
      ? `, reports: ${lazyImport(ports.reports)}`
      : "";
    const list = ports.scaffold
      ? `, scaffold: ${lazyImport(ports.scaffold)}, schemas: ${lazyImport({
          module: `~/entity/generated/entity-schema-bindings.${key}.gen`,
          export: `${key}SchemaBindings`,
        })}`
      : "";
    return `${JSON.stringify(key)}: {titleSql: ${JSON.stringify(titleSql)}, load: ${lazyImport(requireRepositoryPort(entity))}${list}${reports}}`;
  });
  const keywords = Object.fromEntries(
    entities
      .filter((entity) => entity.searchKeywords.length)
      .map((entity) => [entity.key, entity.searchKeywords]),
  );
  const resultRoles = Object.fromEntries(
    entities.flatMap((entity) =>
      entity.searchResultRole ? [[entity.key, entity.searchResultRole]] : [],
    ),
  );
  const searchTables = Object.fromEntries(
    entities.flatMap((entity) =>
      entity.descriptor.searchable && entity.table
        ? [[entity.key, entity.table.name]]
        : [],
    ),
  );
  return [
    {
      relativePath: "apps/web/src/server/generated/search-entities.gen.ts",
      source: rawSource(
        generatedHeader +
          `export const SEARCH_KEYWORDS = ${JSON.stringify(keywords)} as const;\n` +
          `export const SEARCH_RESULT_ROLES = ${JSON.stringify(resultRoles)} as const;\n` +
          `export const SEARCH_TABLES = ${JSON.stringify(searchTables)} as const;\n`,
      ),
    },
    {
      relativePath: "apps/web/src/server/generated/entity-loaders.gen.ts",
      source: rawSource(
        generatedHeader +
          'import type { EntityRepositoryLoaders } from "~/server/entity-kernel/plugin-types";\n' +
          `export const repositoryLoaders: EntityRepositoryLoaders = {\n${loaders.join(",\n")}\n};\n`,
      ),
    },
    portChecks(false),
    portChecks(true),
    {
      relativePath:
        "apps/web/src/server/generated/entity-kernel-runtime.gen.ts",
      source: tsModule({
        imports: [
          {
            from: "~/server/entity-kernel/entity-operations",
            names: ["defineEntityOperationMap"],
          },
          {
            from: "~/server/entity-kernel/entity-operations",
            typeOnly: true,
            names: [
              "CorrelatedEntityKernelBindings",
              "EntityTimelineBindingMap",
            ],
          },
          ...kernelEntities.map((entity) => {
            const adapter = requireRepositoryPort(entity);
            return {
              from: adapter.module,
              names: [adapter.export],
            };
          }),
          ...timelineEntities.map(({ ports }) => ({
            from: ports.timeline!.module,
            names: [ports.timeline!.export],
          })),
        ],
        consts: [
          {
            name: "ENTITY_KERNEL_BINDINGS",
            value: Object.fromEntries(
              kernelEntities.map((entity) => [
                entity.key,
                tsReference(requireRepositoryPort(entity).export),
              ]),
            ),
            satisfies: "CorrelatedEntityKernelBindings",
          },
          {
            name: "ENTITY_TIMELINE_BINDINGS",
            value: Object.fromEntries(
              timelineEntities.map(({ key, ports }) => [
                key,
                tsReference(ports.timeline!.export),
              ]),
            ),
            satisfies: "EntityTimelineBindingMap",
          },
        ],
        bindings: [
          {
            name: "ENTITY_KERNEL_OPERATIONS",
            factory: "defineEntityOperationMap",
            args: [tsReference("ENTITY_KERNEL_BINDINGS")],
          },
        ],
      }),
    },
  ];
};
