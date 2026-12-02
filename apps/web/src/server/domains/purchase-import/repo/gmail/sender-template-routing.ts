import type { ActorContext } from "@cubby/schemas/context";
import {
  emailSenderTemplateEvidence,
  mailSenderOutcome,
  type EmailSenderTemplateEvidence,
} from "@cubby/schemas/email-observations";
import { type LedgerPartyId, type RunId } from "@cubby/schemas/identifiers";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { email, mailHandlingReceipt } from "~/server/db/retained-tables";
import { emailLinkedSql } from "~/server/domains/email/repo/email-sql";
import type { GmailNormalizedMessage } from "~/server/domains/purchase-import/repo/gmail/types";
import { publishRunFinding } from "~/server/domains/run/repo/run-finding";
import { recordChange } from "~/server/generic/changes/repo/change";

import { senderTemplate } from "../../policy/sender-template";

const RULE_PREFIX = "mail-sender-rule:";
const disabledKey = (key: string) => `mail-sender-disabled:${key}`;
const MIN_OUTCOMES = 5;
const HISTORY_DAYS = 180;

const senderRuleReceipt = z.object({
  kind: z.literal("sender_template_rule"),
  family: emailSenderTemplateEvidence.shape.family,
  count: z.number().int().min(MIN_OUTCOMES),
  outcome: mailSenderOutcome,
});

type EmailRow = typeof email.$inferSelect;
type RouteInput = NonNullable<Awaited<ReturnType<typeof senderRoutingInput>>>;
type Route = NonNullable<EmailSenderTemplateEvidence["route"]>;
type SenderTemplateMatch =
  | { route: Route; disagreedEmailId?: never }
  | { route?: never; disagreedEmailId: EmailRow["id"] };

export async function senderRoutingInput(
  owner: LedgerPartyId,
  normalized: GmailNormalizedMessage,
) {
  const { mail } = normalized;
  const template = await senderTemplate(mail);
  if (!template || !mail.internalDate) return null;
  const attachments = [
    ...new Set(normalized.attachments.map((part) => part.mimeType)),
  ].sort();
  if (attachments.includes("message/rfc822")) return null;
  const key = await sha256Hex(
    JSON.stringify([owner, mail.mailboxId, template.family]),
  );
  const sample = await sha256Hex(JSON.stringify([key, mail.messageId]));
  return {
    owner,
    key,
    sender: template.sender,
    family: template.family,
    attachments,
    mailbox: mail.mailboxId,
    message: mail.messageId,
    at: new Date(mail.internalDate),
    sampled: Number.parseInt(sample.slice(0, 8), 16) % 20 === 0,
  };
}

/** One sender's live originals. A correction on any of its messages blocks the family. */
export async function readSenderTemplateRoute(
  db: Database,
  input: RouteInput,
): Promise<SenderTemplateMatch | null> {
  const keys = [RULE_PREFIX + input.key, disabledKey(input.key)];
  const receipts = await getDb(db)
    .select({
      key: mailHandlingReceipt.key,
      receipt: mailHandlingReceipt.receipt,
    })
    .from(mailHandlingReceipt)
    .where(inArray(mailHandlingReceipt.key, keys));
  if (receipts.some((row) => row.key === disabledKey(input.key))) return null;
  const stored = senderRuleReceipt.safeParse(
    receipts.find((row) => row.key === keys[0])?.receipt,
  );
  const since = new Date(input.at.getTime() - HISTORY_DAYS * 86_400_000);
  const { rows } = await getDb(db).execute<{
    id: EmailRow["id"];
    stage: EmailRow["classificationStage"];
    disposition: z.infer<typeof mailSenderOutcome> | null;
    proof: unknown;
  }>(sql`
    SELECT "Email".id, "Email"."classificationStage" AS stage,
      observation.proof,
      CASE WHEN "Email".status = ${emailStatus.enum.completed}
        AND "Email".classification = ${"unrelated"}
        AND observation.classification = ${"unrelated"} THEN ${mailSenderOutcome.enum.unrelated}::text
      WHEN "Email".status = ${emailStatus.enum.completed}
        AND "Email".classification = ${"related"} AND ${emailLinkedSql()}
        THEN CASE WHEN EXISTS (
          SELECT 1 FROM "ShipmentSourceCapture" capture
          WHERE capture."emailId" = "Email".id AND capture.checksum = "Email".checksum
        ) AND NOT EXISTS (
          SELECT 1 FROM "SourceOrderObservation" orders
          WHERE orders."emailId" = "Email".id AND orders.checksum = "Email".checksum
        ) THEN ${mailSenderOutcome.enum.status_notice}::text
        WHEN EXISTS (
          SELECT 1 FROM "SourceOrderObservation" orders
          WHERE orders."emailId" = "Email".id AND orders.checksum = "Email".checksum
        ) THEN ${mailSenderOutcome.enum.order_related}::text END END AS disposition
    FROM "Email"
    LEFT JOIN LATERAL (
      SELECT item.publication->'senderTemplate' AS proof, item.classification
      FROM "EmailClassificationObservation" item
      WHERE item."emailId" = "Email".id AND item.checksum = "Email".checksum
        AND item.application = ${"applied"}
        AND item.publication->'senderTemplate'->>'family' = ${input.family}
        AND item.publication #>> '{senderTemplate,route,sampled}' IS DISTINCT FROM 'false'
      ORDER BY item."createdAt" DESC, item.id DESC LIMIT 1
    ) observation ON true
    WHERE "Email"."ledgerPartyId" = ${input.owner}::uuid
      AND "Email"."mailboxId" = ${input.mailbox}
      AND "Email"."messageId" <> ${input.message}
      AND ${notDeleted("Email")}
      AND lower(trim(coalesce(substring("Email".sender from '<([^>]+)>'), "Email".sender))) = ${input.sender}
      AND ("Email"."classificationStage" = ${"resolution"}
        OR ("Email"."receivedAt" >= ${since.toISOString()}::timestamp
          AND "Email"."receivedAt" < ${input.at.toISOString()}::timestamp
          AND observation.proof IS NOT NULL))
    ORDER BY "Email"."receivedAt" DESC, "Email".id
    LIMIT 501
  `);
  if (rows.length > 500 || rows.some((row) => row.stage === "resolution"))
    return null;
  const priorEmailIds: EmailRow["id"][] = [];
  const outcomes = new Set<z.infer<typeof mailSenderOutcome>>();
  const seenAttachments = new Set<string>();
  for (const row of rows) {
    const proof = emailSenderTemplateEvidence.safeParse(row.proof);
    if (!row.disposition || !proof.success) continue;
    const sampled = proof.data.route;
    if (sampled?.sampled && sampled.kind !== row.disposition)
      return { disagreedEmailId: row.id };
    outcomes.add(row.disposition);
    priorEmailIds.push(row.id);
    for (const kind of proof.data.attachments) seenAttachments.add(kind);
  }
  const [kind] = outcomes;
  if (
    priorEmailIds.length < MIN_OUTCOMES ||
    outcomes.size !== 1 ||
    !kind ||
    (stored.success && stored.data.outcome !== kind) ||
    input.attachments.some((kind) => !seenAttachments.has(kind))
  )
    return null;
  return {
    route: { kind, priorEmailIds, sampled: input.sampled, agreed: null },
  };
}

export function senderRouteReason(route: Route) {
  return `Decided from this sender’s last ${route.priorEmailIds.length} identical outcomes`;
}

/** A rule's lifetime and dispositions share the ordinary mail evidence store. */
export async function recordSenderTemplateUse(
  db: Database,
  runId: RunId,
  emailId: EmailRow["id"],
  input: RouteInput,
  route: NonNullable<EmailSenderTemplateEvidence["route"]>,
) {
  await getDb(db)
    .insert(mailHandlingReceipt)
    .values({
      runId,
      emailId,
      key: RULE_PREFIX + input.key,
      receipt: senderRuleReceipt.parse({
        kind: "sender_template_rule",
        family: input.family,
        count: route.priorEmailIds.length,
        outcome: route.kind,
      }),
    })
    .onConflictDoNothing();
  if (route.agreed === false)
    await recordSenderTemplateDisagreement(db, runId, input, emailId);
}

export async function recordSenderTemplateDisagreement(
  db: Database,
  runId: RunId,
  input: RouteInput,
  emailId: EmailRow["id"],
) {
  const [disabled] = await getDb(db)
    .insert(mailHandlingReceipt)
    .values({
      runId,
      emailId,
      key: disabledKey(input.key),
      receipt: { kind: "sender_template_disabled", reason: "sample_disagreed" },
    })
    .onConflictDoNothing()
    .returning({ id: mailHandlingReceipt.id });
  if (!disabled) return;
  await publishRunFinding(db, {
    runId,
    ledgerPartyId: input.owner,
    entityKind: "email",
    entityId: emailId,
    kind: "other",
    summary:
      "A sender template disagreed with normal mail processing. Cubby stopped using the rule.",
    proposedFix: null,
    evidenceFingerprint: input.key,
  });
}

export async function listSenderTemplateRules(
  db: Database,
  owner: LedgerPartyId,
) {
  const { rows } = await getDb(db).execute<{
    target: string;
    name: string;
    key: string;
    count: number;
    createdAt: string;
  }>(sql`
    SELECT "Email".shortcode AS target, coalesce("Email".sender, ${"Sender template"}) AS name,
      substring(rule.key from ${RULE_PREFIX.length + 1}::int) AS key,
      (rule.receipt->>'count')::int AS count,
      to_char(rule."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
    FROM "MailHandlingReceipt" rule
    JOIN "Email" ON "Email".id = rule."emailId"
    WHERE "Email"."ledgerPartyId" = ${owner}::uuid
      AND rule.key LIKE ${RULE_PREFIX + "%"}
      AND NOT EXISTS (SELECT 1 FROM "MailHandlingReceipt" off
        WHERE off.key = ${disabledKey("")} || substring(rule.key from ${RULE_PREFIX.length + 1}::int))
    ORDER BY rule."createdAt" DESC, rule.key
  `);
  return rows;
}

export async function removeSenderTemplateRule(
  db: Database,
  owner: LedgerPartyId,
  actor: ActorContext,
  ref: { key: string; target: string },
) {
  const [rule] = await getDb(db)
    .select({
      emailId: mailHandlingReceipt.emailId,
      runId: mailHandlingReceipt.runId,
    })
    .from(mailHandlingReceipt)
    .innerJoin(email, eq(email.id, mailHandlingReceipt.emailId))
    .where(
      and(
        eq(mailHandlingReceipt.key, RULE_PREFIX + ref.key),
        eq(email.shortcode, ref.target),
        eq(email.ledgerPartyId, owner),
      ),
    );
  if (!rule) return false;
  const [removed] = await getDb(db)
    .insert(mailHandlingReceipt)
    .values({
      ...rule,
      key: disabledKey(ref.key),
      receipt: {
        kind: "sender_template_disabled",
        reason: "member_removed",
        userId: actor.userId,
      },
    })
    .onConflictDoNothing()
    .returning({ id: mailHandlingReceipt.id });
  if (!removed) return false;
  await recordChange(db, { kind: "source", categories: ["email"] });
  return true;
}
