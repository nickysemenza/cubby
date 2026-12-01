import type { EmailId, PurchaseId } from "@cubby/schemas/identifiers";
import { decisionChannel } from "@cubby/schemas/kernel/stage";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decision, runOperation, run as runTable } from "~/server/db/schema";
import { emailLinkDecisionsReadForEmail } from "~/server/domains/email/repo/email-decision-sql";
import { storedMailOutcome } from "~/server/domains/purchase-import/repo/mail-outcome/outcome";
import { createAppError } from "~/server/errors/app-error";
import { recordSubject } from "~/server/kernel/api";

type OrderedMailOutcome = {
  checksum: string;
  judgment: unknown;
  purpose: string;
  timestampMicros: string;
  /** Opaque link between one Run receipt and its root decision projection. */
  actKey?: string;
  tiePriority: number;
  receiptId: string;
};

const mailOutcomeProjectionValue = z.object({
  mailOutcomeProjection: z.object({
    actKey: z.string().regex(/^[a-f0-9]{64}$/u),
    judgment: mailImportOutcome,
  }),
});

const compareMailOutcomes = (a: OrderedMailOutcome, b: OrderedMailOutcome) => {
  const leftAt = BigInt(a.timestampMicros);
  const rightAt = BigInt(b.timestampMicros);
  if (leftAt !== rightAt) return leftAt > rightAt ? -1 : 1;
  return (
    a.tiePriority - b.tiePriority || b.receiptId.localeCompare(a.receiptId)
  );
};

export function orderMailOutcomeHistory<T extends OrderedMailOutcome>(
  entries: readonly T[],
): T[] {
  const ordered = [...entries].sort(compareMailOutcomes);
  const receiptKeys = new Set(
    ordered
      .filter((entry) => entry.tiePriority === 0 && entry.actKey)
      .map((entry) => entry.actKey),
  );
  return ordered.filter((entry) => {
    return (
      entry.tiePriority === 0 || !entry.actKey || !receiptKeys.has(entry.actKey)
    );
  });
}

export function hasAmbiguousMailOutcomeOrder(
  history: readonly OrderedMailOutcome[],
  checksum: string,
) {
  const judgmentsByTime = new Map<string, Set<string>>();
  for (const entry of history) {
    if (entry.checksum !== checksum) continue;
    const key = entry.timestampMicros;
    const judgments = judgmentsByTime.get(key) ?? new Set<string>();
    judgments.add(JSON.stringify(entry.judgment));
    if (judgments.size > 1) return true;
    judgmentsByTime.set(key, judgments);
  }
  return false;
}

export async function mailOutcomeHistory(db: Database, emailId: EmailId) {
  const q = repositoryQueries(db);
  const [rows, explicitRows] = await Promise.all([
    q
      .select({
        id: runOperation.id,
        result: runOperation.result,
        purpose: runTable.purpose,
        timestampMicros: sql<string>`
          coalesce(floor(extract(epoch from ${runOperation.completedAt}) * 1000000)::bigint, 0)::text
        `,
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
        id: decision.id,
        value: decision.value,
        field: decision.field,
        at: decision.at,
        timestampMicros: sql<string>`
          coalesce(floor(extract(epoch from ${decision.at}) * 1000000)::bigint, 0)::text
        `,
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
  const receipts = (
    await Promise.all(
      rows.map(async (row) => {
        const parsed = storedMailOutcome.safeParse(row.result);
        return parsed.success
          ? [
              {
                checksum: parsed.data.mailOutcome.checksum,
                judgment: parsed.data.mailOutcome.judgment,
                producer: parsed.data.mailOutcome.producer,
                purpose: row.purpose,
                timestampMicros: row.timestampMicros,
                actKey: await sha256Hex(parsed.data.mailOutcome.id),
                tiePriority: 0,
                receiptId: row.id,
              },
            ]
          : [];
      }),
    )
  ).flat();
  const explicit = explicitRows.flatMap((row) => {
    const projection = mailOutcomeProjectionValue.safeParse(row.value);
    const judgment = mailImportOutcome.safeParse(
      projection.success
        ? projection.data.mailOutcomeProjection.judgment
        : row.value,
    );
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
            timestampMicros: row.timestampMicros,
            actKey: projection.success
              ? projection.data.mailOutcomeProjection.actKey
              : undefined,
            tiePriority: 1,
            receiptId: `decision:${row.id}`,
          },
        ]
      : [];
  });
  // Pair only a root projection with its explicit Run act key. Repeated
  // identical judgments from later Runs remain separate history entries.
  return orderMailOutcomeHistory([...receipts, ...explicit]);
}

export async function currentPurchaseLinkWait(
  db: Database,
  emailId: EmailId,
  checksum: string,
) {
  const history = await mailOutcomeHistory(db, emailId);
  const latest = history[0];
  if (hasAmbiguousMailOutcomeOrder(history, checksum)) return null;
  if (latest?.checksum !== checksum || latest.judgment.kind !== "unresolved")
    return null;
  const previous = history[1];
  const currentQuestion = latest.judgment.question === "purchase_link";
  const currentAgentAmbiguity =
    latest.judgment.category === "identity_ambiguity" &&
    latest.producer?.kind === "agent" &&
    latest.purpose === "member_session";
  const isSameSourceEntry = (entry: (typeof history)[number] | undefined) =>
    entry?.checksum === checksum;
  const sessionLinkBetweenWaits =
    isSameSourceEntry(history[1]) &&
    history[1]?.judgment.kind === "linked" &&
    history[1].producer?.kind === "agent" &&
    history[1].purpose === "member_session" &&
    isSameSourceEntry(history[2]) &&
    history[2]?.judgment.kind === "unresolved" &&
    history[2].judgment.question === "purchase_link" &&
    isSameSourceEntry(history[3]) &&
    history[3]?.judgment.kind === "unresolved" &&
    history[3].judgment.category === "identity_ambiguity" &&
    history[3].producer?.kind === "agent";
  const sessionLinkAfterAmbiguity =
    isSameSourceEntry(history[1]) &&
    history[1]?.judgment.kind === "linked" &&
    history[1].producer?.kind === "agent" &&
    history[1].purpose === "member_session" &&
    isSameSourceEntry(history[2]) &&
    history[2]?.judgment.kind === "unresolved" &&
    history[2].judgment.category === "identity_ambiguity" &&
    history[2].producer?.kind === "agent";
  const retractedSequence = currentAgentAmbiguity && sessionLinkBetweenWaits;
  const reopenedQuestionSequence =
    currentQuestion && (sessionLinkBetweenWaits || sessionLinkAfterAmbiguity);
  if (!currentQuestion && !retractedSequence) return null;
  return {
    history,
    latest,
    validPrevious:
      (currentQuestion &&
        previous?.checksum === checksum &&
        previous.judgment.kind === "unresolved" &&
        previous.judgment.category === "identity_ambiguity" &&
        previous.producer?.kind === "agent") ||
      retractedSequence ||
      reopenedQuestionSequence,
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
