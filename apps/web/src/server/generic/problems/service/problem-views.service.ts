import type {
  DiagnosticKey,
  EntityProblemSource,
  FilterAssembly,
  ProblemFreshness,
} from "@cubby/schemas/entity-definitions/problems/problem-query";
import {
  problemQuery,
  problemQueryDeclarations,
} from "@cubby/schemas/entity-definitions/problems/problem-registry";
import type { SortParams } from "@cubby/schemas/pagination";
import type { ProductConversionCoverageFreshness } from "@cubby/schemas/problems";
import type { ProblemKey } from "@cubby/schemas/problems-raw-read";
import { z } from "zod";

import {
  parseEntityListInput,
  listEntities,
  type ListEntity,
} from "~/entity/model/list-contracts";
import type { Database } from "~/server/db";
import { loadConversionCoverageHooks } from "~/server/entity-kernel/plugins";
import { kernelScaffold } from "~/server/entity-kernel/scaffolds";
import { selectedListProjection } from "~/server/generic/list/repo/list-projection";
import { selectListReadRows } from "~/server/generic/list/repo/list-read-schema";
import { compileProblemFilters } from "~/server/generic/problems/repo/problem-filter-semantics";
import { validateCompleteProblemRegistry } from "~/server/generic/problems/repo/problem-registry-validation";
import {
  diagnosticAdapters,
  diagnosticListSeeds,
} from "~/server/generic/problems/service/problem-diagnostics.service";
import {
  PROBLEM_SAMPLE_SIZE as SAMPLE_SIZE,
  type ProblemRunOptions,
  type ProblemRunResult,
  type ProblemRunStatus,
} from "~/server/generic/problems/service/problem-types";

const parsedFiltersFor = <E extends ListEntity>(
  entity: E,
  filters: FilterAssembly,
) =>
  parseEntityListInput(entity, {
    entity,
    filters: compileProblemFilters(entity, filters),
  }).filters;

type EntityRead = {
  intent: "sample" | "count";
  sorts: SortParams[];
  pagination: { pageIndex: number; pageSize: number };
  fields?: readonly string[];
  diagnostic?: ProblemRunOptions["diagnostic"];
};

const readEntityProblem = async (
  db: Database,
  source: EntityProblemSource,
  { intent, sorts, pagination, fields, diagnostic }: EntityRead,
) => {
  const entity = listEntities.find((entity) => entity === source.entity);
  const scaffold = kernelScaffold(source.entity);
  if (!entity || !scaffold)
    throw new Error(`No list scaffold for entity "${source.entity}"`);
  const request = {
    filters: parsedFiltersFor(entity, source.filters),
    sorts,
    pagination,
    readIntent: intent,
    projection: fields && selectedListProjection(scaffold.readSchema, fields),
  } as const;
  const context = await scaffold.context(
    db,
    request,
    await diagnosticListSeeds(diagnostic),
  );
  const page = await scaffold.read(db, request, { context });
  return fields
    ? {
        ...page,
        data: selectListReadRows(scaffold.readSchema, page.data, fields),
      }
    : page;
};

const isDiagnosticKey = (value: string): value is DiagnosticKey =>
  Object.hasOwn(diagnosticAdapters, value);

// Validated on first use: the scaffolds come from the kernel bindings, which
// import this module's callers.
let registryValidated = false;
const validateRegistry = () => {
  if (registryValidated) return;
  validateCompleteProblemRegistry(problemQueryDeclarations(), {
    listEntities: new Set(
      listEntities.filter((entity) => kernelScaffold(entity)),
    ),
    diagnostics: new Set(
      Object.keys(diagnosticAdapters).filter(isDiagnosticKey),
    ),
  });
  registryValidated = true;
};

const toSortParams = (
  sort: readonly { id: string; desc: boolean }[] | undefined,
): SortParams[] =>
  (sort ?? []).map(({ id, desc }) => ({
    orderBy: id,
    direction: desc ? "desc" : "asc",
  }));

const entityProblemForKey = (key: ProblemKey) => {
  const definition = problemQuery(key);
  if (definition?.source.kind !== "entity") {
    throw new Error(`No entity Problem declares "${key}"`);
  }
  return { source: definition.source, freshness: definition.freshness };
};

const statusForFreshness = (freshness: ProblemFreshness): ProblemRunStatus =>
  freshness.kind === "external"
    ? {
        state: "stale",
        message: `${freshness.provider} freshness is supplied by its diagnostic adapter.`,
      }
    : { state: "healthy" };

const statusForProjection = (
  freshness: ProductConversionCoverageFreshness,
): ProblemRunStatus => {
  if (freshness.state === "fresh") return { state: "healthy" };
  const missing = freshness.missingCount + freshness.staleCount;
  return freshness.state === "unavailable"
    ? {
        state: "unavailable",
        message: `${freshness.unavailableCount} conversion projection row${freshness.unavailableCount === 1 ? " is" : "s are"} unavailable; exact filters fail closed until enrichment recovers.`,
        projection: freshness,
      }
    : {
        state: "stale",
        message: `${missing} conversion projection row${missing === 1 ? " is" : "s are"} stale or missing; exact filters fail closed until the projection is rebuilt.`,
        projection: freshness,
      };
};

const usesConversionCoverageProjection = (key: ProblemKey): boolean =>
  key === "ingredientsWithPartialCoverage" ||
  key === "productsWithIslandedMappings";

/**
 * Entity-backed execution runs the registered conversion-coverage list query
 * and pairs it with the projection freshness check.
 */
export const executeEntityProblem = async (
  db: Database,
  key: ProblemKey,
  options: ProblemRunOptions,
): Promise<ProblemRunResult> => {
  const { source, freshness } = entityProblemForKey(key);
  validateRegistry();
  const pagination = {
    pageIndex: options.pageIndex ?? 0,
    pageSize: options.sampleSize ?? SAMPLE_SIZE,
  };
  const page = await readEntityProblem(db, source, {
    intent: options.mode === "count" ? "count" : "sample",
    sorts: toSortParams(source.sort),
    pagination,
    fields: options.mode === "count" ? undefined : options.fields,
    diagnostic: options.diagnostic,
  });
  const projection =
    options.mode !== "count" && usesConversionCoverageProjection(key)
      ? (options.projectionFreshness ??
        (await (
          await loadConversionCoverageHooks()
        ).getProductConversionCoverageFreshness(db)))
      : undefined;
  return {
    ...page,
    count: z.number().parse(page.count),
    items: page.data,
    source,
    status: projection
      ? statusForProjection(projection)
      : statusForFreshness(freshness),
  };
};

/** Count rows matching an entity list filter without hydrating row data. */
export const countEntityFilter = async (
  db: Database,
  entity: ListEntity,
  filters: FilterAssembly,
): Promise<number> => {
  const { count } = await readEntityProblem(
    db,
    { kind: "entity", entity, filters },
    {
      intent: "count",
      sorts: [],
      pagination: { pageIndex: 0, pageSize: SAMPLE_SIZE },
    },
  );
  return z.number().parse(count);
};
