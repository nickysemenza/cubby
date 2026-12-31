import type { ActorContext } from "@cubby/schemas/context";
import {
  keepSeparateDuplicatesOutputSchema,
  type KeepSeparateDuplicatesInput,
  type KeepSeparateDuplicatesOutput,
  type KeepSeparateSkippedRow,
} from "@cubby/schemas/duplicates";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  needsYouQuestion,
  type NeedsYouQuestionAction,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";
import { loadQuestionHooks } from "~/server/entity-kernel/plugins";
import { AppError } from "~/server/errors/app-error";

import type {
  DetectedDuplicate,
  DuplicateCandidateBase,
  DuplicateEvidenceItem,
} from "./core";
import type { DuplicateTypeRegistry } from "./registry";
import {
  extractMetadataMemberIds,
  LIKELY_DUPLICATES_CLUSTER_KEY,
  LIKELY_DUPLICATE_KEEP_SEPARATE_ACTION_ID,
  parseLikelyDuplicateMetadata,
  type LikelyDuplicateMetadata,
} from "./storage";

type ValidatedCandidateRow = {
  readonly row: NeedsYouQuestionRow;
  readonly meta: LikelyDuplicateMetadata;
  readonly action: NeedsYouQuestionAction;
};

/**
 * Keep one or many duplicate rows separate in one serialized call.
 * Reuses `answerNeedsYouQuestion` inside per-row savepoints under `withMoneyLock`,
 * re-reads live evidence once per entity type for all requested members before
 * applying any row, and skips + reports rows that are missing, unsupported, or
 * whose evidence changed relative to that snapshot.
 */
export async function keepSeparateDuplicates(
  db: Database,
  registry: DuplicateTypeRegistry,
  actor: ActorContext,
  memberPartyId: string,
  input: KeepSeparateDuplicatesInput,
): Promise<KeepSeparateDuplicatesOutput> {
  const { openNeedsYouInScope, answerNeedsYouQuestion } =
    await loadQuestionHooks();
  const requestedIds = [...new Set(input.questionIds)];

  const result = await withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const openRows = await q
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
          inArray(needsYouQuestion.id, requestedIds),
          openNeedsYouInScope({
            memberPartyId,
            directMember: true,
            includePossibleDuplicates: true,
          }),
        ),
      );

    const rowById = new Map<string, NeedsYouQuestionRow>(
      openRows.map((row) => [row.id, row]),
    );

    const validatedById = new Map<string, ValidatedCandidateRow>();
    const memberIdsByEntity = new Map<ShortcodeEntity, Set<string>>();

    for (const questionId of requestedIds) {
      const row = rowById.get(questionId);
      if (!row) continue;

      const meta = parseLikelyDuplicateMetadata(row.metadata);
      const entry = meta ? registry.get(meta.entity) : undefined;
      const action = row.actions.find(
        (candidate) =>
          candidate.id === LIKELY_DUPLICATE_KEEP_SEPARATE_ACTION_ID &&
          candidate.kind === "keep_distinct",
      );
      if (!meta || !entry || !action) continue;

      validatedById.set(questionId, { row, meta, action });
      let idSet = memberIdsByEntity.get(meta.entity);
      if (!idSet) {
        idSet = new Set();
        memberIdsByEntity.set(meta.entity, idSet);
      }
      for (const id of extractMetadataMemberIds(meta.members)) {
        idSet.add(id);
      }
    }

    // Re-read live evidence once per entity type under the lock before applying
    // any answer so earlier rows in this call cannot mark later rows stale.
    const liveByEntityAndKey = new Map<
      string,
      DetectedDuplicate<
        DuplicateCandidateBase<string>,
        DuplicateEvidenceItem,
        string
      >
    >();
    for (const [entity, idSet] of memberIdsByEntity) {
      const entry = registry.get(entity);
      if (!entry || idSet.size === 0) continue;
      const liveBatch = await entry.detector.detect(tx, {
        kind: "ids",
        ids: [...idSet],
      });
      for (const candidate of liveBatch.results) {
        liveByEntityAndKey.set(`${entity}::${candidate.key}`, candidate);
      }
    }

    const appliedIds: string[] = [];
    const skipped: KeepSeparateSkippedRow[] = [];

    for (const questionId of requestedIds) {
      const row = rowById.get(questionId);
      if (!row) {
        skipped.push({
          questionId,
          reason: "not_found",
          detail: "Row is already answered, dismissed, or not found.",
        });
        continue;
      }

      const validated = validatedById.get(questionId);
      if (!validated) {
        skipped.push({
          questionId,
          reason: "unsupported",
          detail: "Row does not offer a supported keep-separate action.",
        });
        continue;
      }

      const live = liveByEntityAndKey.get(
        `${validated.meta.entity}::${validated.meta.candidateKey}`,
      );
      if (
        !live ||
        live.rank === "none" ||
        live.digest !== validated.meta.digest ||
        live.rank !== validated.meta.rank
      ) {
        skipped.push({
          questionId,
          reason: "stale_evidence",
          detail:
            "Evidence changed since this row was loaded. Refresh before answering.",
        });
        continue;
      }

      try {
        await repositoryTransactionDatabase(tx, async (savepoint) => {
          await answerNeedsYouQuestion(
            savepoint,
            actor,
            { questionId: validated.row.id, actionId: validated.action.id },
            { memberPartyId, includePossibleDuplicates: true },
          );
        });
        appliedIds.push(validated.row.id);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        if (error.reason === "JOB_NOT_FOUND") {
          skipped.push({
            questionId,
            reason: "not_found",
            detail: error.message,
          });
          continue;
        }
        if (error.reason === "CONSTRAINT_VIOLATION") {
          skipped.push({
            questionId,
            reason: "stale_evidence",
            detail: error.message,
          });
          continue;
        }
        throw error;
      }
    }

    return { appliedIds, skipped };
  });

  return keepSeparateDuplicatesOutputSchema.parse(result);
}
