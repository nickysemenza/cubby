import { aiFundingContract } from "~/contracts/ai.contract";
import { readAiFundingStatus, resetFundingRefusal } from "~/server/ai/funding";
import { resumeFundingPausedRuns } from "~/server/ai/funding-wait";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

async function assertMember(context: AuthenticatedRequestContext) {
  requireMemberControl(context.actorContext);
  if (!(await context.currentParty()))
    throw new Error("This login is not linked to a member ledger party yet.");
}

/**
 * Clearing a refusal lets that source answer again, so work paused for
 * funding retries now; anything still without capacity pauses again before
 * spending.
 */
async function fundingChanged(context: AuthenticatedRequestContext) {
  await resumeFundingPausedRuns(context.db);
  return readAiFundingStatus(context.db);
}

export const aiFundingHandlers = implementOperationDomain(aiFundingContract, {
  status: async (context) => readAiFundingStatus(context.db),
  redispatchFundingPausedImports: async (context) => {
    await assertMember(context);
    const { readAiFundingSources } = await import("~/server/ai/funding");
    const sources = await readAiFundingSources({ now: new Date() });
    if (!Object.values(sources).some((source) => source.availability.usable))
      return { resumed: 0 };
    const { redispatchFundingPausedImports } =
      await import("~/server/domains/run/repo/run-control");
    return { resumed: await redispatchFundingPausedImports(context.db) };
  },
  resetFundingRefusal: async (context, input) => {
    await assertMember(context);
    await resetFundingRefusal(input.source);
    return fundingChanged(context);
  },
});
