import type { Database } from "~/server/db";
import { PURCHASE_LINK_QUESTION_REASON } from "~/server/domains/email/repo/work-sources";
import { purchaseLinkQuestionActions } from "~/server/domains/purchase-import/repo/email-purchase-decision";
import {
  readMemberWorkRecordsWith,
  readMemberAgentEmailRecordsWith,
  readRecordWorkQueueWith,
  readWorkQueueWith,
} from "~/server/generic/work-queue/repo/work-queue";

import { workQueueComposition } from "./work-queue-composition";

/** The household or member queue over every composed work source. */
export const readWorkQueue = async (
  db: Database,
  read: Parameters<typeof readWorkQueueWith>[2],
) => readWorkQueueWith(db, await workQueueComposition(), read);

/** Distinct human Work records and their first reasons in queue order. */
export const readMemberWorkRecords = async (
  db: Database,
  memberPartyId: Parameters<typeof readMemberWorkRecordsWith>[2],
) =>
  readMemberWorkRecordsWith(
    db,
    await workQueueComposition(),
    memberPartyId,
    true,
  );

export const readMemberAgentEmailRecords = async (
  db: Database,
  memberPartyId: Parameters<typeof readMemberAgentEmailRecordsWith>[2],
) =>
  readMemberAgentEmailRecordsWith(
    db,
    await workQueueComposition(),
    memberPartyId,
  );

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
  const actions = (
    await purchaseLinkQuestionActions(db, [target.id], read.memberPartyId)
  ).get(target.id);
  if (!actions?.length) return result;
  return {
    ...result,
    items: result.items.map((row) =>
      row.key === target.key
        ? {
            ...row,
            memberDecision: {
              input: PURCHASE_LINK_QUESTION_REASON,
              since: target.cause?.since ?? null,
              actions,
            },
          }
        : row,
    ),
  };
};
