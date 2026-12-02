import { entitySchema } from "@cubby/schemas/entity";
import { kernelGapKind } from "@cubby/schemas/kernel/stage";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  emailImportWorkSql,
  RESEARCH_REASON,
  PURCHASE_LINK_QUESTION_REASON,
  PURCHASER_QUESTION_REASON,
} from "~/server/domains/email/repo/import-work";

import { readMemberWorkRecords } from "./work-queue-read";

/**
 * The member's Work queue rows Needs you shows beside kernel gaps; a
 * purchaser question carries one answer per member.
 */
export async function memberNeedsYouAdditional(
  db: Database,
  memberPartyId: Parameters<typeof readMemberWorkRecords>[1],
  selection?: Parameters<typeof readMemberWorkRecords>[2],
) {
  const actionable = await readMemberWorkRecords(db, memberPartyId, selection);
  const { purchaserQuestionActions } =
    await import("~/server/domains/purchase-import/repo/purchaser-evidence");
  const { purchaseLinkQuestionActions } =
    await import("~/server/domains/purchase-import/repo/email-purchase-decision");
  const actions: Awaited<ReturnType<typeof purchaserQuestionActions>> =
    new Map();
  for (let offset = 0; offset < actionable.length; offset += 100) {
    const batch = actionable.slice(offset, offset + 100);
    const purchaser = await purchaserQuestionActions(
      db,
      batch
        .filter(({ reason }) => reason.startsWith(PURCHASER_QUESTION_REASON))
        .map(({ id }) => id),
    );
    const links = await purchaseLinkQuestionActions(
      db,
      batch
        .filter(({ reason }) => reason === PURCHASE_LINK_QUESTION_REASON)
        .map(({ id }) => id),
    );
    for (const [id, offered] of [...purchaser, ...links])
      actions.set(id, offered);
  }
  return actionable.flatMap(({ entity, id, reason, since }) => {
    const offered = actions.get(id);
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

/** Source rows join the kernel census before ranking. Purchase-link decisions use their current, evidence-fenced action owner. */
export async function emailNeedsYouSources(
  db: Database,
  party: Parameters<typeof readMemberWorkRecords>[1],
  actor: "you" | "agent" | "evidence" = "you",
) {
  if (actor === "evidence") return {};
  if (actor === "you")
    return { additional: await memberNeedsYouAdditional(db, party) };
  return {
    supplementRows: sql`SELECT jsonb_build_object('entity',${entitySchema.enum.email}::text,'shortcode',mail.shortcode,
    'firstGap',mail.reason,'since',mail.since,'reconciler','email:import-gap','gapKind',${kernelGapKind.enum.decision}::text,
    'workClass',mail.class,'holdKind',NULL,'actions','[]'::jsonb) AS item
    FROM (${emailImportWorkSql()}) mail
    WHERE mail.party=${party}::uuid AND mail.reason=${RESEARCH_REASON}`,
  };
}
