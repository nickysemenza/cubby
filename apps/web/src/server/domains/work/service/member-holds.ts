import type { Database } from "~/server/db/database";

import { readMemberWorkRecords } from "./work-queue-read";

/**
 * The member's Work queue rows Needs you shows beside kernel gaps; a
 * purchaser question carries one answer per member.
 */
export async function memberNeedsYouAdditional(
  db: Database,
  memberPartyId: Parameters<typeof readMemberWorkRecords>[1],
  offersActionsFor: (
    row: Awaited<ReturnType<typeof readMemberWorkRecords>>[number],
  ) => boolean = () => true,
) {
  const records = await readMemberWorkRecords(db, memberPartyId);
  const actionable = records.filter(offersActionsFor);
  const { PURCHASER_QUESTION_REASON } =
    await import("~/server/domains/email/repo/work-sources");
  const { PURCHASE_LINK_QUESTION_REASON } =
    await import("~/server/domains/email/repo/work-sources");
  const { purchaserQuestionActions } =
    await import("~/server/domains/purchase-import/repo/purchaser-evidence");
  const { purchaseLinkQuestionActions } =
    await import("~/server/domains/purchase-import/repo/email-purchase-decision");
  const actions = await purchaserQuestionActions(
    db,
    actionable
      .filter(
        (row) =>
          row.entity === "email" &&
          row.reason.startsWith(PURCHASER_QUESTION_REASON),
      )
      .map((row) => row.id),
  );
  const linkActions = await purchaseLinkQuestionActions(
    db,
    actionable
      .filter(
        (row) =>
          row.entity === "email" &&
          row.reason === PURCHASE_LINK_QUESTION_REASON,
      )
      .map((row) => row.id),
  );
  return actionable.flatMap(({ entity, id, reason, since }) => {
    const offered = linkActions.get(id) ?? actions.get(id);
    const [first, ...rest] = offered ?? [];
    return first && since
      ? [
          {
            entity,
            shortcode: id,
            firstGap: reason,
            since,
            reconciler: "email:import-gap",
            gapKind: "decision" as const,
            workClass: "member_hold" as const,
            holdKind: "identity_ambiguity" as const,
            actions: [first, ...rest] satisfies [typeof first, ...typeof rest],
          },
        ]
      : [];
  });
}
