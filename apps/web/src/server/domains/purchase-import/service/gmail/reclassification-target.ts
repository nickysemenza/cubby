import { emailReclassifyResult } from "@cubby/schemas/email-actions";
import { mailReclassifyRunInput } from "@cubby/schemas/run-fields";

import type { Database } from "~/server/db";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/server/domains/purchase-import/repo/mail-source-identity";
import type { RunRow } from "~/server/domains/run/repo/ai-work-state";

import { deferClassificationRefresh } from "../../repo/gmail/admitted-source";
import { gmailProviderForUser } from "../../repo/gmail/provider";
import {
  readLatestReclassificationObservation,
  readReclassifiedEmail,
} from "../../repo/gmail/reclassification-work";
import {
  ingestGmailMessages,
  isHistoryClassificationAvailable,
} from "./ingest";

export type ReclassificationPorts = Pick<
  Parameters<typeof ingestGmailMessages>[2],
  "triage" | "relevance" | "candidateChoice" | "storage"
>;

/** The Run claim fences execution; publication rechecks the captured Email evidence. */
export async function executeReclassificationTarget(
  db: Database,
  owner: RunRow,
  target: ReturnType<typeof mailReclassifyRunInput.parse>["emails"][number],
  ports: ReclassificationPorts = {},
) {
  const input = mailReclassifyRunInput.parse(owner.input);
  const current = await readReclassifiedEmail(db, target.emailId);
  const result = (
    outcome: string,
    after = current,
    observed?: Awaited<
      ReturnType<typeof readLatestReclassificationObservation>
    >,
  ) =>
    emailReclassifyResult.parse({
      id: current?.shortcode ?? target.emailId,
      outcome,
      classification: observed?.classification ?? after?.classification ?? null,
      stage: observed?.stage ?? after?.classificationStage ?? null,
      conflict: observed?.conflict?.kind === "member_review",
      error: null,
    });
  if (!current || current.deletedAt) return result("removed");
  if (
    current.ledgerPartyId !== owner.ledgerPartyId ||
    current.mailboxId !== input.mailboxId
  )
    throw new Error(
      "Reclassification Email is outside its member/mailbox roster",
    );
  if (current.checksum !== target.checksum) return result("changed");
  if (input.fallback && !(await isHistoryClassificationAvailable(db, current)))
    return result("frozen");
  if (
    current.classificationVersion === HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION ||
    (await deferClassificationRefresh(db, "classification_only", current))
  )
    return result("frozen");
  if (
    input.fallback &&
    (!target.messageId ||
      target.messageId !== current.messageId ||
      !/^[a-f0-9]{64}$/u.test(target.checksum))
  )
    return result("changed");
  const provider = await gmailProviderForUser(
    db,
    owner.actorUserId,
    input.mailboxId,
  );
  const ingested = await ingestGmailMessages(db, provider, {
    ...ports,
    ledgerPartyId: current.ledgerPartyId,
    mailboxId: input.mailboxId,
    messageIds: [current.messageId],
    runId: owner.id,
    reclassify: true,
    historyFallback: input.fallback,
  });
  const [after, observed] = await Promise.all([
    readReclassifiedEmail(db, current.id),
    readLatestReclassificationObservation(db, owner.id, current.id),
  ]);
  const kept = ingested.kept.find(
    (entry) => entry.messageId === current.messageId,
  );
  if (kept) return result(kept.reason, after, observed);
  if (
    ingested.deleted.includes(current.messageId) ||
    ingested.excluded.includes(current.messageId) ||
    !after ||
    after.deletedAt ||
    after.status === "deleted"
  )
    return result("removed", after, observed);
  if (after.checksum !== target.checksum)
    return result("changed", after, observed);
  return result(
    after.classification === current.classification ? "confirmed" : "replaced",
    after,
    observed,
  );
}
