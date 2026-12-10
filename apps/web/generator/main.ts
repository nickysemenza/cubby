import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CompiledEntity,
  EntityArtifacts,
} from "./entities/declarations.ts";
import {
  ARTIFACT_MANIFEST,
  removeExtraArtifacts,
  writeArtifacts,
} from "./artifacts.ts";
import { EntityDeclarationError } from "./entities/source.ts";
import {
  canSkipGeneration,
  computeGeneratorInputDigest,
  GENERATOR_INPUT_DIGEST_PATH,
} from "./input-digest.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const validateConnectedViews = async (entities: readonly CompiledEntity[]) => {
  const { z } = await import("zod");
  // Traversable relationship provenance kinds; the schema module itself
  // imports generated files, which do not exist yet when this validation runs.
  const traversableProvenance = z.object({
    kind: z.enum(["local-path", "query"]),
  });
  const { curatedConnectionViews } =
    await import("@cubby/schemas/compiler/connected-view-definitions");
  const byKey = new Map(entities.map((entity) => [entity.key, entity]));
  for (const [source, views] of Object.entries(curatedConnectionViews)) {
    if (!byKey.has(source))
      throw new EntityDeclarationError(
        `Unknown connected-view source ${source}`,
      );
    const keys = new Set<string>();
    for (const view of views) {
      if (keys.has(view.key))
        throw new EntityDeclarationError(
          `Duplicate connected view ${source}.${view.key}`,
        );
      keys.add(view.key);
      for (const route of view.routes) {
        if (route.length < ("evidence" in view && view.evidence ? 1 : 2))
          throw new EntityDeclarationError(
            `Connected view ${source}.${view.key} has too few relations for its presentation`,
          );
        let current = source;
        for (const key of route) {
          const relation = byKey
            .get(current)
            ?.relations.find((candidate) => candidate.key === key);
          if (
            !relation ||
            (!traversableProvenance.safeParse(relation.provenance).success &&
              !(relation.sources ?? []).some(
                (source) =>
                  traversableProvenance.safeParse(source.provenance).success,
              ))
          ) {
            throw new EntityDeclarationError(
              `Connected view ${source}.${view.key} has no local ${current}.${key} relation`,
            );
          }
          current = relation.target;
        }
        if (current !== view.target)
          throw new EntityDeclarationError(
            `Connected view ${source}.${view.key} reaches ${current}, expected ${view.target}`,
          );
      }
    }
  }
};

/**
 * `pnpm generate` writes every generated output; none is committed. The
 * stages run in order because each later stage imports the earlier stages'
 * files from disk (declarations import the shortcode registry; contracts
 * runtime-import `~/entity/generated/*.gen.ts`), so the later stages load
 * only after the earlier ones are written.
 */
const main = async () => {
  const unknownArguments = process.argv.slice(2);
  if (unknownArguments.length > 0) {
    throw new EntityDeclarationError(
      `Unknown arguments: ${unknownArguments.join(", ")}.`,
    );
  }

  const inputDigest = computeGeneratorInputDigest(ROOT);
  if (
    process.env.CUBBY_FORCE_GENERATE !== "1" &&
    canSkipGeneration(ROOT, inputDigest)
  ) {
    console.log("Generated artifacts are unchanged (fast path).");
    return;
  }

  const { getTableName, is } = await import("drizzle-orm");
  const { getTableConfig, PgTable } = await import("drizzle-orm/pg-core");
  const { renderShortcodeRegistryArtifacts } =
    await import("./entities/shortcode-registry.ts");

  const written: EntityArtifacts[] = [];
  const changed: string[] = [];
  const settle = async (artifacts: readonly EntityArtifacts[]) => {
    changed.push(...(await writeArtifacts(ROOT, artifacts)));
    written.push(...artifacts);
  };

  // Raw schema constructors consume shortcode schemas. Bootstrap their registry
  // before loading any compiler or renderer that can reach those constructors.
  await settle(await renderShortcodeRegistryArtifacts());
  const { renderLinkCatalog } =
    await import("./entities/render/link-catalog.ts");
  const { renderDeclaredEdges } =
    await import("./entities/render/declared-edges.ts");
  const { renderChildEdgesArtifact, renderEntityTableRelationsArtifact } =
    await import("./entities/render/tables.ts");
  const { validateEntityTables } = await import("./entities/table-storage.ts");
  const { declaredLinkEdges } =
    await import("@cubby/schemas/entity-definitions/link-edges");
  await settle([renderLinkCatalog(declaredLinkEdges)]);
  const {
    collectEdgeDeclarations,
    validateEdgeDeclarations,
    validateEdgeStorageCoverage,
    collectStructuralEdgePaths,
  } = await import("./entities/edges.ts");
  const { validateEntityDeclarationImportBoundary } =
    await import("./entities/import-boundary.ts");
  const { loadEntityDeclarationBundle } =
    await import("./entities/declarations.ts");
  const { renderOverrideComparisonArtifact } =
    await import("./entities/override-comparisons.ts");
  const { renderAgentPromptArtifact } = await import("./agent-prompts.ts");
  const { renderPlaybookArtifact } = await import("./playbooks.ts");
  const { renderBrowserRouteArtifacts } =
    await import("./entities/render/browser-routes.ts");
  const { renderFilterArtifacts } =
    await import("./entities/render/filters.ts");
  const { entityOutputsFor, kernelHttpActionsFor, renderEntityArtifacts } =
    await import("./entities/render/index.ts");
  const { renderKernelBindingsArtifacts } =
    await import("./entities/render/kernel-bindings.ts");
  const { renderRelationArtifacts } =
    await import("./entities/render/relations.ts");
  const { missingBrowserRouteFiles } =
    await import("./entities/render/routes.ts");
  const { writeRouteTree } = await import("./route-tree.ts");
  const { renderSearchArtifacts } = await import("./entities/render/search.ts");
  const { renderTimelineArtifacts } =
    await import("./entities/render/entity-timelines.ts");
  validateEntityDeclarationImportBoundary();
  const { entities, declarations } = await loadEntityDeclarationBundle();
  await validateConnectedViews(entities);
  const edges = [
    ...collectEdgeDeclarations(declarations),
    ...declaredLinkEdges,
  ];
  await settle([
    await renderAgentPromptArtifact(ROOT),
    await renderPlaybookArtifact(ROOT),
  ]);
  await settle([
    ...renderEntityArtifacts(entities),
    renderOverrideComparisonArtifact(declarations, entities),
    ...renderRelationArtifacts(entities),
    ...renderKernelBindingsArtifacts(entities, edges),
    ...renderFilterArtifacts(entities),
    ...renderSearchArtifacts(entities),
    ...renderTimelineArtifacts(entities),
    ...renderBrowserRouteArtifacts(entities),
  ]);
  // Hand-written child and infrastructure tables live directly in Drizzle
  // modules re-exported by `retained-tables.ts`. Introspecting the loaded
  // tables supplies exact export names, soft-delete columns, and child FK
  // edges without any parallel child-table DSL.
  const retainedTables = await import("~/server/db/retained-tables");
  const externalTableExports = new Set<string>();
  const tableExportsByName = new Map<string, string>();
  const softDeletedTables = new Set<string>();
  for (const [exportName, value] of Object.entries(retainedTables)) {
    if (!is(value, PgTable)) continue;
    externalTableExports.add(exportName);
    tableExportsByName.set(getTableName(value), exportName);
    if (getTableConfig(value).columns.some((col) => col.name === "deletedAt"))
      softDeletedTables.add(exportName);
  }
  validateEntityTables(entities, externalTableExports);
  await settle([
    renderEntityTableRelationsArtifact(entities, softDeletedTables),
    ...renderDeclaredEdges(edges, entities, tableExportsByName),
    renderChildEdgesArtifact(entities, retainedTables),
  ]);
  const { drizzleSchema } = await import("~/server/db/drizzle-schema");
  validateEdgeDeclarations(
    edges,
    collectStructuralEdgePaths(entities, drizzleSchema),
  );
  validateEdgeStorageCoverage(edges, entities, drizzleSchema);
  const missingRoutes = missingBrowserRouteFiles(entities);
  if (missingRoutes.length > 0) {
    throw new EntityDeclarationError(
      `Declared browser routes are missing hand-written route modules:\n${missingRoutes.map((path) => `- ${path}`).join("\n")}`,
    );
  }

  // The later stages import the earlier stages' artifacts, so they load only
  // after those are on disk: a fresh checkout has no generated files at all.
  const { renderOperationArtifacts } = await import("./operations/render.ts");
  const { renderDirectNativeArtifacts } =
    await import("./http-api/native-artifacts.ts");
  const { renderMcpToolArtifacts } = await import("./operations/mcp-tools.ts");
  const operations = await renderOperationArtifacts();
  await settle(operations.artifacts);
  await settle(await renderMcpToolArtifacts());
  await settle(
    await renderDirectNativeArtifacts(
      kernelHttpActionsFor(entities),
      operations.operationIds,
      entityOutputsFor(entities),
      entities,
    ),
  );

  // Extraneous files are judged once, over every stage: the stages share
  // output directories, so a per-stage scan would remove the others' files.
  const removed = await removeExtraArtifacts(ROOT, written);
  await writeFile(
    resolve(ROOT, ARTIFACT_MANIFEST),
    `${JSON.stringify(written.map(({ relativePath }) => relativePath).sort(), null, 2)}\n`,
  );
  await writeRouteTree(ROOT);
  const digestPath = resolve(ROOT, GENERATOR_INPUT_DIGEST_PATH);
  await mkdir(dirname(digestPath), { recursive: true });
  await writeFile(
    digestPath,
    `${JSON.stringify({ digest: inputDigest }, null, 2)}\n`,
  );
  console.log(
    changed.length === 0 && removed.length === 0
      ? "Generated artifacts are unchanged."
      : [
          `Generated ${changed.length} changed artifacts.`,
          ...removed.map((path) => `Removed ${path}`),
        ].join("\n"),
  );
};

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
