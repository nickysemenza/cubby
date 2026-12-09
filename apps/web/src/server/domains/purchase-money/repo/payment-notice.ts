import {
  auditChannelSchema,
  buildActorContext,
  type ActorContext,
} from "@cubby/schemas/context";
import {
  financialMailEvent,
  type FinancialMailEvent,
} from "@cubby/schemas/financial-mail-event";
import {
  parseEntityId,
  userId,
  type EmailId,
} from "@cubby/schemas/identifiers";
import { and, desc, eq, ne } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { email } from "~/server/db/retained-tables";
import { decision } from "~/server/db/tables/field-provenance";
import { emailFinancialAssociationsRead } from "~/server/domains/email/repo/email-decision-sql";
import { decideEmailFinancialAssociation } from "~/server/domains/email/repo/email-financial-decisions";
import { writeUnreconciledEmailStateWhere } from "~/server/domains/email/repo/email-state-mutations";
import { paymentNoticePrefix } from "~/server/domains/financial-transaction/policy/bank-payment-notice";
import { readMailFinancialSource } from "~/server/domains/purchase-money/repo/mail-financial-event";
import {
  mailOutcomeSnapshotFor,
  writeMailOutcomeReceipt,
} from "~/server/domains/purchase-money/repo/mail-outcome";
import { provePaymentNotice } from "~/server/domains/purchase-money/repo/payment-notice-proof";
import { paymentNoticeIssuerVendors } from "~/server/domains/purchase-money/repo/sender-vendors";

export const paymentNoticeCohort = "bankPaymentNotice";
const noticeField = "bankPaymentNotice";

const admissionSchema = z.object({
  checksum: z.string(),
  event: financialMailEvent,
  userId,
  agentId: z.string().nullable(),
  channel: auditChannelSchema,
  emailRunId: z.uuid().nullable(),
  importRunId: z.uuid().nullable(),
  receiptRunId: z.uuid().nullable(),
  memberSessionReceipt: z.boolean(),
  expectedCard: z.string().nullable(),
});

type Admission = z.infer<typeof admissionSchema>;

const emailFor = (key: string) =>
  parseEntityId("email", key.slice(paymentNoticePrefix.length));

export async function admitBankPaymentNotice(
  db: Database,
  actor: ActorContext,
  emailId: EmailId,
  input: Omit<Admission, "userId" | "agentId" | "channel">,
  handoff: { reason: string; workKey: string } | null,
) {
  const actorKind =
    actor.channel === "system"
      ? ("system" as const)
      : actor.agentId
        ? ("agent" as const)
        : ("member" as const);
  await repositoryQueries(db)
    .insert(decision)
    .values({
      channel: "assignment",
      kind: "set",
      subject: `email:${emailId}`,
      slot: noticeField,
      field: noticeField,
      value: admissionSchema.parse({
        ...input,
        userId: actor.userId,
        agentId: actor.agentId ?? null,
        channel: actor.channel,
      }),
      other: null,
      actorKind,
      actorId: actor.agentId ?? actor.userId,
    });

  if (!handoff) return;
  await withTransaction(db, async (tx) => {
    await writeUnreconciledEmailStateWhere(
      tx,
      { status: "unsettled", updatedAt: new Date() },
      and(
        eq(email.id, emailId),
        eq(email.checksum, input.checksum),
        notDeleted(email),
      ),
    );
  });
  const owner = input.memberSessionReceipt
    ? input.receiptRunId
    : (input.importRunId ?? input.receiptRunId);
  if (owner)
    await writeMailOutcomeReceipt(db, {
      emailId,
      runId: parseEntityId("run", owner),
      workKey: handoff.workKey,
      checksum: input.checksum,
      detail: handoff.reason,
      now: new Date(),
      status: "unsettled",
      handoff: true,
    });
}

function admissionWhere(id: EmailId) {
  return and(
    eq(decision.subject, `email:${id}`),
    eq(decision.channel, "assignment"),
    eq(decision.slot, noticeField),
  )!;
}

function readAdmission(rows: (typeof decision.$inferSelect)[]) {
  const latest = rows.sort(
    (a, b) => b.at.getTime() - a.at.getTime() || b.id.localeCompare(a.id),
  )[0];
  return latest?.kind === "set" ? admissionSchema.parse(latest.value) : null;
}

export async function previewBankPaymentNotice(
  db: Database,
  id: EmailId,
  sender: string | null,
  event: FinancialMailEvent,
  actor: Pick<ActorContext, "userId">,
  expectedCard: string | null,
) {
  return provePaymentNotice(
    db,
    id,
    await paymentNoticeIssuerVendors(db, sender),
    event,
    actor.userId,
    expectedCard,
  );
}

async function checkNotice(db: Database, id: EmailId, admission: Admission) {
  const source = await readMailFinancialSource(db, id, admission);
  if (
    !source ||
    source.mail.rawChecksum !== admission.checksum ||
    source.message.runId !== admission.emailRunId
  )
    return null;
  const q = repositoryQueries(db);
  const judgments = await q
    .selectDistinctOn([decision.channel, decision.slot], {
      actorKind: decision.actorKind,
      kind: decision.kind,
    })
    .from(decision)
    .where(
      and(eq(decision.subject, `email:${id}`), ne(decision.slot, noticeField)),
    )
    .orderBy(
      decision.channel,
      decision.slot,
      desc(decision.at),
      desc(decision.id),
    );
  if (
    judgments.some(
      ({ actorKind, kind }) => actorKind === "member" && kind !== "release",
    )
  )
    return null;
  const [association] = await q
    .select({ id: emailFinancialAssociationsRead.id })
    .from(emailFinancialAssociationsRead)
    .where(
      and(
        eq(emailFinancialAssociationsRead.emailId, id),
        eq(emailFinancialAssociationsRead.evidenceChecksum, admission.checksum),
      ),
    )
    .limit(1);
  if (association) return null;
  const result = await previewBankPaymentNotice(
    db,
    id,
    source.mail.sender,
    admission.event,
    admission,
    admission.expectedCard,
  );
  return { source, result };
}

/** Publish a proven bank payment notice directly. */
export async function publishBankPaymentNotice(db: Database, key: string) {
  const id = emailFor(key);
  const q = repositoryQueries(db);
  const admission = readAdmission(
    await q
      .select()
      .from(decision)
      .where(admissionWhere(id))
      .orderBy(desc(decision.at), desc(decision.id))
      .limit(1),
  );
  if (!admission) return null;
  const checked = await checkNotice(db, id, admission);
  if (!checked) return null;
  if (checked.result.status !== "matched") return checked.result.reason;
  const { card, fundingId, proof } = checked.result;
  const actor = buildActorContext(
    admission.userId,
    admission.agentId ? admission.channel : "system",
    {
      agentId: admission.agentId,
    },
  );
  await decideEmailFinancialAssociation(db, actor, {
    emailId: id,
    evidenceChecksum: admission.checksum,
    transactionId: card.id,
    fundingTransactionId: fundingId,
    ...proof,
  });
  await withTransaction(db, async (tx) => {
    await writeUnreconciledEmailStateWhere(
      tx,
      { status: "completed", updatedAt: new Date() },
      and(
        eq(email.id, id),
        eq(email.checksum, admission.checksum),
        notDeleted(email),
      ),
    );
  });
  const receiptOwner = admission.memberSessionReceipt
    ? admission.receiptRunId
    : (admission.importRunId ?? admission.receiptRunId);
  if (receiptOwner) {
    const runId = parseEntityId("run", receiptOwner);
    const now = new Date();
    const mailOutcome = await mailOutcomeSnapshotFor({
      runId,
      checksum: admission.checksum,
      judgment: { kind: "linked", event: "financial", purchases: [] },
      createdAt: now,
    });
    await writeMailOutcomeReceipt(db, {
      runId,
      emailId: id,
      checksum: admission.checksum,
      workKey: checked.source.mail.id,
      status: "completed",
      detail: `financial:${card.shortcode}`,
      now,
      mailOutcome,
    });
  }
  const field = `outcome:${admission.checksum}`;
  const [prior] = await q
    .select({ kind: decision.kind, actorKind: decision.actorKind })
    .from(decision)
    .where(and(eq(decision.subject, `email:${id}`), eq(decision.slot, field)))
    .orderBy(desc(decision.at), desc(decision.id))
    .limit(1);
  if (prior?.kind === "set" && prior.actorKind !== "member") {
    const actorKind =
      actor.channel === "system"
        ? ("system" as const)
        : actor.agentId
          ? ("agent" as const)
          : ("member" as const);
    await q.insert(decision).values({
      channel: "assignment",
      kind: "release",
      subject: `email:${id}`,
      slot: field,
      field,
      value: null,
      other: null,
      actorKind,
      actorId: actor.agentId ?? actor.userId,
    });
  }
  return null;
}
