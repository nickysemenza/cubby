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
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { emailFinancialAssociationsReadForEmail } from "~/domains/email/server/repo/email-decision-sql";
import { decideEmailFinancialAssociation } from "~/domains/email/server/repo/email-financial-decisions";
import { writeUnreconciledEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import { decisionActor } from "~/domains/purchase-money/server/repo/itemization-undo";
import { readMailFinancialSource } from "~/domains/purchase-money/server/repo/mail-financial-event";
import {
  mailOutcomeSnapshotFor,
  writeMailOutcomeReceipt,
} from "~/domains/purchase-money/server/repo/mail-outcome";
import { provePaymentNotice } from "~/domains/purchase-money/server/repo/payment-notice-proof";
import { senderWebsiteVendors } from "~/domains/purchase-money/server/repo/sender-vendors";
import type { Database } from "~/server/db/database";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { email } from "~/server/db/retained-tables";
import { decision } from "~/server/db/tables/field-provenance";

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

export async function admitBankPaymentNotice(
  db: Database,
  actor: ActorContext,
  emailId: EmailId,
  input: Omit<Admission, "userId" | "agentId" | "channel">,
  handoff: { reason: string; workKey: string } | null,
) {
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
      ...decisionActor(actor),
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
    await senderWebsiteVendors(db, sender),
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
  const associations = emailFinancialAssociationsReadForEmail(sql`${id}::uuid`);
  const [association] = await q
    .select({ id: associations.id })
    .from(associations)
    .where(eq(associations.evidenceChecksum, admission.checksum))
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
export async function publishBankPaymentNotice(db: Database, id: EmailId) {
  const q = repositoryQueries(db);
  const [latest] = await q
    .select()
    .from(decision)
    .where(admissionWhere(id))
    .orderBy(desc(decision.at), desc(decision.id))
    .limit(1);
  if (latest?.kind !== "set") return null;
  const admission = admissionSchema.parse(latest.value);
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
  const receiptOwner = admission.memberSessionReceipt
    ? admission.receiptRunId
    : (admission.importRunId ?? admission.receiptRunId);
  const now = new Date();
  const receiptRunId = receiptOwner ? parseEntityId("run", receiptOwner) : null;
  const mailOutcome = receiptRunId
    ? await mailOutcomeSnapshotFor({
        runId: receiptRunId,
        checksum: admission.checksum,
        judgment: { kind: "linked", event: "financial", purchases: [] },
        createdAt: now,
      })
    : null;
  await withTransaction(db, async (tx) => {
    const txDb = databaseForTransaction(tx);
    const txQ = repositoryQueries(txDb);
    await decideEmailFinancialAssociation(txDb, actor, {
      emailId: id,
      evidenceChecksum: admission.checksum,
      transactionId: card.id,
      fundingTransactionId: fundingId,
      ...proof,
    });
    await writeUnreconciledEmailStateWhere(
      tx,
      { status: "completed", updatedAt: now },
      and(
        eq(email.id, id),
        eq(email.checksum, admission.checksum),
        notDeleted(email),
      ),
    );
    if (receiptRunId && mailOutcome) {
      await writeMailOutcomeReceipt(txDb, {
        runId: receiptRunId,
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
    const [prior] = await txQ
      .select({ kind: decision.kind, actorKind: decision.actorKind })
      .from(decision)
      .where(and(eq(decision.subject, `email:${id}`), eq(decision.slot, field)))
      .orderBy(desc(decision.at), desc(decision.id))
      .limit(1);
    if (prior?.kind === "set" && prior.actorKind !== "member") {
      await txQ.insert(decision).values({
        channel: "assignment",
        kind: "release",
        subject: `email:${id}`,
        slot: field,
        field,
        value: null,
        ...decisionActor(actor),
      });
    }
  });
  return null;
}
