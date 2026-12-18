import { rankingContract } from "~/domains/ranking/ranking.contract";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import {
  recordRankingComparison,
  undoRankingComparison,
  type RankingActor,
} from "./repo/comparisons";
import {
  rankingConsensus,
  rankingLeaderboard,
  rankingNextMatch,
} from "./repo/ranking";

/** The signed-in member's party; `currentParty` only ever returns a live `member` party. */
async function rankingActor(
  context: AuthenticatedRequestContext,
): Promise<RankingActor> {
  const party = await context.currentParty();
  return { actorLedgerPartyShortcode: party?.shortcode ?? null };
}

export const rankingHandlers = implementOperationDomain(rankingContract, {
  nextMatch: async (context, input) =>
    rankingNextMatch(context.db, input, await rankingActor(context)),
  leaderboard: async (context, input) =>
    rankingLeaderboard(context.db, input, await rankingActor(context)),
  consensus: (context, input) => rankingConsensus(context.db, input),
  recordComparison: async (context, input) =>
    recordRankingComparison(context.db, input, await rankingActor(context)),
  undoComparison: async (context, input) =>
    undoRankingComparison(context.db, input, await rankingActor(context)),
});
