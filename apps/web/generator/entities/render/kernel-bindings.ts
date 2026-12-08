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
import { ordinaryWriteFields } from "./schema-contracts.ts";
import { kernelActionsFor } from "./capabilities.ts";

/**
 * A kernel entity's repository port names its `defineRepository(...)`
 * export, which is the kernel binding itself.
 */
const adapterName = (entity: CompiledEntity): string =>
  entity.ports.repository?.export ?? `${entity.key}DefaultRepository`;

const reportBindingGlobPath = (module: string, entityKey: string): string => {
  if (!module.startsWith("~/server/domains/"))
    throw new EntityDeclarationError(
      `${entityKey}: report binding module ${module} must live under ~/server/domains/.`,
    );
  return `${module.replace(/^~\/server\//u, "../")}.ts`;
};

/**
 * The runtime kernel-entity binding module (each kernel entity's repository
 * adapter and its `defineEntityOperations` closure), plus a separate
 * type-level check (`EntityPortExportChecks`) that every declared port source
 * reference actually exists on its module — without importing it for real.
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
  const defaultEntities = kernelEntities.filter(
    (entity) => entity.ports.repository === null,
  );
  const unsupportedReads = (entity: CompiledEntity) => {
    const supported = new Set([
      "id",
      "machinery",
      "dataQuality",
      "fieldResolutions",
      "storedProjectionVersions",
      ...entity.fieldModel.storage.map((field) => field.key),
      ...Object.entries(entity.listFields.derived).flatMap(([key, field]) =>
        field.shape === "value" && (field.rollup || field.fromResult)
          ? [key]
          : [],
      ),
    ]);
    return entity.readFields.filter((key) => !supported.has(key));
  };
  const unsupportedListBindings = (entity: CompiledEntity) => [
    ...Object.entries(entity.listFields.derived).flatMap(([key, field]) =>
      field.shape === "predicate" ||
      (field.shape === "value" && !field.rollup && !field.fromResult)
        ? key === "machineryStage" || key === "machineryActor"
          ? []
          : [key]
        : [],
    ),
    ...Object.entries(entity.listFields.rows).flatMap(([key, rows]) =>
      rows.storage.kind === "repository" ? [key] : [],
    ),
    ...Object.keys(entity.listScopes.scopes),
  ];
  for (const entity of defaultEntities) {
    if (!entity.table || !entity.contract || !entity.shortcode)
      throw new EntityDeclarationError(
        `${entity.key}: default repository requires stored table, shortcode identity and read contracts.`,
      );
    const actions = kernelActionsFor(entity);
    for (const operation of ["create", "update"] as const) {
      if (
        actions.includes(operation) &&
        !ordinaryWriteFields(entity, operation)
      )
        throw new EntityDeclarationError(
          `${entity.key}.${operation}: default repository cannot prepare all declared stored fields (${entity.fieldModel[operation].join(", ")}); declare a domain repository for unsupported writes.`,
        );
    }
    if (actions.includes("merge"))
      throw new EntityDeclarationError(
        `${entity.key}.merge requires an explicit merge policy implementation.`,
      );
    const bindings = unsupportedListBindings(entity);
    if (bindings.length)
      throw new EntityDeclarationError(
        `${entity.key}: default repository requires domain list bindings (${bindings.join(", ")}); declare a repository implementation.`,
      );
    const unsupported = unsupportedReads(entity);
    if (unsupported.length)
      throw new EntityDeclarationError(
        `${entity.key}: default repository cannot read undeclared stored projections (${unsupported.join(", ")}); declare a read implementation.`,
      );
  }
  const factoryEntities = defaultEntities.filter(
    (entity) =>
      entity.table &&
      entity.contract &&
      entity.shortcode &&
      unsupportedReads(entity).length === 0 &&
      unsupportedListBindings(entity).length === 0 &&
      ["create", "update"].every(
        (operation) =>
          !kernelActionsFor(entity).includes(operation) ||
          ordinaryWriteFields(
            entity,
            operation === "create" ? "create" : "update",
          ) !== null,
      ),
  );

  const defaultRepositoryArtifacts: EntityArtifacts[] = factoryEntities.map(
    (entity) => {
      const actions = kernelActionsFor(entity);
      const canCreate = actions.includes("create");
      const canUpdate = actions.includes("update");
      const writable = canCreate || canUpdate;
      const searchFields = entity.fieldModel.storage.filter(
        (field) =>
          field.kind === "text" && entity.fieldModel.output.includes(field.key),
      );
      const title = entity.fieldModel.storage.find(
        (field) => field.key === entity.inspector.titleField,
      );
      if (
        entity.descriptor.searchable === true &&
        !entity.ports.search.read &&
        !title
      )
        throw new EntityDeclarationError(
          `${entity.key}: ordinary search requires a stored title or an explicit search read port.`,
        );
      return {
        relativePath: `apps/web/src/server/generated/entity-default-repository.${entity.key}.gen.ts`,
        source: tsModule({
          imports: [
            {
              from: "~/server/entity-kernel/repo/default-repository",
              names: ["createDefaultEntityRepository"],
            },
            {
              from: `~/entity/generated/entity-schema-bindings.${entity.key}.gen`,
              names: [
                `${entity.key}SchemaBindings as schemas`,
                `${entity.key}RepositoryReadSchema as readSchema`,
              ],
            },
            {
              from: "~/server/db/schema",
              names: [`${entity.table!.exportName} as table`],
            },
            ...(entity.ports.search.read
              ? [
                  {
                    from: entity.ports.search.read.module,
                    names: [`${entity.ports.search.read.export} as search`],
                  },
                ]
              : []),
            ...(writable
              ? [
                  {
                    from: "~/server/generated/entity-write-bindings.gen",
                    names: ["ENTITY_STORED_WRITES"],
                  },
                ]
              : []),
          ],
          consts: [
            {
              name: "spec",
              exported: false,
              value: {
                entity: entity.key,
                table: tsReference("table"),
                schemas: tsReference("schemas"),
                readSchema: tsReference("readSchema"),
                search: entity.ports.search.read ? tsReference("search") : null,
                searchFields:
                  !entity.ports.search.read &&
                  entity.descriptor.searchable === true &&
                  title
                    ? {
                        titleKey: title.key,
                        keywordKeys: searchFields
                          .filter((field) => field.key !== title.key)
                          .map((field) => field.key),
                      }
                    : null,
                actions: { create: canCreate, update: canUpdate },
                writes: writable
                  ? tsReference("ENTITY_STORED_WRITES", entity.key)
                  : null,
              },
            },
          ],
          bindings: [
            {
              name: `${entity.key}DefaultRepository`,
              factory: "createDefaultEntityRepository",
              args: [tsReference("spec")],
            },
          ],
        }),
      };
    },
  );

  // Per-entity lazy read-binding leaves let `read-loaders.ts` load one entity's
  // repository on demand via `import.meta.glob` without pulling all repositories.
  const readBindingLeafArtifacts: EntityArtifacts[] = kernelEntities.map(
    (entity) => {
      const adapter = entity.ports.repository;
      const bindingModule = adapter
        ? adapter.module
        : `~/server/generated/entity-default-repository.${entity.key}.gen`;
      const bindingExport = adapterName(entity);
      const customScaffold = ["inventory", "meal", "run"].includes(entity.key);
      return {
        relativePath: `apps/web/src/server/generated/entity-read-binding.${entity.key}.gen.ts`,
        source: tsModule({
          imports: [
            {
              from: bindingModule,
              names: [`${bindingExport} as binding`],
            },
            ...(customScaffold
              ? [
                  {
                    from: `~/server/domains/${entity.key}/repo/${entity.key === "run" ? "run" : "crud"}`,
                    names: [`${entity.key}Scaffold as scaffold`],
                  },
                ]
              : []),
          ],
          consts: [
            {
              name: "readBinding",
              value: {
                binding: tsReference("binding"),
                scaffold: customScaffold
                  ? tsReference("scaffold")
                  : tsReference("binding", "repository", "scaffold"),
              },
            },
          ],
        }),
      };
    },
  );

  const readTitleSql = Object.fromEntries(
    kernelEntities.map((entity) => {
      const title = entity.fieldModel.storage.find(
        (field) =>
          field.key ===
          entity.fieldModel.fields.find(
            (field) => field.readKey === entity.inspector.titleField,
          )?.key,
      );
      const composed =
        !title || ["inventory", "meal", "run"].includes(entity.key);
      return [
        entity.key,
        !composed && title && entity.table
          ? `"${entity.table.name}"."${title.column}"::text`
          : null,
      ];
    }),
  );

  const reportBindingPaths = Object.fromEntries(
    kernelEntities
      .filter((entity) => entity.ports.reports !== null)
      .map((entity) => [
        entity.key,
        reportBindingGlobPath(entity.ports.reports!.module, entity.key),
      ]),
  );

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
          ports.reports,
          ports.fieldEnvelope,
          ports.references.label,
          ports.references.resolver,
          ports.filters,
          ports.search.read,
          ports.search.projection,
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
      (ref) => ref.module.startsWith("~/server/") === server,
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

  return [
    ...defaultRepositoryArtifacts,
    ...readBindingLeafArtifacts,
    {
      relativePath:
        "apps/web/src/server/generated/entity-kernel-bindings.gen.ts",
      source: tsModule({
        imports: [
          {
            from: "~/server/entity-kernel/read-loaders",
            names: [
              "buildEntityReadBindingLookup",
              "buildEntityReportBindings",
            ],
          },
        ],
        consts: [
          {
            name: "readTitleSql",
            exported: false,
            value: readTitleSql,
          },
          {
            name: "reportBindingPaths",
            exported: false,
            value: reportBindingPaths,
          },
        ],
        bindings: [
          {
            name: "repositoryReadBinding",
            factory: "buildEntityReadBindingLookup",
            args: [tsReference("readTitleSql")],
          },
          {
            name: "ENTITY_REPORT_BINDINGS",
            factory: "buildEntityReportBindings",
            args: [tsReference("reportBindingPaths")],
          },
        ],
      }),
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
          ...kernelEntities
            .filter((entity) => entity.ports.repository !== null)
            .map((entity) => ({
              from: entity.ports.repository!.module,
              names: [entity.ports.repository!.export],
            })),
          ...factoryEntities.map((entity) => ({
            from: `~/server/generated/entity-default-repository.${entity.key}.gen`,
            names: [adapterName(entity)],
          })),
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
                tsReference(adapterName(entity)),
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
