import { aiRefreshRunInput } from "@cubby/schemas/ai-evaluation";
import {
  emailExecutionPolicy,
  type EmailExecutionPolicy,
} from "@cubby/schemas/email-fields";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  RETAINED_MAIL_CLASSIFICATION_FEATURE,
} from "@cubby/schemas/mailbox-research";
import { isAiRefreshMailRun } from "@cubby/schemas/run-fields";
import {
  isMailReclassifyRun,
  mailReclassifyRunInput,
} from "@cubby/schemas/run-fields";
import { and, eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run } from "~/server/db/schema";
import { askRunCanProduce } from "~/server/kernel/ask-rejection";
import { ASK } from "~/server/kernel/vocab";
import { wakeAfterCommit } from "~/server/kernel/wake";

/** Caller options cannot elevate a missing or classification-only persisted Run. */
export async function gmailExecutionPolicy(
  db: Database,
  runId?: string,
  expected?: {
    ledgerPartyId: string;
    mailboxId: string;
  },
): Promise<EmailExecutionPolicy> {
  if (!runId) return "classification_only";
  const [current] = await getDb(db)
    .select()
    .from(run)
    .where(and(eq(run.id, runEntityId.parse(runId)), notDeleted(run)))
    .limit(1);
  if (!current || current.retiredAt || current.status !== "running")
    throw new Error("Gmail classification Run is no longer executable.");
  if (expected && current.ledgerPartyId !== expected.ledgerPartyId)
    throw new Error("Gmail classification Run belongs to a different member.");
  if (current.purpose === "mail_discovery") {
    const input = mailboxDiscoveryInput.parse(current.input);
    if (expected && input.mailboxId !== expected.mailboxId)
      throw new Error(
        "Gmail classification mailbox is outside its persisted Run.",
      );
    return emailExecutionPolicy.parse(input.executionPolicy);
  }
  if (current.purpose === "mail_import") return "import";
  if (isAiRefreshMailRun(current)) {
    const input = aiRefreshRunInput.parse(current.input);
    if (expected && input.mailboxId !== expected.mailboxId)
      throw new Error("AI refresh mailbox is outside its persisted Run");
    return "classification_only";
  }
  const reclassify = mailReclassifyRunInput.safeParse(current.input);
  if (isMailReclassifyRun(current) && reclassify.success) {
    if (expected && reclassify.data.mailboxId !== expected.mailboxId)
      throw new Error(
        "Gmail classification mailbox is outside its persisted Run.",
      );
    // Reclassify reruns stages; it never authorizes import.
    return "classification_only";
  }
  throw new Error(
    "Gmail classification requires a Mail discovery, Mail import or Reclassify Run.",
  );
}

/** The relevance model runs for import-authorized work and for a member's Reclassify. */
export async function gmailRelevanceAllowed(db: Database, runId: string) {
  if ((await gmailExecutionPolicy(db, runId)) === "import") return true;
  const [current] = await getDb(db)
    .select({ purpose: run.purpose, input: run.input })
    .from(run)
    .where(eq(run.id, runEntityId.parse(runId)))
    .limit(1);
  return (
    current !== undefined &&
    (current.purpose === "mail_discovery" ||
      isMailReclassifyRun(current) ||
      isAiRefreshMailRun(current))
  );
}

/** Resolve the retained Ask's own funding Run; mailbox admission is not a grant. */
export async function retainedClassificationOwner(
  db: Database,
  owner: { ledgerPartyId: string; mailboxId: string },
  inputHash: string,
  requester: string | null,
): Promise<{ id: RunId; askCreatedAtMs: number; retained: boolean } | null> {
  const [row] = (
    await getDb(db).execute<{
      id: RunId;
      paused: boolean;
      askCreatedAtMs: number;
      retained: boolean;
    }>(sql`
    SELECT r.id, r.status=${"paused"} AS paused,
      coalesce(r.input->>'retained'=${"true"}, false) AS retained,
      (extract(epoch FROM a."createdAt") * 1000)::float8 AS "askCreatedAtMs"
    FROM "Ask" a
    JOIN "AskScope" s ON s."askId"=a.id AND s."cancelledAt" IS NULL
    JOIN "Run" r ON r.id=s."runId"
    WHERE a."inputHash"=${inputHash} AND a."cancelledAt" IS NULL
      AND (${requester}::uuid IS NULL OR r.id=${requester}::uuid)
      AND r."ledgerPartyId"=${owner.ledgerPartyId}::uuid
      AND ${askRunCanProduce("r", sql`${"retained_mail"}`)}
      AND (r.status=${"running"} OR r.input->>'mailboxId'=${owner.mailboxId})
    ORDER BY (r.status=${"running"}) DESC, s."createdAt", r.id LIMIT 1`)
  ).rows;
  if (!row) return null;
  if (!row.paused) await gmailExecutionPolicy(db, row.id, owner);
  return row;
}

/** Retention releases a parked Ask or fences an in-flight missing-original read. */
export async function wakeRetainedMailClassification(
  db: Database,
  identity: { ledgerPartyId: string; mailboxId: string; messageId: string },
) {
  const parked = sql`a."availableAt" = 'infinity'::timestamp AND a."waitCause" IS NULL`;
  const { rows } = await getDb(db).execute<{ id: string }>(sql`
    UPDATE "Ask" a SET
      "availableAt" = CASE WHEN ${parked} THEN now() ELSE a."availableAt" END,
      "wakeVersion" = a."wakeVersion" + 1
    WHERE a.feature = ${RETAINED_MAIL_CLASSIFICATION_FEATURE}
      AND a.state IN (${ASK.queued}, ${ASK.sent}) AND a."cancelledAt" IS NULL
      AND ((${parked}) OR a."claimToken" IS NOT NULL)
      AND a.input #>> '{input,owner,ledgerPartyId}' = ${identity.ledgerPartyId}
      AND a.input #>> '{input,owner,mailboxId}' = ${identity.mailboxId}
      AND a.input #>> '{input,message,messageId}' = ${identity.messageId}
    RETURNING a.id`);
  if (rows.length) await wakeAfterCommit(db);
}
