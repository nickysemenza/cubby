import type { Database } from "~/server/db";
import { PURCHASE_LINK_QUESTION_REASON } from "~/server/domains/email/repo/import-question-policy";
import { readEmailImportHold } from "~/server/domains/email/service/import-hold";
import {
  readRecordWorkQueueWith,
  readReviewWorkRowsWith,
  readWorkCausesWith,
} from "~/server/generic/work-queue/repo/work-queue";

import { workQueueComposition } from "./work-queue-composition";

export const readWorkCauses = async (
  db: Database,
  read: Parameters<typeof readWorkCausesWith>[2],
) => readWorkCausesWith(db, await workQueueComposition(), read);

export const readReviewWorkRows = async (
  db: Database,
  read: Parameters<typeof readReviewWorkRowsWith>[2],
) => readReviewWorkRowsWith(db, await workQueueComposition(), read);

/** One record's rows of the same sources and routing, evaluated live. */
export const readRecordWorkQueue = async (
  db: Database,
  read: Parameters<typeof readRecordWorkQueueWith>[2] & {
    memberDecision?: boolean;
  },
) => {
  const result = await readRecordWorkQueueWith(
    db,
    await workQueueComposition(),
    read,
  );
  if (!read.memberDecision || !read.memberPartyId) return result;
  const target = result.items.find(
    (row) =>
      row.entity === "email" &&
      row.executor === "human" &&
      row.reason === PURCHASE_LINK_QUESTION_REASON &&
      row.key === `email:import-gap:${read.id}`,
  );
  if (!target?.id) return result;
  const memberDecision = await readEmailImportHold(
    db,
    read.memberPartyId,
    target.id,
  );
  if (!memberDecision) return result;
  return {
    ...result,
    items: result.items.map((row) =>
      row.key === target.key
        ? {
            ...row,
            memberDecision,
          }
        : row,
    ),
  };
};
