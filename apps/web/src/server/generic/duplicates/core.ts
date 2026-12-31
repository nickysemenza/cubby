import { createHash } from "node:crypto";

import type { Entity } from "@cubby/schemas/entity-core";

import type { Database } from "~/server/db/database";

/** Weight of one piece of evidence in a duplicate evaluation. */
export type EvidenceWeight = "proof" | "strong" | "weak" | "against" | "veto";

/** Overall rank of a candidate pair or group after combining all evidence. */
export type DuplicateRank = "proof" | "likely" | "possible" | "none";

export type EvidenceFactValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | readonly (string | number | bigint)[];

export type EvidenceFacts = Readonly<Record<string, EvidenceFactValue>>;

/** One structured evidence signal emitted by a domain policy (wording lives separately). */
export type DuplicateEvidenceItem<
  Code extends string = string,
  Facts extends EvidenceFacts = EvidenceFacts,
> = {
  readonly code: Code;
  readonly weight: EvidenceWeight;
  readonly facts: Facts;
};

/** Optional upstream duplicate pair that explains why this pair exists. */
export type DuplicateCause = {
  readonly entity: Entity;
  readonly pairKey: string;
  readonly memberIds: readonly [string, string];
};

/**
 * Every candidate is either an unordered 2-record pair or a target record
 * paired with a set of donor records (such as split charges summing to one
 * order). The core handles both identically with no entity-specific branches.
 */
export type DuplicateCandidateBase<Id extends string = string> =
  | {
      readonly kind: "pair";
      readonly leftId: Id;
      readonly rightId: Id;
    }
  | {
      readonly kind: "group";
      readonly targetId: Id;
      readonly donorIds: readonly Id[];
    };

export type DuplicateSweepCursor<Id extends string = string> = {
  /** Exclusive keyset cursor on the anchor record id for the next page. */
  readonly afterId: Id;
};

/** Read scope for a duplicate detector: either a paged sweep or targeted record ids. */
export type DuplicateScope<Id extends string = string> =
  | {
      readonly kind: "sweep";
      readonly afterId?: Id | null;
      readonly limit?: number;
    }
  | {
      readonly kind: "ids";
      readonly ids: readonly Id[];
    };

export type DuplicateCandidateBatch<
  Candidate extends DuplicateCandidateBase<Id>,
  Id extends string = string,
> = {
  readonly candidates: readonly Candidate[];
  readonly nextCursor: DuplicateSweepCursor<Id> | null;
};

export type DetectedDuplicate<
  Candidate extends DuplicateCandidateBase<Id>,
  Evidence extends DuplicateEvidenceItem = DuplicateEvidenceItem,
  Id extends string = string,
> = {
  readonly entity: Entity;
  readonly key: string;
  readonly memberIds: readonly Id[];
  readonly candidate: Candidate;
  readonly evidence: readonly Evidence[];
  readonly rank: DuplicateRank;
  readonly digest: string;
  readonly cause: DuplicateCause | null;
};

export type DetectDuplicatesOptions = {
  /** Include candidates ranked `none` (useful for diagnostics and tests). */
  readonly includeNone?: boolean;
};

export type DetectDuplicatesResult<
  Candidate extends DuplicateCandidateBase<Id>,
  Evidence extends DuplicateEvidenceItem = DuplicateEvidenceItem,
  Id extends string = string,
> = {
  readonly results: readonly DetectedDuplicate<Candidate, Evidence, Id>[];
  readonly nextCursor: DuplicateSweepCursor<Id> | null;
};

export type DuplicateDetectorDefinition<
  E extends Entity,
  Candidate extends DuplicateCandidateBase<Id>,
  Evidence extends DuplicateEvidenceItem = DuplicateEvidenceItem,
  Id extends string = string,
> = {
  readonly entity: E;
  readonly candidates: (
    db: Database,
    scope: DuplicateScope<Id>,
  ) => Promise<DuplicateCandidateBatch<Candidate, Id>>;
  readonly evidence: (candidate: Candidate) => readonly Evidence[];
  readonly cause?: (candidate: Candidate) => DuplicateCause | null;
  /**
   * Set true when `candidates()` can emit multi-record `group` candidates so
   * `detect()` checks whether standalone lower-ranked pairs on a sweep page
   * are subsumed by a `likely`/`proof` group anchored on another page.
   */
  readonly supportsGroups?: boolean;
};

export type DuplicateDetector<
  E extends Entity = Entity,
  Candidate extends DuplicateCandidateBase<Id> = DuplicateCandidateBase<never>,
  Evidence extends DuplicateEvidenceItem = DuplicateEvidenceItem,
  Id extends string = string,
> = {
  readonly entity: E;
  readonly candidates: (
    db: Database,
    scope: DuplicateScope<Id>,
  ) => Promise<DuplicateCandidateBatch<Candidate, Id>>;
  readonly evidence: (candidate: Candidate) => readonly Evidence[];
  readonly cause: (candidate: Candidate) => DuplicateCause | null;
  readonly evaluate: (
    candidates: readonly Candidate[],
  ) => readonly DetectedDuplicate<Candidate, Evidence, Id>[];
  readonly detect: (
    db: Database,
    scope: DuplicateScope<Id>,
    options?: DetectDuplicatesOptions,
  ) => Promise<DetectDuplicatesResult<Candidate, Evidence, Id>>;
};

/** Default number of anchor records scanned per sweep page. */
export const DEFAULT_SWEEP_PAGE_LIMIT = 200;

/** Hard upper bound on anchor records scanned in one sweep page. */
export const MAX_SWEEP_PAGE_LIMIT = 500;

const byCodeUnit = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

/** Clamp a requested sweep page size into `[1, MAX_SWEEP_PAGE_LIMIT]`. */
export function clampSweepLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_SWEEP_PAGE_LIMIT;
  }
  return Math.max(1, Math.min(MAX_SWEEP_PAGE_LIMIT, Math.floor(limit)));
}

/**
 * Canonical unordered pair key (`entity:minId|entity:maxId`), identical to
 * `identityPairKey` / `Decision(channel='identity')`.
 */
export function canonicalPairKey(
  entity: Entity,
  leftId: string,
  rightId: string,
): string {
  const left = `${entity}:${leftId}`;
  const right = `${entity}:${rightId}`;
  return left <= right ? `${left}|${right}` : `${right}|${left}`;
}

/** Sorted unique member ids of a candidate pair or donor group. */
export function candidateMemberIds<Id extends string>(
  candidate: DuplicateCandidateBase<Id>,
): readonly Id[] {
  if (candidate.kind === "pair") {
    return candidate.leftId <= candidate.rightId
      ? [candidate.leftId, candidate.rightId]
      : [candidate.rightId, candidate.leftId];
  }
  const unique = [...new Set([candidate.targetId, ...candidate.donorIds])];
  return unique.sort(byCodeUnit);
}

/**
 * Canonical unordered key for a pair or multi-donor group.
 * For 2-record pairs this is identical to `identityPairKey(entity, a, b)`.
 */
export function canonicalCandidateKey(
  entity: Entity,
  candidate: DuplicateCandidateBase,
): string {
  if (candidate.kind === "pair") {
    return canonicalPairKey(entity, candidate.leftId, candidate.rightId);
  }
  const members = candidateMemberIds(candidate);
  if (members.length === 2) {
    return canonicalPairKey(entity, members[0]!, members[1]!);
  }
  return members.map((id) => `${entity}:${id}`).join("|");
}

function canonicalizeValue(value: unknown): unknown {
  if (typeof value === "bigint") {
    return { $bigint: value.toString() };
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(byCodeUnit)) {
      sorted[key] = canonicalizeValue(record[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Deterministic, order-independent SHA-256 hex digest of a candidate's evidence.
 * Used to detect when evidence has changed materially since an earlier pass.
 */
export function evidenceDigest(
  evidence: readonly DuplicateEvidenceItem[],
): string {
  const canonicalItems = evidence
    .map((item) =>
      JSON.stringify(
        canonicalizeValue({
          code: item.code,
          weight: item.weight,
          facts: item.facts,
        }),
      ),
    )
    .sort(byCodeUnit);
  return createHash("sha256")
    .update(JSON.stringify(canonicalItems))
    .digest("hex");
}

const RANK_BY_LEVEL: readonly DuplicateRank[] = [
  "none",
  "possible",
  "likely",
  "proof",
];

const RANK_LEVEL: Readonly<Record<DuplicateRank, number>> = {
  none: 0,
  possible: 1,
  likely: 2,
  proof: 3,
};

/**
 * Shared, pure ranking of a single candidate's evidence before applying the
 * single-match rule:
 * - Any `veto` always yields `none`.
 * - Highest positive weight sets the base level (`proof`=3, `strong`=2, `weak`=1).
 * - Each `against` lowers the rank by one level (clamped at `none`).
 */
export function rankEvidence(
  evidence: readonly DuplicateEvidenceItem[],
): DuplicateRank {
  let baseLevel = 0;
  let againstCount = 0;
  for (const item of evidence) {
    if (item.weight === "veto") return "none";
    if (item.weight === "proof") baseLevel = Math.max(baseLevel, 3);
    else if (item.weight === "strong") baseLevel = Math.max(baseLevel, 2);
    else if (item.weight === "weak") baseLevel = Math.max(baseLevel, 1);
    else if (item.weight === "against") againstCount += 1;
  }
  if (baseLevel === 0) return "none";
  const adjusted = Math.max(0, baseLevel - againstCount);
  return RANK_BY_LEVEL[adjusted] ?? "none";
}

/**
 * Enforces the single-match requirement for `proof`: a candidate stays `proof`
 * only when every record in it has no other non-`none` candidate match.
 * Otherwise it is lowered to `likely`.
 */
export function applySingleMatchRule<
  T extends {
    readonly key: string;
    readonly memberIds: readonly string[];
    readonly rank: DuplicateRank;
  },
>(
  items: readonly T[],
  externalMatchesByMemberId?: ReadonlyMap<string, ReadonlySet<string>>,
): T[] {
  const matchesByMember = new Map<string, Set<string>>();
  const recordMatch = (memberId: string, candidateKey: string) => {
    let set = matchesByMember.get(memberId);
    if (!set) {
      set = new Set();
      matchesByMember.set(memberId, set);
    }
    set.add(candidateKey);
  };

  if (externalMatchesByMemberId) {
    for (const [memberId, keys] of externalMatchesByMemberId) {
      for (const key of keys) recordMatch(memberId, key);
    }
  }
  for (const item of items) {
    if (item.rank === "none") continue;
    for (const memberId of item.memberIds) {
      recordMatch(memberId, item.key);
    }
  }

  return items.map((item) => {
    if (item.rank !== "proof") return item;
    const uniqueForAllMembers = item.memberIds.every(
      (memberId) => (matchesByMember.get(memberId)?.size ?? 0) <= 1,
    );
    return uniqueForAllMembers ? item : { ...item, rank: "likely" as const };
  });
}

/**
 * Drops standalone `pair` candidates that are strictly lower-ranked than a
 * `likely` or `proof` `group` candidate containing both members of the pair.
 * Keeps pairs that rank equal to or higher than the covering group.
 */
export function dropSubsumedGroupMemberPairs<
  T extends {
    readonly candidate: DuplicateCandidateBase<string>;
    readonly memberIds: readonly string[];
    readonly rank: DuplicateRank;
  },
>(items: readonly T[], externalGroups: readonly T[] = []): T[] {
  const activeGroups: {
    readonly members: ReadonlySet<string>;
    readonly level: number;
  }[] = [];

  for (const item of [...items, ...externalGroups]) {
    if (
      item.candidate.kind === "group" &&
      (item.rank === "likely" || item.rank === "proof")
    ) {
      activeGroups.push({
        members: new Set(item.memberIds),
        level: RANK_LEVEL[item.rank],
      });
    }
  }
  if (activeGroups.length === 0) return [...items];

  return items.filter((item) => {
    if (item.candidate.kind !== "pair") return true;
    const pairLevel = RANK_LEVEL[item.rank];
    return !activeGroups.some(
      (group) =>
        pairLevel < group.level &&
        item.memberIds.every((id) => group.members.has(id)),
    );
  });
}

/**
 * Declare a read-only duplicate detector for an entity type.
 * The core owns canonical keys, ranking, single-match proof enforcement,
 * evidence digests, and optional cause propagation with zero type branches.
 */
export function defineDuplicateDetector<
  E extends Entity,
  Candidate extends DuplicateCandidateBase<Id>,
  Evidence extends DuplicateEvidenceItem = DuplicateEvidenceItem,
  Id extends string = string,
>(
  definition: DuplicateDetectorDefinition<E, Candidate, Evidence, Id>,
): DuplicateDetector<E, Candidate, Evidence, Id> {
  const causeOf = definition.cause ?? (() => null);

  const evaluateRaw = (
    candidates: readonly Candidate[],
  ): DetectedDuplicate<Candidate, Evidence, Id>[] => {
    const seen = new Set<string>();
    const evaluated: DetectedDuplicate<Candidate, Evidence, Id>[] = [];
    for (const candidate of candidates) {
      const key = canonicalCandidateKey(definition.entity, candidate);
      if (seen.has(key)) continue;
      seen.add(key);
      const evidence = definition.evidence(candidate);
      evaluated.push({
        entity: definition.entity,
        key,
        memberIds: candidateMemberIds(candidate),
        candidate,
        evidence,
        rank: rankEvidence(evidence),
        digest: evidenceDigest(evidence),
        cause: causeOf(candidate),
      });
    }
    return evaluated;
  };

  const evaluate = (
    candidates: readonly Candidate[],
  ): readonly DetectedDuplicate<Candidate, Evidence, Id>[] =>
    dropSubsumedGroupMemberPairs(applySingleMatchRule(evaluateRaw(candidates)));

  const detect = async (
    db: Database,
    scope: DuplicateScope<Id>,
    options?: DetectDuplicatesOptions,
  ): Promise<DetectDuplicatesResult<Candidate, Evidence, Id>> => {
    const batch = await definition.candidates(db, scope);
    let evaluated = applySingleMatchRule(evaluateRaw(batch.candidates));

    // A sweep page (or partial id lookup) may not include every candidate
    // touching the endpoints of a `proof` match or a `possible` pair that
    // belongs to a multi-member `group` anchored on another page. Run at most
    // one bounded `ids` lookup to verify both without emitting out-of-page rows.
    const requestedIdSet =
      scope.kind === "ids" ? new Set<string>(scope.ids) : null;
    const proofMemberIds = evaluated
      .filter((item) => item.rank === "proof")
      .flatMap((item) =>
        requestedIdSet
          ? item.memberIds.filter((id) => !requestedIdSet.has(id))
          : [...item.memberIds],
      );
    const sweepSubsumablePairIds =
      scope.kind === "sweep" && definition.supportsGroups
        ? evaluated
            .filter(
              (item) =>
                item.candidate.kind === "pair" &&
                (item.rank === "possible" || item.rank === "likely"),
            )
            .flatMap((item) => [...item.memberIds])
        : [];
    const memberIdsToVerify = [
      ...new Set([...proofMemberIds, ...sweepSubsumablePairIds]),
    ];

    let externalGroups: DetectedDuplicate<Candidate, Evidence, Id>[] = [];
    if (memberIdsToVerify.length > 0) {
      const peerBatch = await definition.candidates(db, {
        kind: "ids",
        ids: memberIdsToVerify,
      });
      const evaluatedPeers = evaluateRaw(peerBatch.candidates);
      if (proofMemberIds.length > 0) {
        const externalMatches = new Map<string, Set<string>>();
        for (const peer of evaluatedPeers) {
          if (peer.rank === "none") continue;
          for (const memberId of peer.memberIds) {
            let set = externalMatches.get(memberId);
            if (!set) {
              set = new Set();
              externalMatches.set(memberId, set);
            }
            set.add(peer.key);
          }
        }
        evaluated = applySingleMatchRule(evaluated, externalMatches);
      }
      externalGroups = applySingleMatchRule(evaluatedPeers).filter(
        (peer) =>
          peer.candidate.kind === "group" &&
          (peer.rank === "likely" || peer.rank === "proof"),
      );
    }

    evaluated = dropSubsumedGroupMemberPairs(evaluated, externalGroups);

    const results = options?.includeNone
      ? evaluated
      : evaluated.filter((item) => item.rank !== "none");
    return {
      results,
      nextCursor: batch.nextCursor,
    };
  };

  return {
    entity: definition.entity,
    candidates: definition.candidates,
    evidence: definition.evidence,
    cause: causeOf,
    evaluate,
    detect,
  };
}
