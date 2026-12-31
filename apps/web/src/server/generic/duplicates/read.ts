import {
  duplicatesListOutputSchema,
  type DuplicateCauseRef,
  type DuplicateListRank,
  type DuplicateMember,
  type DuplicateRow,
  type DuplicatesListInput,
  type DuplicatesListOutput,
  type DuplicateTypeGroup,
} from "@cubby/schemas/duplicates";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { and, asc, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  needsYouQuestion,
  needsYouQuestionStatus,
} from "~/server/db/tables/needs-you";
import { suggestMergeSurvivor } from "~/server/generic/merge/repo/core";

import type { DuplicateMemberDisplay, DuplicateTypeRegistry } from "./registry";
import {
  extractMetadataMemberIds,
  LIKELY_DUPLICATES_CLUSTER_KEY,
  likelyDuplicateDedupeKey,
  parseLikelyDuplicateMetadata,
  type LikelyDuplicateMetadata,
} from "./storage";
import { formatStoredDuplicateEvidence } from "./wording";

const RANK_SORT_ORDER: Readonly<Record<DuplicateListRank, number>> = {
  proof: 0,
  likely: 1,
  possible: 2,
};

const addIds = (
  byEntity: Map<ShortcodeEntity, Set<string>>,
  entity: ShortcodeEntity,
  ids: readonly string[],
) => {
  let set = byEntity.get(entity);
  if (!set) {
    set = new Set();
    byEntity.set(entity, set);
  }
  for (const id of ids) set.add(id);
};

/**
 * Set-based read for `duplicates.list`. Groups open rows by registered type
 * with declared display facts, central wording, optional AI note, and resolved
 * upstream cause references. Zero per-row queries and zero type-name branches.
 */
export async function readLikelyDuplicatesList(
  db: Database,
  registry: DuplicateTypeRegistry,
  input: DuplicatesListInput = {},
): Promise<DuplicatesListOutput> {
  const q = repositoryQueries(db);
  const requestedEntity = input.entity;

  // Query 1: all open Likely duplicates rows (optionally narrowed to one type).
  const openRows = await q
    .select()
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        requestedEntity
          ? eq(needsYouQuestion.primaryEntity, requestedEntity)
          : undefined,
      ),
    )
    .orderBy(asc(needsYouQuestion.createdAt), asc(needsYouQuestion.id));

  type ParsedRow = {
    readonly id: string;
    readonly dedupeKey: string;
    readonly createdAt: Date;
    readonly meta: LikelyDuplicateMetadata;
  };

  const parsedRows: ParsedRow[] = [];
  const openQuestionIdByDedupeKey = new Map<string, string>();
  const memberIdsByEntity = new Map<ShortcodeEntity, Set<string>>();
  const missingCauseDedupeKeys = new Set<string>();

  for (const row of openRows) {
    const meta = parseLikelyDuplicateMetadata(row.metadata);
    if (!meta || !registry.get(meta.entity)) continue;
    parsedRows.push({
      id: row.id,
      dedupeKey: row.dedupeKey,
      createdAt: row.createdAt,
      meta,
    });
    openQuestionIdByDedupeKey.set(row.dedupeKey, row.id);
    addIds(
      memberIdsByEntity,
      meta.entity,
      extractMetadataMemberIds(meta.members),
    );
    if (meta.cause && registry.get(meta.cause.entity)) {
      addIds(memberIdsByEntity, meta.cause.entity, meta.cause.memberIds);
    }
  }

  // Query 2 (only when entity-filtered rows reference a cause from another type):
  // resolve the causing open question ids in one set-based query.
  if (requestedEntity) {
    for (const row of parsedRows) {
      if (!row.meta.cause) continue;
      const causeDedupeKey = likelyDuplicateDedupeKey(row.meta.cause.pairKey);
      if (!openQuestionIdByDedupeKey.has(causeDedupeKey)) {
        missingCauseDedupeKeys.add(causeDedupeKey);
      }
    }
    if (missingCauseDedupeKeys.size > 0) {
      const causeRows = await q
        .select({
          id: needsYouQuestion.id,
          dedupeKey: needsYouQuestion.dedupeKey,
        })
        .from(needsYouQuestion)
        .where(
          and(
            eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
            eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
            inArray(needsYouQuestion.dedupeKey, [...missingCauseDedupeKeys]),
          ),
        );
      for (const causeRow of causeRows) {
        openQuestionIdByDedupeKey.set(causeRow.dedupeKey, causeRow.id);
      }
    }
  }

  // Query 3: one set-based display-fact batch load per entity present across
  // rows and causes.
  const displayByEntity = new Map<
    ShortcodeEntity,
    ReadonlyMap<string, DuplicateMemberDisplay>
  >();
  await Promise.all(
    [...memberIdsByEntity.entries()].map(async ([entity, idSet]) => {
      const entry = registry.get(entity);
      if (!entry || idSet.size === 0) return;
      displayByEntity.set(entity, await entry.loadDisplay(db, [...idSet]));
    }),
  );

  const rowsByEntity = new Map<
    ShortcodeEntity,
    { listed: DuplicateRow[]; possible: DuplicateRow[] }
  >();

  for (const row of parsedRows) {
    const entry = registry.get(row.meta.entity);
    if (!entry) continue;
    const displayMap = displayByEntity.get(row.meta.entity);
    if (!displayMap) continue;

    const members: DuplicateMember[] = [];
    const memberDisplays: DuplicateMemberDisplay[] = [];
    let missingMember = false;
    if (row.meta.members.kind === "pair") {
      for (const memberId of row.meta.members.memberIds) {
        const display = displayMap.get(memberId);
        if (!display) {
          missingMember = true;
          break;
        }
        memberDisplays.push(display);
        members.push({
          entity: row.meta.entity,
          id: display.shortcode,
          label: display.label,
          role: "member",
          facts: [...display.facts],
        });
      }
    } else {
      const targetDisplay = displayMap.get(row.meta.members.targetId);
      if (!targetDisplay) {
        missingMember = true;
      } else {
        memberDisplays.push(targetDisplay);
        members.push({
          entity: row.meta.entity,
          id: targetDisplay.shortcode,
          label: targetDisplay.label,
          role: "target",
          facts: [...targetDisplay.facts],
        });
        for (const donorId of row.meta.members.donorIds) {
          const donorDisplay = displayMap.get(donorId);
          if (!donorDisplay) {
            missingMember = true;
            break;
          }
          memberDisplays.push(donorDisplay);
          members.push({
            entity: row.meta.entity,
            id: donorDisplay.shortcode,
            label: donorDisplay.label,
            role: "donor",
            facts: [...donorDisplay.facts],
          });
        }
      }
    }
    if (missingMember) continue;

    let defaultKeepId = members[0]!.id;
    if (
      row.meta.members.kind === "pair" &&
      memberDisplays.every(
        (display) =>
          display.connectionCount !== undefined &&
          display.createdAt !== undefined,
      )
    ) {
      const suggested = suggestMergeSurvivor(
        memberDisplays.map((display) => ({
          id: display.shortcode,
          connectionCount: display.connectionCount!,
          createdAt: display.createdAt!,
        })),
      );
      if (suggested) defaultKeepId = suggested.id;
    }

    let cause: DuplicateCauseRef | null = null;
    if (row.meta.cause) {
      const causeDisplayMap = displayByEntity.get(row.meta.cause.entity);
      const leftCause = causeDisplayMap?.get(row.meta.cause.memberIds[0]);
      const rightCause = causeDisplayMap?.get(row.meta.cause.memberIds[1]);
      if (leftCause && rightCause) {
        const [first, second] =
          leftCause.shortcode <= rightCause.shortcode
            ? [leftCause, rightCause]
            : [rightCause, leftCause];
        cause = {
          entity: row.meta.cause.entity,
          questionId:
            openQuestionIdByDedupeKey.get(
              likelyDuplicateDedupeKey(row.meta.cause.pairKey),
            ) ?? null,
          pairKey: `${first.shortcode}|${second.shortcode}`,
          memberRefs: [
            {
              entity: row.meta.cause.entity,
              id: first.shortcode,
              label: first.label,
            },
            {
              entity: row.meta.cause.entity,
              id: second.shortcode,
              label: second.label,
            },
          ],
        };
      }
    }

    const wireRow: DuplicateRow = {
      id: row.id,
      entity: row.meta.entity,
      kind: row.meta.members.kind,
      rank: row.meta.rank,
      digest: row.meta.digest,
      members,
      defaultKeepId,
      evidence: row.meta.evidence.map((item) => ({
        code: item.code,
        weight: item.weight,
        text: formatStoredDuplicateEvidence(item),
      })),
      aiNote: row.meta.aiNote ?? null,
      cause,
      isMergeAvailable: entry.isMergeAvailable,
      createdAt: row.createdAt.toISOString(),
    };

    let bucket = rowsByEntity.get(row.meta.entity);
    if (!bucket) {
      bucket = { listed: [], possible: [] };
      rowsByEntity.set(row.meta.entity, bucket);
    }
    if (row.meta.rank === "possible") {
      bucket.possible.push(wireRow);
    } else {
      bucket.listed.push(wireRow);
    }
  }

  const sortRows = (rows: DuplicateRow[]) =>
    rows.sort((left, right) => {
      const rankDiff = RANK_SORT_ORDER[left.rank] - RANK_SORT_ORDER[right.rank];
      if (rankDiff !== 0) return rankDiff;
      if (left.createdAt !== right.createdAt) {
        return left.createdAt < right.createdAt ? -1 : 1;
      }
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });

  const targetEntries = requestedEntity
    ? (() => {
        const entry = registry.get(requestedEntity);
        return entry ? [entry] : [];
      })()
    : registry.entries.filter((entry) => {
        const bucket = rowsByEntity.get(entry.entity);
        return (
          entry.active ||
          (bucket !== undefined &&
            (bucket.listed.length > 0 || bucket.possible.length > 0))
        );
      });

  const groups: DuplicateTypeGroup[] = [];
  let totalCount = 0;
  let possibleCount = 0;

  for (const entry of targetEntries) {
    const bucket = rowsByEntity.get(entry.entity) ?? {
      listed: [],
      possible: [],
    };
    const listed = sortRows(bucket.listed);
    const possible = sortRows(bucket.possible);
    totalCount += listed.length;
    possibleCount += possible.length;
    groups.push({
      entity: entry.entity,
      label: entry.label,
      count: listed.length,
      isMergeAvailable: entry.isMergeAvailable,
      rows: listed,
      possibleRows: possible,
    });
  }

  return duplicatesListOutputSchema.parse({
    totalCount,
    possibleCount,
    groups,
  });
}
