/**
 * Equal-weight household consensus: one ranking that every participating
 * member moves equally, however many comparisons each has made.
 *
 * Each member's comparisons are reweighted so their total likelihood mass is
 * the same: a comparison from member m gets weight `meanN / N_m`, where N_m is
 * m's comparison count in the shared pool and meanN the mean over contributing
 * members. A member with 1,000 judgements and one with 20 therefore pull with
 * equal force, and total mass stays on the order of the raw counts so `alpha`
 * keeps a comparable meaning.
 *
 * The pool is the items every participating member can rank. A participating
 * member is one with at least one comparison between two of their own eligible
 * items. Comparisons outside the pool are dropped. A participant whose
 * comparisons all fall outside the pool contributes no mass, and every entry
 * reports `sufficient: false` until they judge pooled items.
 */
import {
  fitBradleyTerry,
  outcomeFromComparison,
  type BradleyTerryOutcome,
  type RankingComparison,
} from "./bradley-terry";

const DEFAULT_CONSENSUS_ALPHA = 1;
const DEFAULT_MIN_COMPARISONS_PER_MEMBER = 2;

interface ConsensusMemberItem {
  id: string;
  /** This member's prior for the item. The consensus prior is the mean across participants (missing = 0). */
  seedTheta?: number;
}

interface ConsensusMemberInput {
  memberId: string;
  /** Items this member is eligible to rank. */
  items: readonly ConsensusMemberItem[];
  /** This member's active comparisons. Skips must already be excluded. */
  comparisons: readonly RankingComparison[];
}

export interface ConsensusInput {
  members: readonly ConsensusMemberInput[];
  /** Per-member comparisons an item needs from every participant to count as sufficient. Defaults to 2. */
  minComparisonsPerMember?: number;
  /** Prior strength in virtual comparisons. Defaults to 1. */
  alpha?: number;
}

interface ConsensusEntry {
  id: string;
  theta: number;
  se: number;
  /** 1-based; ties in theta break by id. */
  rank: number;
  /** True iff every participating member has >= `minComparisonsPerMember` pooled comparisons touching this item. */
  sufficient: boolean;
  /** Pooled comparisons touching this item, per participating member. */
  memberComparisons: Record<string, number>;
}

interface ConsensusMemberSummary {
  memberId: string;
  participating: boolean;
  /** Comparisons inside the consensus pool, i.e. N_m. */
  comparisons: number;
  /** Comparisons dropped for referencing items outside the pool or the member's eligible items. */
  droppedComparisons: number;
  /** Weight applied to each of this member's comparisons; 0 when the member contributes nothing. */
  weight: number;
}

export interface ConsensusResult {
  /** Sorted by rank. */
  entries: ConsensusEntry[];
  members: ConsensusMemberSummary[];
  converged: boolean;
  iterations: number;
}

interface MemberState {
  member: ConsensusMemberInput;
  eligible: Map<string, ConsensusMemberItem>;
  /** Comparisons between two of the member's own eligible items. */
  own: RankingComparison[];
  /** `own` restricted to the consensus pool: N_m is its length. */
  pooled: RankingComparison[];
  weight: number;
}

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function fitConsensus(input: ConsensusInput): ConsensusResult {
  const alpha = input.alpha ?? DEFAULT_CONSENSUS_ALPHA;
  const minComparisons =
    input.minComparisonsPerMember ?? DEFAULT_MIN_COMPARISONS_PER_MEMBER;

  const seenMembers = new Set<string>();
  for (const member of input.members) {
    if (seenMembers.has(member.memberId)) {
      throw new Error(`duplicate consensus member: ${member.memberId}`);
    }
    seenMembers.add(member.memberId);
  }

  const states: MemberState[] = input.members.map((member) => {
    const eligible = new Map(member.items.map((item) => [item.id, item]));
    const own = member.comparisons.filter(
      (comparison) => eligible.has(comparison.a) && eligible.has(comparison.b),
    );
    return { member, eligible, own, pooled: [], weight: 0 };
  });
  const participants = states.filter((state) => state.own.length > 0);

  let pool = new Set<string>();
  const [first, ...rest] = participants;
  if (first !== undefined) {
    pool = new Set(first.eligible.keys());
    for (const state of rest) {
      pool = new Set([...pool].filter((id) => state.eligible.has(id)));
    }
  }

  for (const state of participants) {
    state.pooled = state.own.filter(
      (comparison) => pool.has(comparison.a) && pool.has(comparison.b),
    );
  }
  const contributing = participants.filter((state) => state.pooled.length > 0);
  const meanN =
    contributing.reduce((sum, state) => sum + state.pooled.length, 0) /
    Math.max(1, contributing.length);
  for (const state of contributing) {
    state.weight = meanN / state.pooled.length;
  }

  const members: ConsensusMemberSummary[] = states.map((state) => ({
    memberId: state.member.memberId,
    participating: state.own.length > 0,
    comparisons: state.pooled.length,
    droppedComparisons: state.member.comparisons.length - state.pooled.length,
    weight: state.weight,
  }));

  if (pool.size === 0) {
    return { entries: [], members, converged: true, iterations: 0 };
  }

  const poolIds = [...pool].toSorted(compareIds);
  const items = poolIds.map((id) => {
    let seedSum = 0;
    for (const state of participants) {
      seedSum += state.eligible.get(id)?.seedTheta ?? 0;
    }
    return { id, seedTheta: seedSum / participants.length };
  });

  const participantIds = participants.map((state) => state.member.memberId);
  const outcomes: BradleyTerryOutcome[] = [];
  const touches = new Map<string, Record<string, number>>(
    poolIds.map((id) => [
      id,
      Object.fromEntries(participantIds.map((memberId) => [memberId, 0])),
    ]),
  );
  for (const state of contributing) {
    const { memberId } = state.member;
    for (const comparison of state.pooled) {
      outcomes.push({
        ...outcomeFromComparison(comparison),
        weight: state.weight,
      });
      for (const id of [comparison.a, comparison.b]) {
        const counts = touches.get(id);
        if (counts) counts[memberId] = (counts[memberId] ?? 0) + 1;
      }
    }
  }

  const fit = fitBradleyTerry(items, outcomes, { alpha });
  const entries = poolIds
    .map((id) => {
      const itemFit = fit.items.get(id);
      if (!itemFit) throw new Error(`consensus fit missing item ${id}`);
      const memberComparisons = touches.get(id) ?? {};
      return {
        id,
        theta: itemFit.theta,
        se: itemFit.se,
        rank: 0,
        sufficient: participantIds.every(
          (memberId) => (memberComparisons[memberId] ?? 0) >= minComparisons,
        ),
        memberComparisons,
      };
    })
    .toSorted((a, b) => b.theta - a.theta || compareIds(a.id, b.id))
    .map((entry, index) => ({ ...entry, rank: index + 1 }));

  return {
    entries,
    members,
    converged: fit.converged,
    iterations: fit.iterations,
  };
}
