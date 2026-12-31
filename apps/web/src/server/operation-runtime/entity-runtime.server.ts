import { entityFilterOptionsContract } from "~/contracts/entity-filter-options.contract";
import { entityGraphContract } from "~/contracts/entity-graph.contract";
import { entityIntegrityContract } from "~/contracts/entity-integrity.contract";
import { entityMutationContract } from "~/contracts/entity-mutation.contract";
import { entityTimelineContract } from "~/contracts/entity-timeline.contract";
import { readRecordTrace } from "~/domains/observability/server/repo/record-trace";
import { generatedEntityRelationListCommandSchema } from "~/entity/generated/entity-relation-lists.gen";
import {
  entityTimelineInputSchema,
  getEntityTimelineOutputSchema,
} from "~/entity/generated/entity-timelines.gen";
import {
  entityBrowserMutationCommandSchema,
  entityBrowserMutationResultSchema,
} from "~/server/entity-kernel/contracts";
import {
  entityMergeBlockers,
  executeEntity,
  executeEntityAs,
} from "~/server/entity-kernel/execute";
import { listEntityRecords } from "~/server/entity-kernel/repo/entity-records";
import { loadKernelScaffold } from "~/server/entity-kernel/scaffold-loader";
import {
  getDetailActivity,
  getMonthlyExpenseSpend,
} from "~/server/generic/entity-detail/repo/detail-data";
import { getEntityGraph } from "~/server/generic/entity-graph/repo/entity-graph";
import { getEntityGraphExplore } from "~/server/generic/entity-graph/repo/entity-graph-explore";
import { getEntityGraphPaths } from "~/server/generic/entity-graph/repo/entity-graph-paths";
import { withGraphPreviews } from "~/server/generic/entity-graph/service/graph-preview";
import {
  getConnectedRecords,
  getConnectedRecordsPreview,
} from "~/server/generic/entity-links/repo/connected-records";
import { getEntityConnections } from "~/server/generic/entity-links/repo/entity-edge-source";
import { runEntityTimeline } from "~/server/generic/entity-timeline/service/entity-timeline.ts";
import { buildIntegrityCatalog } from "~/server/generic/integrity/repo/entity-integrity";
import { getFilterOptions } from "~/server/generic/list/repo/filter-options";
import { previewEntityMerge } from "~/server/generic/merge/repo/merge-preview";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const entityTimelineHandlers = implementOperationDomain(
  entityTimelineContract,
  {
    timeline: {
      input: entityTimelineInputSchema,
      output: (input) => getEntityTimelineOutputSchema(input.entity),
      run: async (context, input) =>
        getEntityTimelineOutputSchema(input.entity).parse(
          await runEntityTimeline(
            context,
            entityTimelineInputSchema.parse(input),
          ),
        ),
    },
  },
);

export const entityFilterOptionsHandlers = implementOperationDomain(
  entityFilterOptionsContract,
  {
    filterOptions: (context, input) => getFilterOptions(context.db, input),
  },
);

export const entityGraphHandlers = implementOperationDomain(
  entityGraphContract,
  {
    trace: async (ctx, input) =>
      readRecordTrace(
        ctx.db,
        input.id,
        (await ctx.currentParty())?.id ?? null,
        input.referencesOnly,
      ),
    monthlyExpenseSpend: (context, input) =>
      getMonthlyExpenseSpend(context.db, input),
    detailActivity: (context, input) => getDetailActivity(context.db, input),
    records: (context, input) => listEntityRecords(context.db, input),
    connectedRecords: (context, input) =>
      getConnectedRecords(context.db, input),
    connectedRecordsPreview: (context, input) =>
      getConnectedRecordsPreview(context.db, input),
    explore: async (context, input) =>
      withGraphPreviews(
        context,
        await getEntityGraphExplore(context.db, input),
      ),
    graph: async (context, input) =>
      withGraphPreviews(context, await getEntityGraph(context.db, input)),
    graphPaths: async (context, input) =>
      withGraphPreviews(context, await getEntityGraphPaths(context.db, input)),
    connections: (context, input) =>
      getEntityConnections(context.db, input, loadKernelScaffold),
    mergePreview: (context, input) =>
      previewEntityMerge(context.db, input, {
        readRecord: async (entity, code) => {
          const result = await executeEntityAs(context, "get", {
            entity,
            id: code,
            missing: "null",
          });
          return result.item;
        },
        connections: (code) =>
          getEntityConnections(
            context.db,
            { id: code, operation: "merge", limitPerGroup: 5 },
            loadKernelScaffold,
          ),
        mergeBlockers: (entity, plan) =>
          entityMergeBlockers(context, entity, plan),
      }),
    relation: async (context, input) => {
      // The parse brands the ids; the input's entity is a union, so the
      // parsed command (not the raw input) is what executeEntityAs accepts.
      const result = await executeEntityAs(
        context,
        "listRelation",
        generatedEntityRelationListCommandSchema.parse({
          action: "listRelation",
          ...input,
        }),
      );
      const { action: _, ...list } = result;
      return list;
    },
  },
);

export const entityMutationHandlers = implementOperationDomain(
  entityMutationContract,
  {
    mutate: {
      input: entityBrowserMutationCommandSchema,
      output: entityBrowserMutationResultSchema,
      run: async (context, input) => {
        const command = entityBrowserMutationCommandSchema.parse(input);
        return entityBrowserMutationResultSchema.parse(
          await executeEntity(context, command),
        );
      },
    },
  },
);

export const entityIntegrityHandlers = implementOperationDomain(
  entityIntegrityContract,
  {
    catalog: async () => buildIntegrityCatalog(),
  },
);
