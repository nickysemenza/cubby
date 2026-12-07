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

import { householdDateTime, shiftPlainDate } from "~/lib/household-date";
import { distinctSenderDomain, senderAddress } from "~/lib/vendor/domains";
import type { Database } from "~/server/db/database";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { decision } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  financialAccount,
  financialTransaction,
  ledgerParty,
  ledgerTransfer,
  runOperation,
} from "~/server/db/retained-tables";
import { emailFinancialAssociationsRead } from "~/server/domains/email/repo/email-decision-sql";
import { decideEmailFinancialAssociation } from "~/server/domains/email/repo/email-financial-decisions";
import { writeUnreconciledEmailStateWhere } from "~/server/domains/email/repo/email-state-mutations";
import {
  paymentNoticePrefix,
  type BankPaymentNoticePlan,
} from "~/server/domains/financial-transaction/policy/bank-payment-notice";
import type { BankPaymentNotices } from "~/server/domains/financial-transaction/repo/bank-event";
import {
  amountDayValue,
  transactionCandidates,
} from "~/server/domains/financial-transaction/repo/money-read-indexes";
import { readMailFinancialSource } from "~/server/domains/purchase-money/repo/mail-financial-event";
import {
  mailOutcomeSnapshotFor,
  writeMailOutcomeReceipt,
} from "~/server/domains/purchase-money/repo/mail-outcome";
import { provePaymentNotice } from "~/server/domains/purchase-money/repo/payment-notice-proof";
import { purchaserSender } from "~/server/domains/purchase-money/repo/purchaser-read-indexes";
import { paymentNoticeIssuerVendors } from "~/server/domains/purchase-money/repo/sender-vendors";
import { decide, changed } from "~/server/kernel/api";
import {
  defineReadIndex,
  recordSubject,
  type Pure,
  type ScopeReads,
} from "~/server/kernel/declare";
import { decisionKey } from "~/server/kernel/keys";

export const paymentNoticeCohort = "bankPaymentNotice";
const noticeField = "bankPaymentNotice";

const noticeAccountsByIssuer = defineReadIndex(financialAccount, {
  name: "financialAccount.noticeIssuer",
  values: (row) =>
    !row.deletedAt && row.providerVendorId ? [row.providerVendorId] : [],
  where: (ids) =>
    sql`${financialAccount.providerVendorId} = ANY(${columnArrayParam(ids)}) AND ${notDeleted(financialAccount)}`,
});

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

const scopeFor = (emailId: string) => ({
  kind: "bankEvent",
  key: paymentNoticePrefix + emailId,
});
const emailFor = (key: string) =>
  parseEntityId("email", key.slice(paymentNoticePrefix.length));

export async function admitBankPaymentNotice(
  db: Database,
  actor: ActorContext,
  emailId: EmailId,
  input: Omit<Admission, "userId" | "agentId" | "channel">,
  handoff: { reason: string; workKey: string } | null,
) {
  await decide(db, actor, [
    {
      channel: "assignment",
      kind: "set",
      subject: recordSubject("email", emailId),
      field: noticeField,
      value: admissionSchema.parse({
        ...input,
        userId: actor.userId,
        agentId: actor.agentId ?? null,
        channel: actor.channel,
      }),
      scopes: [scopeFor(emailId)],
    },
  ]);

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
    eq(decision.subject, recordSubject("email", id)),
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
      and(
        eq(decision.subject, recordSubject("email", id)),
        ne(decision.slot, noticeField),
      ),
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

type NoticePlan = BankPaymentNoticePlan;

async function loadBankPaymentNotice(
  scoped: ScopeReads,
  key: string,
): Promise<NoticePlan> {
  const id = emailFor(key);
  const [emails, admissions] = await Promise.all([
    scoped.rows(email, [id]),
    scoped.select(
      decision,
      [decisionKey(recordSubject("email", id))],
      admissionWhere(id),
    ),
  ]);
  const admission = readAdmission(admissions);
  const row = emails.get(id);
  if (
    !row ||
    !admission ||
    row.checksum !== admission.checksum ||
    row.deletedAt
  )
    return null;
  const day = admission.event.occurredOn;
  if (!day)
    return { reason: "A payment date with its year is required.", until: null };
  const amountDayKeys = Array.from({ length: 4 }, (_, offset) =>
    amountDayValue(
      BigInt(admission.event.amount.minor),
      shiftPlainDate(day, offset),
    ),
  );
  const movements = await scoped.lookup(
    financialTransaction,
    transactionCandidates,
    amountDayKeys,
  );
  await scoped.rows(
    ledgerTransfer,
    movements.flatMap(({ ledgerTransferId }) =>
      ledgerTransferId ? [ledgerTransferId] : [],
    ),
  );
  const sender = senderAddress(row.sender);
  const domain = sender ? distinctSenderDomain(sender) : null;
  const issuers = await scoped.prepare(
    [
      {
        index: purchaserSender,
        values: [sender, domain].filter((value) => value !== null),
      },
    ],
    (db) => paymentNoticeIssuerVendors(db, row.sender),
  );
  const accounts = await scoped.lookup(
    financialAccount,
    noticeAccountsByIssuer,
    issuers.map(({ id }) => id),
  );
  const movementAccounts = await scoped.rows(
    financialAccount,
    movements.map(({ accountId }) => accountId),
  );
  await scoped.rows(
    ledgerParty,
    [...accounts, ...movementAccounts.values()].flatMap(({ ledgerPartyId }) =>
      ledgerPartyId ? [ledgerPartyId] : [],
    ),
  );
  const checked = await scoped.prepare([], (db) =>
    checkNotice(db, id, admission),
  );
  if (!checked || checked.result.status === "matched") return null;
  const reason = checked.result.reason;
  if (checked.result.status !== "waiting") return { reason, until: null };
  const until = householdDateTime(shiftPlainDate(day, 4));
  return until.getTime() > Date.now()
    ? { reason, until }
    : {
        reason: `Payment notice still needs ${reason} after its posting window.`,
        until: null,
      };
}

function declareBankPaymentNotice(key: string, plan: NoticePlan, c: Pure) {
  if (plan) {
    const options = {
      cohort: paymentNoticeCohort,
      relatedSubjects: [recordSubject("email", emailFor(key))],
    };
    if (plan.until)
      c.gap.time(plan.reason, plan.until, {
        cause: "bankEvent.notice.reason",
        ...options,
      });
    else
      c.gap.agent(plan.reason, {
        cause: "bankEvent.notice.reason",
        ...options,
      });
  }
  return c.done();
}

/** Publish from the bank apply transaction, after fencing the loaded inputs. */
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
  const scope = { kind: "emailState", key: id };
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
    const receiptId = await writeMailOutcomeReceipt(db, {
      runId,
      emailId: id,
      checksum: admission.checksum,
      workKey: checked.source.mail.id,
      status: "completed",
      detail: `financial:${card.shortcode}`,
      now,
      mailOutcome,
    });
    if (receiptId)
      await changed(db, {
        table: runOperation,
        ids: [receiptId],
        columns: ["result", "completedAt"],
        discovers: [scope],
      });
  }
  const field = `outcome:${admission.checksum}`;
  const [prior] = await q
    .select({ kind: decision.kind, actorKind: decision.actorKind })
    .from(decision)
    .where(
      and(
        eq(decision.subject, recordSubject("email", id)),
        eq(decision.slot, field),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id))
    .limit(1);
  if (prior?.kind === "set" && prior.actorKind !== "member") {
    await decide(db, actor, [
      {
        channel: "assignment",
        kind: "release",
        subject: recordSubject("email", id),
        field,
        scopes: [scope],
      },
    ]);
  }
  return null;
}

/** The bank ledger's view of mail payment notices, composed into `bankEvent`. */
export const bankPaymentNotices: BankPaymentNotices = {
  accountIndexes: [noticeAccountsByIssuer],
  vendorIndexes: [purchaserSender],
  load: loadBankPaymentNotice,
  declare: declareBankPaymentNotice,
};
