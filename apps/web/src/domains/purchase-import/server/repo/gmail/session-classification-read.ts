import type { ActorContext } from "@cubby/schemas/context";
import { emailProvider } from "@cubby/schemas/email-fields";
import { emailShortcode, ledgerPartyId } from "@cubby/schemas/identifiers";
import type {
  mailClassificationQueueInput,
  mailClassificationQueueOut,
} from "@cubby/schemas/mailbox-research";
import {
  MAIL_CLASSIFIER_UNAVAILABLE_REASON,
  retainedMailClassificationWait,
  UNCERTAIN_MAIL_PROMPT_VERSION,
} from "@cubby/schemas/mailbox-research";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import { emailAcceptedAssociationSql } from "~/domains/email/server/repo/email";
import {
  emailMemberClassificationSql,
  emailPendingRelevanceSql,
} from "~/domains/email/server/repo/email-sql";
import { emailHasProtectingIntentSql } from "~/domains/purchase-import/server/repo/email-review-intent";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/domains/purchase-import/server/repo/mail-source-identity";
import type { Database } from "~/server/db";
import { historyHeldEmailSql } from "~/server/db/computed/mail-history";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { account, email, ledgerParty } from "~/server/db/schema";

const pendingClassificationCandidate = () => sql`
  ${email.provider} = ${emailProvider.enum.gmail} AND ${notDeleted(email)}
  AND ${email.status} NOT IN (${"deleted"}, ${"excluded"}, ${"researching"})
  AND ${emailPendingRelevanceSql()}
  AND ${email.classificationStage} IS DISTINCT FROM ${"resolution"}
  AND ${email.classificationVersion} IS DISTINCT FROM ${HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION}`;

const undecidedWithoutMemberDecision = () => sql`
  ${pendingClassificationCandidate()}
  AND (${emailMemberClassificationSql()}) IS NULL`;

export const classificationPending = () => sql`
  ${undecidedWithoutMemberDecision()} AND NOT ${historyHeldEmailSql()}`;

export const heldByActiveImport = () => sql`EXISTS (
    SELECT 1 FROM "Run" holder WHERE holder.id = ${email.runId}
      AND holder.purpose <> ${"mail_discovery"} AND ${notDeleted("holder")}
      AND holder."retiredAt" IS NULL
      AND holder.status IN (${sql.join(
        ACTIVE_RUN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
  )`;

const classificationAssignable = (pending = classificationPending()) =>
  and(
    pending,
    sql`NOT ${heldByActiveImport()}`,
    sql`NOT ${emailAcceptedAssociationSql()}`,
  );

export const retainedMailClassificationPending = () => sql`
  ${classificationAssignable(undecidedWithoutMemberDecision())}
  AND ${email.orderMailId} IS NOT NULL AND ${email.contentClearedAt} IS NULL
  AND EXISTS (
    SELECT FROM "LedgerParty" owner
    LEFT JOIN ${account} connected ON connected.user_id=owner."userId"
      AND connected.provider_id=${"google"} AND connected.account_id=${email.mailboxId}
    WHERE owner.id=${email.ledgerPartyId} AND owner.kind=${"member"} AND ${notDeleted("owner")}
      AND connected.id IS NOT NULL
  )
  AND NOT ${emailHasProtectingIntentSql(sql`${email.id}`, sql`${email.orderMailId}`)}
  AND EXISTS (SELECT FROM "OrderMail" original
    WHERE original.id = ${email.orderMailId} AND original."rawChecksum" = ${email.checksum}
      AND original."ledgerPartyId" = ${email.ledgerPartyId} AND original."hasRetainedText")
`;

const MAX_CLASSIFICATION_RETRY_ATTEMPTS = 2;

/**
 * A saved verdict can apply to held history. A new question cannot reopen it.
 * A classifier exception, or a proof the classifier could not verify, retries
 * up to {@link MAX_CLASSIFICATION_RETRY_ATTEMPTS} times per prompt version, so
 * a prompt fix re-asks what the old prompt failed to prove.
 */
export const retainedMailClassificationAwaitingAnswer = () => sql`
  NOT ${historyHeldEmailSql()}
  AND (
    ${email.classification} IS NULL
    OR ${email.classificationReason} = ${MAIL_CLASSIFIER_UNAVAILABLE_REASON}
    OR (
      (starts_with(coalesce(${email.classificationReason}, ''), ${"Isolated classification exception: "})
        OR ${email.classificationReason} = ${retainedMailClassificationWait.invalid_evidence})
      AND (
        SELECT count(*)::int
        FROM "EmailClassificationObservation" obs
        WHERE obs."emailId" = ${email.id}
          AND obs.checksum = ${email.checksum}
          AND obs.stage = ${"model"}
          AND obs."promptVersion" IS NOT DISTINCT FROM ${UNCERTAIN_MAIL_PROMPT_VERSION}
      ) < ${MAX_CLASSIFICATION_RETRY_ATTEMPTS}
    )
  )
`;

function ownsMailbox(actor: ActorContext) {
  return sql`
    ${email.ledgerPartyId} = (
      SELECT ${ledgerParty.id} FROM ${ledgerParty}
      WHERE ${ledgerParty.userId} = ${actor.userId}
        AND ${ledgerParty.kind} = ${"member"} AND ${notDeleted(ledgerParty)}
    )
    AND ${email.mailboxId} = ANY(ARRAY(
      SELECT ${account.accountId} FROM ${account}
      WHERE ${account.userId} = ${actor.userId} AND ${account.providerId} = ${"google"}
    ))`;
}

export function ownedPendingMail(
  db: Database,
  actor: ActorContext,
  where: SQL | undefined,
) {
  return getDb(db)
    .select({
      id: email.shortcode,
      emailId: email.id,
      ledgerPartyId: email.ledgerPartyId,
      mailboxId: email.mailboxId,
      messageId: email.messageId,
      classification: email.classification,
      held: sql<boolean>`${heldByActiveImport()}`,
    })
    .from(email)
    .where(and(ownsMailbox(actor), where));
}

export async function mailClassificationQueue(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof mailClassificationQueueInput>,
): Promise<z.output<typeof mailClassificationQueueOut>> {
  // Bound the expensive eligibility checks even if every candidate is held
  // or already has accepted evidence. The cursor advances across those rows
  // in newest-received order so recent receipts never starve behind old mail.
  const query = getDb(db);
  let cursorWhere: SQL | undefined;
  if (input.cursor) {
    const [cursorRow] = await query
      .select({
        receivedAt: email.receivedAt,
        shortcode: email.shortcode,
      })
      .from(email)
      .where(eq(email.shortcode, input.cursor))
      .limit(1);
    if (cursorRow) {
      cursorWhere =
        cursorRow.receivedAt !== null
          ? sql`(${email.receivedAt} < ${cursorRow.receivedAt}
              OR ${email.receivedAt} IS NULL
              OR (${email.receivedAt} = ${cursorRow.receivedAt} AND ${email.shortcode} < ${cursorRow.shortcode}))`
          : sql`(${email.receivedAt} IS NULL AND ${email.shortcode} < ${cursorRow.shortcode})`;
    } else {
      cursorWhere = sql`${email.shortcode} < ${input.cursor}`;
    }
  }
  const candidates = query
    .select({
      id: email.id,
      shortcode: email.shortcode,
      receivedAt: email.receivedAt,
      mailboxId: email.mailboxId,
      messageId: email.messageId,
      classification: email.classification,
    })
    .from(email)
    .where(
      and(ownsMailbox(actor), pendingClassificationCandidate(), cursorWhere),
    )
    .orderBy(sql`${email.receivedAt} DESC NULLS LAST`, desc(email.shortcode))
    .limit(input.pageSize + 1);
  const page = await query.execute<{
    id: string;
    mailboxId: string;
    messageId: string;
    classification: "uncertain" | null;
    assignable: boolean;
  }>(sql`
    WITH candidates AS MATERIALIZED (${candidates})
    SELECT candidates.shortcode AS id, candidates."mailboxId", candidates."messageId", candidates.classification,
      (${classificationAssignable()}) AS assignable
    FROM candidates JOIN ${email} ON ${email.id}=candidates.id
    ORDER BY candidates."receivedAt" DESC NULLS LAST, candidates.shortcode DESC`);
  const rows = page.rows;
  return {
    items: rows
      .slice(0, input.pageSize)
      .filter((row) => row.assignable)
      .map((row) => ({
        mailboxId: row.mailboxId,
        messageId: row.messageId,
        id: emailShortcode.parse(row.id),
        classification:
          row.classification === "uncertain" ? row.classification : null,
      })),
    nextCursor:
      rows.length > input.pageSize
        ? emailShortcode.parse(rows[input.pageSize - 1]?.id)
        : null,
  };
}

export async function hasMailClassificationWork(
  db: Database,
  actor: ActorContext,
  record: string,
  partyId: string,
) {
  if (!emailShortcode.safeParse(record).success) return false;
  const [row] = await ownedPendingMail(
    db,
    actor,
    and(
      classificationAssignable(),
      eq(email.shortcode, record),
      eq(email.ledgerPartyId, ledgerPartyId.parse(partyId)),
    ),
  ).limit(1);
  return !!row;
}
