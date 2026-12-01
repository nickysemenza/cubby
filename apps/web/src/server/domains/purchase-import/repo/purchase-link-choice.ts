import type { EmailId, PurchaseId } from "@cubby/schemas/identifiers";
import { decisionChannel } from "@cubby/schemas/kernel/stage";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { and, desc, eq, sql } from "drizzle-orm";
import { isEqual } from "es-toolkit";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decision, runOperation, run as runTable } from "~/server/db/schema";
import { emailLinkDecisionsReadForEmail } from "~/server/domains/email/repo/email-decision-sql";
import { storedMailOutcome } from "~/server/domains/purchase-import/repo/mail-outcome/outcome";
import { createAppError } from "~/server/errors/app-error";
import { recordSubject } from "~/server/kernel/api";

export async function mailOutcomeHistory(db: Database, emailId: EmailId) {
  const q = repositoryQueries(db);
  const [rows, explicitRows] = await Promise.all([
    q
      .select({
        id: runOperation.id,
        result: runOperation.result,
        purpose: runTable.purpose,
        completedAt: runOperation.completedAt,
      })
      .from(runOperation)
      .innerJoin(runTable, eq(runTable.id, runOperation.runId))
      .where(
        and(
          eq(runOperation.kind, "target_outcome"),
          eq(runOperation.state, "completed"),
          sql`${runOperation.result} #>> '{target,entityId}' = ${emailId}`,
        ),
      )
      .orderBy(desc(runOperation.completedAt), desc(runOperation.id)),
    q
      .select({
        value: decision.value,
        field: decision.field,
        at: decision.at,
        kind: decision.kind,
        actorKind: decision.actorKind,
      })
      .from(decision)
      .where(
        and(
          eq(decision.subject, recordSubject("email", emailId)),
          eq(decision.channel, decisionChannel.enum.assignment),
          sql`${decision.field} LIKE 'outcome:%'`,
        ),
      )
      .orderBy(desc(decision.at), desc(decision.id)),
  ]);
  const receipts = rows.flatMap((row) => {
    const parsed = storedMailOutcome.safeParse(row.result);
    return parsed.success
      ? [
          {
            checksum: parsed.data.mailOutcome.checksum,
            judgment: parsed.data.mailOutcome.judgment,
            producer: parsed.data.mailOutcome.producer,
            purpose: row.purpose,
            completedAt: row.completedAt,
            tiePriority: 0,
            receiptId: row.id,
          },
        ]
      : [];
  });
  const explicit = explicitRows.flatMap((row) => {
    const judgment = mailImportOutcome.safeParse(row.value);
    const checksum = row.field?.startsWith("outcome:")
      ? row.field.slice("outcome:".length)
      : null;
    return row.kind === "set" && checksum && judgment.success
      ? [
          {
            checksum,
            judgment: judgment.data,
            producer:
              row.actorKind === "member"
                ? { kind: "member" }
                : row.actorKind === "agent"
                  ? { kind: "agent" }
                  : null,
            purpose: "member_decision",
            completedAt: row.at,
            tiePriority: 1,
            receiptId: `decision:${row.field}`,
          },
        ]
      : [];
  });
  const ordered = [...receipts, ...explicit].sort(
    (a, b) =>
      (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0) ||
      b.tiePriority - a.tiePriority ||
      b.receiptId.localeCompare(a.receiptId),
  );
  // One standalone resolve may persist the same judgment as both a Run receipt
  // and a root assignment; keep its newest projection once without deleting
  // either durable record.
  return ordered.filter(
    (entry, index) =>
      index === 0 ||
      !(
        entry.checksum === ordered[index - 1]!.checksum &&
        isEqual(entry.judgment, ordered[index - 1]!.judgment)
      ),
  );
}

export async function currentPurchaseLinkWait(
  db: Database,
  emailId: EmailId,
  checksum: string,
) {
  const history = await mailOutcomeHistory(db, emailId);
  const latest = history[0];
  if (
    latest?.checksum !== checksum ||
    latest.judgment.kind !== "unresolved" ||
    latest.judgment.question !== "purchase_link"
  )
    return null;
  const previous = history[1];
  return {
    history,
    latest,
    validPrevious:
      previous?.checksum === checksum &&
      previous.judgment.kind === "unresolved" &&
      previous.judgment.category === "identity_ambiguity",
  };
}

/** A historical Purchase-link wait can import as distinct only after the member names that target. */
export async function assertMemberDistinctForImport(
  db: Database,
  input: {
    emailId: EmailId;
    checksum: string;
    targetPurchaseId?: PurchaseId | null;
  },
) {
  const history = await mailOutcomeHistory(db, input.emailId);
  const hadPurchaseLinkWait = history.some(
    (entry) =>
      entry.checksum === input.checksum &&
      entry.judgment.kind === "unresolved" &&
      entry.judgment.question === "purchase_link",
  );
  const latest = history[0];
  if (
    !hadPurchaseLinkWait ||
    latest?.checksum !== input.checksum ||
    latest.judgment.kind !== "unresolved"
  )
    return;
  const linkRead = emailLinkDecisionsReadForEmail(sql`${input.emailId}::uuid`);
  const decisions = await repositoryQueries(db)
    .select()
    .from(linkRead)
    .where(eq(linkRead.active, true));
  const distinct = decisions.find(
    (row) =>
      row.decision === "distinct" &&
      row.authority === "member" &&
      row.evidenceChecksum === input.checksum,
  );
  if (!distinct)
    throw createAppError(
      "MAIL_MEMBER_DECISION_REQUIRED",
      "This Email has a Purchase-link question. A member must mark it distinct from the candidate before importing it as a new Purchase.",
    );
  if (input.targetPurchaseId === distinct.purchaseId)
    throw createAppError(
      "MAIL_MEMBER_DECISION_REQUIRED",
      "The member marked this order distinct from that Purchase; prepare it as a new Purchase or choose another target.",
    );
}
