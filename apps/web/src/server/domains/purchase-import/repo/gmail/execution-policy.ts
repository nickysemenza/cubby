import { aiRefreshRunInput } from "@cubby/schemas/ai-evaluation";
import {
  emailExecutionPolicy,
  type EmailExecutionPolicy,
} from "@cubby/schemas/email-fields";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  MAIL_DISCOVERY_ADMISSION_WAIT,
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
): Promise<RunId | null> {
  const [row] = (
    await getDb(db).execute<{ id: RunId; paused: boolean }>(sql`
    SELECT r.id, r.status=${"paused"} AS paused FROM "Ask" a
    JOIN "AskScope" s ON s."askId"=a.id AND s."cancelledAt" IS NULL
    JOIN "Run" r ON r.id=s."runId"
    WHERE a."inputHash"=${inputHash} AND a."cancelledAt" IS NULL
      AND (${requester}::uuid IS NULL OR r.id=${requester}::uuid)
      AND r."ledgerPartyId"=${owner.ledgerPartyId}::uuid AND r."retiredAt" IS NULL AND ${notDeleted("r")}
      AND (r.status=${"running"} OR (r.status=${"paused"} AND r.purpose=${"mail_discovery"}
        AND r."failureCode"=${MAIL_DISCOVERY_ADMISSION_WAIT} AND r.input->>'mailboxId'=${owner.mailboxId}))
    ORDER BY (r.status=${"running"}) DESC, s."createdAt", r.id LIMIT 1`)
  ).rows;
  if (!row) return null;
  if (!row.paused) await gmailExecutionPolicy(db, row.id, owner);
  return row.id;
}
