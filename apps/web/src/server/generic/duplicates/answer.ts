import type { ActorContext } from "@cubby/schemas/context";
import {
  keepSeparateDuplicatesOutputSchema,
  type KeepSeparateDuplicatesInput,
  type KeepSeparateDuplicatesOutput,
  type KeepSeparateSkippedRow,
} from "@cubby/schemas/duplicates";
import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  needsYouQuestion,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";
import { loadQuestionHooks } from "~/server/entity-kernel/plugins";
import { AppError } from "~/server/errors/app-error";

import type { DuplicateTypeRegistry } from "./registry";
import {
  extractMetadataMemberIds,
  LIKELY_DUPLICATES_CLUSTER_KEY,
  LIKELY_DUPLICATE_KEEP_SEPARATE_ACTION_ID,
  parseLikelyDuplicateMetadata,
} from "./storage";

/**
 * Keep one or many duplicate rows separate in one serialized call.
 * Reuses `answerNeedsYouQuestion` inside per-row savepoints under `withMoneyLock`,
 * re-reads live evidence under the lock before answering, and skips + reports
 * rows that are missing, whose evidence changed, or that overlap a row already
 * handled in this call.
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

    const appliedIds: string[] = [];
    const skipped: KeepSeparateSkippedRow[] = [];
    const handledMembers = new Set<string>();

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

      const meta = parseLikelyDuplicateMetadata(row.metadata);
      const entry = meta ? registry.get(meta.entity) : undefined;
      const keepAction = row.actions.find(
        (candidate) =>
          candidate.id === LIKELY_DUPLICATE_KEEP_SEPARATE_ACTION_ID &&
          candidate.kind === "keep_distinct",
      );
      if (!meta || !entry || !keepAction) {
        skipped.push({
          questionId,
          reason: "unsupported",
          detail: "Row does not offer a supported keep-separate action.",
        });
        continue;
      }

      const memberIds = extractMetadataMemberIds(meta.members);
      const memberKeys = memberIds.map((id) => `${meta.entity}:${id}`);
      if (memberKeys.some((key) => handledMembers.has(key))) {
        skipped.push({
          questionId,
          reason: "overlaps_handled",
          detail:
            "Shares a record with another row already handled in this call.",
        });
        continue;
      }

      // Re-read live evidence under the money lock before applying the answer.
      const liveBatch = await entry.detector.detect(tx, {
        kind: "ids",
        ids: memberIds,
      });
      const live = liveBatch.results.find(
        (candidate) => candidate.key === meta.candidateKey,
      );
      if (
        !live ||
        live.rank === "none" ||
        live.digest !== meta.digest ||
        live.rank !== meta.rank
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
            { questionId: row.id, actionId: keepAction.id },
            { memberPartyId, includePossibleDuplicates: true },
          );
        });
        appliedIds.push(row.id);
        for (const key of memberKeys) handledMembers.add(key);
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
