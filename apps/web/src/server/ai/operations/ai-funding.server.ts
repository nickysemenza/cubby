import { aiFundingContract } from "~/domains/ai/ai.contract";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import { redispatchFundingPausedImports } from "~/domains/run/server/repo/run-control";
import { readAiFundingStatus, resetFundingRefusal } from "~/server/ai/funding";
import { readAiFundingSources } from "~/server/ai/funding";
import { resumeFundingPausedRuns } from "~/server/ai/funding-wait";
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
    const sources = await readAiFundingSources({ now: new Date() });
    if (!Object.values(sources).some((source) => source.availability.usable))
      return { resumed: 0 };
    return { resumed: await redispatchFundingPausedImports(context.db) };
  },
  resetFundingRefusal: async (context, input) => {
    await assertMember(context);
    await resetFundingRefusal(input.source);
    return fundingChanged(context);
  },
});
