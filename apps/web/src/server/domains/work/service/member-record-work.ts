import type { ActorContext } from "@cubby/schemas/context";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import {
  memberCanWork,
  researchChecks,
} from "@cubby/schemas/work-queue-policy";

import type { Database } from "~/server/db";
import { hasMailClassificationWork } from "~/server/domains/purchase-import/repo/gmail/session-classification-read";
import { liveFailingChecks } from "~/server/generic/data-quality/repo/stored";

import { readRecordWorkQueue } from "./work-queue-read";

type MemberRecord = {
  actor: ActorContext;
  id: string;
  memberPartyId: LedgerPartyId;
};

/** Whether a member can still act on this record: unclassified owned mail or member work. */
export async function memberRecordHasWork(
  db: Database,
  { actor, id, memberPartyId }: MemberRecord,
): Promise<boolean> {
  if (await hasMailClassificationWork(db, actor, id, memberPartyId))
    return true;
  const work = await readRecordWorkQueue(db, {
    id,
    memberPartyId,
    memberOnly: true,
    memberWorkOnly: true,
  });
  return work.items.some(memberCanWork);
}

/**
 * Whether a Member session assignment still owes work before it completes.
 * Missing research completes only with a same-Run research receipt and no
 * research check still failing on that catalog record.
 */
export async function memberRecordStillOwed(
  db: Database,
  { actor, id, memberPartyId }: MemberRecord,
  researchReceipt: boolean,
): Promise<boolean> {
  if (await hasMailClassificationWork(db, actor, id, memberPartyId))
    return true;
  const work = await readRecordWorkQueue(db, {
    id,
    memberPartyId,
    memberOnly: true,
    memberWorkOnly: true,
  });
  if (
    work.meta.incompleteDiagnosticSources?.length ||
    work.meta.incompleteProjectIds?.length ||
    work.items.some(memberCanWork)
  )
    return true;
  const missing = work.meta.incompleteSources ?? [];
  if (!missing.length) return false;
  if (!researchReceipt) return true;
  const catalog = missing.every(({ source }) => source === "research:product")
    ? "product"
    : missing.every(({ source }) => source === "research:vendor")
      ? "vendor"
      : null;
  if (!catalog) return true;
  const current = (
    await liveFailingChecks(db, [{ entity: catalog, shortcode: id }])
  ).get(id);
  return !current || [...researchChecks].some((check) => current.has(check));
}
