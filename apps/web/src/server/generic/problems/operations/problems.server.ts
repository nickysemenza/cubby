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
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { implementSubscriptionDomain } from "~/server/operation-runtime/subscription-domain.server";

import { publicProblemSlice } from "./problem-public-read";

// Load detector groups only for the operations that need them.
const problemWorkflows = () =>
  import("~/server/generic/problems/operations/problem-workflows.server");
const problemDetectors = () =>
  import("~/server/generic/problems/service/problems.service");
const problemExecution = () =>
  import("~/server/generic/problems/service/problem-execution.service");

/** Problem reads are authoritative so fixes disappear on the next fetch. */
export const problemsHandlers = implementOperationDomain(problemsContract, {
  getMaintenanceCounts: async (context) =>
    (await problemDetectors()).findMaintenanceCounts(context.db),
  dryRunReparse: async (context) =>
    (await problemDetectors()).dryRunReparse(context.db),
  dryRunPruneAliases: async (context) =>
    (await problemDetectors()).dryRunPruneAliases(context.db),
  deleteUnused: async (context, input) =>
    (await problemWorkflows()).deleteUnusedIngredientsWorkflow(context, input),
  resolveRunFinding: async (context, input) => {
    try {
      return await (
        await import("~/server/domains/purchase-import/repo/findings")
      ).resolveRunFinding(context.db, input, context.actorContext);
    } finally {
      // Also after a stale replay: a finding resolved before this settlement
      // existed still lets its reviewed Run complete.
      await (
        await import("~/server/domains/purchase-import/repo/mail-run-settlement")
      ).settleReviewedMailRun(
        context.db,
        input.id,
        context.actorContext.userId,
      );
    }
  },
  resolveArrivedFindings: async (context, input) =>
    (
      await import("~/server/domains/purchase-import/repo/findings")
    ).resolveArrivedFindingsForPurchase(
      context.db,
      {
        purchaseId: await resolveOrThrow(
          context.db,
          "purchase",
          input.purchaseId,
        ),
      },
      context.actorContext,
    ),
  report: async (context, input) => {
    if (problemReportWantsCounts(input) || input.type === undefined)
      return readProblemCounts(context);
    const { expectedProblemKeys, problemQuery } =
      await import("@cubby/schemas/entity-definitions/problems/problem-registry");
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
      await (
        await problemExecution()
      ).findProblemByType(
        context.db,
        definition.key,
        context.upcLookupClient,
        context.usdaClient,
        definition.source.kind === "derived" ? input : undefined,
      ),
      definition.source.kind === "derived" ? undefined : input,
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
          await (
            await problemExecution()
          ).findProblemByType(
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
    reparseStale: async (context, _input, signal) =>
      (await problemWorkflows()).reparseStaleWorkflow(
        context,
        undefined,
        signal,
      ),
    pruneAllUnusedAliases: async (context, _input, signal) =>
      (await problemWorkflows()).pruneAllUnusedAliasesWorkflow(
        context,
        undefined,
        signal,
      ),
  },
);
