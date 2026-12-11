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

  // Per-entity lazy read-binding leaves let `read-loaders.ts` load one entity's
  // repository on demand via `import.meta.glob` without pulling all repositories.
  const readBindingLeafArtifacts: EntityArtifacts[] = kernelEntities.map(
    (entity) => {
      const adapter = requireRepositoryPort(entity);
      const bindingModule = adapter.module;
      const bindingExport = adapter.export;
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
