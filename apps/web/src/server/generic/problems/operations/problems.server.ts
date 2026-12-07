import {
  expectedProblemKeys,
  problemQuery,
} from "@cubby/schemas/entity-definitions/problems/problem-registry";
import { problemsTypeSliceOut } from "@cubby/schemas/mcp";
import { referentialLivenessViolationsMcpOut } from "@cubby/schemas/problems";
import { z } from "zod";

import { integrityProblemsContract } from "~/contracts/entity-integrity.contract";
import {
  problemReportWantsCounts,
  problemsContract,
  problemsStreamsContract,
} from "~/contracts/problems.contract";
import { readProblemCounts } from "~/server/generic/problems/operations/problem-counts.server";
import {
  deleteUnusedIngredientsWorkflow,
  pruneAllUnusedAliasesWorkflow,
  reparseStaleWorkflow,
} from "~/server/generic/problems/operations/problem-workflows.server";
import {
  dryRunPruneAliases,
  dryRunReparse,
  findMaintenanceCounts,
  findProblemByType,
} from "~/server/generic/problems/service/problems.service";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { implementSubscriptionDomain } from "~/server/operation-runtime/subscription-domain.server";

import { publicProblemSlice } from "./problem-public-read";

/** Problem reads are authoritative so fixes disappear on the next fetch. */
export const problemsHandlers = implementOperationDomain(problemsContract, {
  getMaintenanceCounts: (context) => findMaintenanceCounts(context.db),
  dryRunReparse: (context) => dryRunReparse(context.db),
  dryRunPruneAliases: (context) => dryRunPruneAliases(context.db),
  deleteUnused: (context, input) =>
    deleteUnusedIngredientsWorkflow(context, input),
  report: async (context, input) => {
    if (problemReportWantsCounts(input) || input.type === undefined)
      return readProblemCounts(context);
    const key = z.enum(expectedProblemKeys).safeParse(input.type);
    if (!key.success)
      return {
        error: `Unknown problem type '${input.type}'`,
        availableTypes: expectedProblemKeys,
      };
    const definition = problemQuery(key.data);
    if (!definition) throw new Error("Problem query registry is incomplete");
    const slice = await publicProblemSlice(
      context.db,
      await findProblemByType(
        context.db,
        definition.key,
        context.upcLookupClient,
        context.usdaClient,
        input,
      ),
    );
    return {
      ...projectProblemTypeSlice(slice),
      meta: {
        pageIndex: input.pageIndex,
        pageSize: input.pageSize,
        totalCount: slice.total,
        hasNextPage: (input.pageIndex + 1) * input.pageSize < slice.total,
      },
    };
  },
});

export function projectProblemTypeSlice(
  slice: z.output<typeof problemsTypeSliceOut>,
): z.output<typeof problemsTypeSliceOut> {
  switch (slice.type) {
    case "referentialLivenessViolations":
      return problemsTypeSliceOut.parse({
        ...slice,
        items: referentialLivenessViolationsMcpOut.parse(slice.items),
      });
    default:
      return slice;
  }
}

export const integrityProblemsHandlers = implementOperationDomain(
  integrityProblemsContract,
  {
    getByType: async (context, input) =>
      integrityProblemsContract.ops.getByType.output.parse(
        await publicProblemSlice(
          context.db,
          await findProblemByType(
            context.db,
            input.key,
            context.upcLookupClient,
            context.usdaClient,
          ),
        ),
      ),
  },
);

export const problemsStreamHandlers = implementSubscriptionDomain(
  problemsStreamsContract,
  {
    reparseStale: (context, _input, signal) =>
      reparseStaleWorkflow(context, undefined, signal),
    pruneAllUnusedAliases: (context, _input, signal) =>
      pruneAllUnusedAliasesWorkflow(context, undefined, signal),
  },
);
