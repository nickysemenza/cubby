import {
  duplicateEvidenceWeightSchema,
  duplicateListRankSchema,
  LIKELY_DUPLICATES_CLUSTER_KEY,
  type DuplicateListRank,
} from "@cubby/schemas/duplicates";
import { shortcodeEntitySchema } from "@cubby/schemas/needs-you";
import { z } from "zod";

import type {
  NeedsYouQuestionAction,
  NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";

import type {
  DetectedDuplicate,
  DuplicateCandidateBase,
  DuplicateEvidenceItem,
} from "./core";
import { encodeEvidenceFacts } from "./wording";

/** One shared `NeedsYouQuestion.clusterKey` for every type in the Likely duplicates list. */
export { LIKELY_DUPLICATES_CLUSTER_KEY };

/** Stable action id offered on every row in the Likely duplicates list. */
export const LIKELY_DUPLICATE_KEEP_SEPARATE_ACTION_ID = "keep_separate";

/** Canonical `NeedsYouQuestion.dedupeKey` for one candidate pair or multi-donor group. */
export function likelyDuplicateDedupeKey(candidateKey: string): string {
  return `likely-duplicate:${candidateKey}`;
}

const storedBigIntSchema = z.strictObject({
  $bigint: z.string().regex(/^-?\d+$/u),
});

const storedEvidenceScalarSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  storedBigIntSchema,
]);

const storedEvidenceFactValueSchema = z.union([
  storedEvidenceScalarSchema,
  z.array(z.union([z.string(), z.number(), storedBigIntSchema])),
]);

const storedDuplicateEvidenceItemSchema = z.strictObject({
  code: z.string().min(1),
  weight: duplicateEvidenceWeightSchema,
  facts: z.record(z.string(), storedEvidenceFactValueSchema),
});

const storedDuplicateCauseSchema = z.strictObject({
  entity: shortcodeEntitySchema,
  pairKey: z.string().min(1),
  memberIds: z.tuple([z.string().min(1), z.string().min(1)]),
});

const storedDuplicateMembersSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("pair"),
    memberIds: z.tuple([z.string().min(1), z.string().min(1)]),
  }),
  z.strictObject({
    kind: z.literal("group"),
    targetId: z.string().min(1),
    donorIds: z.array(z.string().min(1)).min(1),
  }),
]);

/**
 * Single typed Zod schema validating `NeedsYouQuestion.metadata.duplicateList`
 * for every entity type in the Likely duplicates list.
 */
export const likelyDuplicateMetadataSchema = z.strictObject({
  version: z.literal(1),
  entity: shortcodeEntitySchema,
  candidateKey: z.string().min(1),
  rank: duplicateListRankSchema,
  evidence: z.array(storedDuplicateEvidenceItemSchema).min(1),
  digest: z.string().min(1),
  cause: storedDuplicateCauseSchema.nullable(),
  members: storedDuplicateMembersSchema,
});

export type LikelyDuplicateMetadata = z.infer<
  typeof likelyDuplicateMetadataSchema
>;

type StoredDuplicateMembers = z.infer<typeof storedDuplicateMembersSchema>;

const byCodeUnit = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

/** Ordered member ids: `[left, right]` for a pair, `[target, ...donors]` for a group. */
export function extractMetadataMemberIds(
  members: StoredDuplicateMembers,
): readonly string[] {
  return members.kind === "pair"
    ? members.memberIds
    : [members.targetId, ...members.donorIds];
}

/** Primary record id stored in `NeedsYouQuestion.primaryEntityId` (anchor of the sweep interval). */
export function primaryMemberId(members: StoredDuplicateMembers): string {
  return members.kind === "pair" ? members.memberIds[0] : members.targetId;
}

/** Secondary record id for a 2-record pair, or `null` for a multi-donor group. */
export function secondaryMemberId(
  members: StoredDuplicateMembers,
): string | null {
  return members.kind === "pair" ? members.memberIds[1] : null;
}

/** Build and validate typed metadata for a ranked (`proof` / `likely` / `possible`) detection. */
export function buildLikelyDuplicateMetadata(
  detected: DetectedDuplicate<
    DuplicateCandidateBase<string>,
    DuplicateEvidenceItem,
    string
  >,
): LikelyDuplicateMetadata {
  if (detected.rank === "none") {
    throw new Error(
      `Cannot store unranked duplicate candidate "${detected.key}"`,
    );
  }
  const rank: DuplicateListRank = detected.rank;
  const members: StoredDuplicateMembers =
    detected.candidate.kind === "pair"
      ? {
          kind: "pair",
          memberIds:
            detected.candidate.leftId <= detected.candidate.rightId
              ? [detected.candidate.leftId, detected.candidate.rightId]
              : [detected.candidate.rightId, detected.candidate.leftId],
        }
      : {
          kind: "group",
          targetId: detected.candidate.targetId,
          donorIds: [...new Set(detected.candidate.donorIds)].sort(byCodeUnit),
        };

  const cause = detected.cause
    ? {
        entity: shortcodeEntitySchema.parse(detected.cause.entity),
        pairKey: detected.cause.pairKey,
        memberIds:
          detected.cause.memberIds[0] <= detected.cause.memberIds[1]
            ? ([detected.cause.memberIds[0], detected.cause.memberIds[1]] as [
                string,
                string,
              ])
            : ([detected.cause.memberIds[1], detected.cause.memberIds[0]] as [
                string,
                string,
              ]),
      }
    : null;

  return likelyDuplicateMetadataSchema.parse({
    version: 1,
    entity: shortcodeEntitySchema.parse(detected.entity),
    candidateKey: detected.key,
    rank,
    evidence: detected.evidence.map((item) => ({
      code: item.code,
      weight: item.weight,
      facts: encodeEvidenceFacts(item.facts),
    })),
    digest: detected.digest,
    cause,
    members,
  });
}

/**
 * Parse `NeedsYouQuestion.metadata.duplicateList` with the shared Zod schema.
 * Ignores legacy `aiNote` keys on existing stored rows without requiring a DB
 * migration; new writes omit `aiNote`.
 */
export function parseLikelyDuplicateMetadata(
  metadata: Record<string, unknown> | null | undefined,
): LikelyDuplicateMetadata | null {
  const raw = metadata?.duplicateList;
  const normalized =
    raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? (() => {
          const { aiNote: _legacyAiNote, ...rest } = raw as Record<
            string,
            unknown
          >;
          return rest;
        })()
      : raw;
  const parsed = likelyDuplicateMetadataSchema.safeParse(normalized);
  return parsed.success ? parsed.data : null;
}

function sameCause(
  left: LikelyDuplicateMetadata["cause"],
  right: LikelyDuplicateMetadata["cause"],
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.entity === right.entity &&
    left.pairKey === right.pairKey &&
    left.memberIds[0] === right.memberIds[0] &&
    left.memberIds[1] === right.memberIds[1]
  );
}

function sameMembers(
  left: StoredDuplicateMembers,
  right: StoredDuplicateMembers,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "pair" && right.kind === "pair") {
    return (
      left.memberIds[0] === right.memberIds[0] &&
      left.memberIds[1] === right.memberIds[1]
    );
  }
  if (left.kind === "group" && right.kind === "group") {
    return (
      left.targetId === right.targetId &&
      left.donorIds.length === right.donorIds.length &&
      left.donorIds.every((id, idx) => id === right.donorIds[idx])
    );
  }
  return false;
}

/**
 * True when an already-open row already reflects the exact live detection,
 * so re-running with nothing changed writes nothing.
 */
export function likelyDuplicateMetadataEqual(
  existing: LikelyDuplicateMetadata,
  next: LikelyDuplicateMetadata,
): boolean {
  return (
    existing.entity === next.entity &&
    existing.candidateKey === next.candidateKey &&
    existing.rank === next.rank &&
    existing.digest === next.digest &&
    sameCause(existing.cause, next.cause) &&
    sameMembers(existing.members, next.members)
  );
}

/** True when a member already answered or manually dismissed this row (never reopens). */
export function isMemberSettledDuplicateRow(
  row: Pick<NeedsYouQuestionRow, "status" | "answeredByUserId" | "answeredAt">,
): boolean {
  return (
    row.status === "answered" ||
    row.answeredByUserId !== null ||
    row.answeredAt !== null
  );
}

/** True when the sweep closed this row automatically (reopens when its pair ranks again). */
export function isAutoClosedDuplicateRow(
  row: Pick<NeedsYouQuestionRow, "status" | "answeredByUserId" | "answeredAt">,
): boolean {
  return (
    row.status === "dismissed" &&
    row.answeredByUserId === null &&
    row.answeredAt === null
  );
}

/** Build the generic `keep_distinct` action stored on `NeedsYouQuestion.actions`. */
export function buildLikelyDuplicateActions(
  entity: string,
  members: StoredDuplicateMembers,
): NeedsYouQuestionAction[] {
  return [
    {
      id: LIKELY_DUPLICATE_KEEP_SEPARATE_ACTION_ID,
      label: "Keep separate",
      kind: "keep_distinct",
      payload:
        members.kind === "group"
          ? {
              secondaryEntity: entity,
              candidateIds: [...members.donorIds],
            }
          : {},
    },
  ];
}

/** Build a plain, shortcode-free question prompt naming the compared records. */
export function buildLikelyDuplicatePrompt(
  singularLabel: string,
  pluralLabel: string,
  members: StoredDuplicateMembers,
  memberLabels: readonly (string | null | undefined)[] = [],
): string {
  const singular = singularLabel.toLowerCase();
  const plural = pluralLabel.toLowerCase();
  const count = members.kind === "group" ? members.donorIds.length + 1 : 2;
  const cleanLabels = memberLabels
    .map((label) => label?.trim() ?? "")
    .filter((label) => label.length > 0);

  if (cleanLabels.length === count) {
    const unique = [...new Set(cleanLabels)];
    if (unique.length === 1) {
      return count === 2
        ? `Are these two ${unique[0]} ${plural} the same?`
        : `Are these ${count} ${unique[0]} ${plural} the same?`;
    }
    if (unique.length === 2) {
      return count === 2
        ? `Are ${unique[0]} and ${unique[1]} the same ${singular}?`
        : `Are these ${count} ${plural} (${unique[0]} and ${unique[1]}) the same?`;
    }
    const list = `${unique.slice(0, -1).join(", ")} and ${unique.at(-1)}`;
    return `Are ${list} the same ${singular}?`;
  }

  if (members.kind === "group") {
    return `Are these ${count} ${plural} the same?`;
  }
  return `Are these two ${plural} the same?`;
}
