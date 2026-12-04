import { emailReclassifyResult } from "@cubby/schemas/email-actions";
import { mailReclassifyRunInput } from "@cubby/schemas/run-fields";

import type { Database } from "~/server/db";
import { readReclassificationReceipts } from "~/server/domains/purchase-import/repo/gmail/reclassification-receipt";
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
  if (input.retained) {
    const { classifyRetainedEmail } = await import("./retained-classification");
    return classifyRetainedEmail(
      db,
      owner,
      current,
      target.answerOnly === true,
    );
  }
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
    expectedEmails: {
      [current.messageId]: { emailId: current.id, checksum: target.checksum },
    },
    historyFallback: input.fallback,
  });
  const published = (await readReclassificationReceipts(db, owner.id)).find(
    (row) =>
      row.key ===
      `${owner.id}:reclassification:${current.id}:${target.checksum}`,
  );
  if (published) return published.result;
  const [after, observed] = await Promise.all([
    readReclassifiedEmail(db, current.id),
    readLatestReclassificationObservation(db, owner.id, current.id),
  ]);
  const declined = ingested.declined.find(
    (entry) => entry.messageId === current.messageId,
  );
  if (declined)
    return declined.reason === "changed"
      ? emailReclassifyResult.parse({
          id: current.shortcode,
          outcome: "changed",
          classification: null,
          stage: null,
          conflict: false,
          error: null,
        })
      : result(declined.reason, after, observed);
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
  const applied =
    ingested.saved.includes(current.messageId) ||
    ingested.confirmed.includes(current.messageId) ||
    ingested.unrelated.includes(current.messageId) ||
    ingested.unretained.includes(current.messageId);
  if (!applied)
    return emailReclassifyResult.parse({
      id: current.shortcode,
      outcome: "changed",
      classification: null,
      stage: null,
      conflict: false,
      error: null,
    });
  return result(
    after.classification === current.classification ? "confirmed" : "replaced",
    after,
    observed,
  );
}
