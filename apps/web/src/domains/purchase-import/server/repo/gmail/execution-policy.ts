import { aiRefreshRunInput } from "@cubby/schemas/ai-evaluation";
import {
  emailExecutionPolicy,
  type EmailExecutionPolicy,
} from "@cubby/schemas/email-fields";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { mailboxDiscoveryInput } from "@cubby/schemas/mailbox-research";
import {
  isAiRefreshMailRun,
  isMailReclassifyRun,
  mailReclassifyRunInput,
} from "@cubby/schemas/run-fields";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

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

/** Resolve the requesting Run for direct uncertain-mail classification (ADR 0036). */
export async function retainedClassificationOwner(
  db: Database,
  owner: { ledgerPartyId: string; mailboxId: string },
  _inputHash: string,
  requester: string | null,
): Promise<{ id: RunId; askCreatedAtMs: number; retained: boolean } | null> {
  if (!requester) return null;
  const [row] = await getDb(db)
    .select({
      id: run.id,
      status: run.status,
      ledgerPartyId: run.ledgerPartyId,
      input: run.input,
      createdAt: run.createdAt,
      retiredAt: run.retiredAt,
    })
    .from(run)
    .where(and(eq(run.id, runEntityId.parse(requester)), notDeleted(run)))
    .limit(1);
  if (!row || row.retiredAt || row.ledgerPartyId !== owner.ledgerPartyId)
    return null;
  if (row.status !== "running" && row.status !== "paused") return null;
  if (row.status === "running") await gmailExecutionPolicy(db, row.id, owner);
  const retained = z
    .object({ retained: z.literal(true) })
    .safeParse(row.input).success;
  return {
    id: row.id,
    askCreatedAtMs: row.createdAt.getTime(),
    retained,
  };
}

/** No-op under ADR 0036: `Ask` table is retired. */
export async function wakeRetainedMailClassification(
  _db: Database,
  _identity: { ledgerPartyId: string; mailboxId: string; messageId: string },
) {
  return;
}
