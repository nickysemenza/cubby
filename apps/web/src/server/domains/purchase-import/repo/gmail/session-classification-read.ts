import type { ActorContext } from "@cubby/schemas/context";
import { emailShortcode, ledgerPartyId } from "@cubby/schemas/identifiers";
import { mailboxClassification } from "@cubby/schemas/mailbox-research";
import type {
  mailClassificationQueueInput,
  mailClassificationQueueOut,
} from "@cubby/schemas/mailbox-research";
import { ACTIVE_RUN_STATUSES } from "@cubby/shared/client-constants";
import { and, eq, gt, inArray, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { account, email, ledgerParty } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { emailAcceptedAssociationSql } from "~/server/domains/email/repo/email";
import {
  emailMemberClassificationSql,
  emailPendingRelevanceSql,
} from "~/server/domains/email/repo/email-sql";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/server/domains/purchase-import/repo/mail-source-identity";

const uncertain = sqlEnumConstant(
  mailboxClassification,
  mailboxClassification.enum.uncertain,
);

const pendingClassificationCandidate = () => sql`
  ${email.provider} = 'gmail' AND ${notDeleted(email)}
  AND ${email.status} NOT IN (${"deleted"}, ${"excluded"}, ${"researching"})
  AND ${emailPendingRelevanceSql()}
  AND ${email.classificationStage} IS DISTINCT FROM ${"resolution"}
  AND ${email.classificationVersion} IS DISTINCT FROM ${HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION}`;

export const classificationPending = () => sql`
  ${pendingClassificationCandidate()}
  AND (${emailMemberClassificationSql()}) IS NULL`;

export const heldByActiveImport = () => sql`EXISTS (
    SELECT 1 FROM "Run" holder WHERE holder.id = ${email.runId}
      AND holder.purpose <> ${"mail_discovery"} AND ${notDeleted("holder")}
      AND holder."retiredAt" IS NULL
      AND holder.status IN (${sql.join(
        ACTIVE_RUN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
  )`;

const classificationAssignable = () =>
  and(
    classificationPending(),
    sql`NOT ${heldByActiveImport()}`,
    sql`NOT ${emailAcceptedAssociationSql()}`,
  );

export const cohortMailClassificationAvailable = () => sql`
  ${classificationAssignable()}
  AND ${email.orderMailId} IS NOT NULL AND ${email.contentClearedAt} IS NULL
  AND EXISTS (
    SELECT FROM "LedgerParty" owner
    JOIN ${account} connected ON connected.user_id=owner."userId"
      AND connected.provider_id=${"google"} AND connected.account_id=${email.mailboxId}
    WHERE owner.id=${email.ledgerPartyId} AND owner.kind=${"member"} AND ${notDeleted("owner")}
  )
`;

export async function readCohortClassifiableMail(
  db: Database,
  partyId: string,
  codes: string[],
) {
  if (!codes.length) return [];
  return getDb(db)
    .select({
      record: email.shortcode,
      mailboxId: email.mailboxId,
      messageId: email.messageId,
      checksum: email.checksum,
    })
    .from(email)
    .where(
      and(
        inArray(email.shortcode, codes),
        eq(email.ledgerPartyId, ledgerPartyId.parse(partyId)),
        cohortMailClassificationAvailable(),
      ),
    );
}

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
  // or already has accepted evidence. The cursor advances across those rows.
  const query = getDb(db);
  const candidates = query
    .select({
      id: email.id,
      shortcode: email.shortcode,
      mailboxId: email.mailboxId,
      messageId: email.messageId,
      classification: email.classification,
    })
    .from(email)
    .where(
      and(
        ownsMailbox(actor),
        pendingClassificationCandidate(),
        input.cursor ? gt(email.shortcode, input.cursor) : undefined,
      ),
    )
    .orderBy(email.shortcode)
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
    ORDER BY candidates.shortcode`);
  const rows = page.rows;
  const counts = input.includeCounts
    ? (
        await query.execute<{ unclassified: number; uncertain: number }>(sql`
        SELECT count(*) FILTER (WHERE classification IS NULL)::int AS unclassified,
          count(*) FILTER (WHERE classification=${uncertain})::int AS uncertain
        FROM ${email}
        WHERE ${ownsMailbox(actor)} AND ${classificationAssignable()}
      `)
      ).rows[0]
    : undefined;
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
    ...(counts && { counts }),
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
