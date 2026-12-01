import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import {
  sourceOccurrenceIdentityKind,
  sourceOccurrenceReviewState,
} from "@cubby/schemas/source-occurrence-fields";
import type { RecordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import {
  sourceTransactionRecordDisposition,
  sourceTransactionRecordProviderStatus,
} from "@cubby/schemas/source-transaction-record-fields";
import { moneyToMinor } from "@cubby/shared";
import { sha256Hex } from "@cubby/shared/sha256";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { assertMemberSessionAssignment } from "~/server/domains/run/repo/member-session";
import { insertOperation } from "~/server/domains/run/repo/run-operation";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** A session can refresh an already-owned bank event, without naming a new owner. */
export async function verifySessionStatement(
  db: Database,
  actor: ActorContext,
  input: RecordSourceTransactionRecordsInput,
) {
  if (!input.memberSession) return null;
  const [row] = input.rows;
  if (
    input.rows.length !== 1 ||
    !row?.providerTransactionId ||
    !row.providerAccountId ||
    (row.providerStatus !== "posted" && row.providerStatus !== "pending") ||
    input.complete ||
    input.confirmedWithdrawals.length
  )
    throw new Error(
      "A Member session refresh needs one existing provider row with an explicit status.",
    );
  const runId = await resolveOrThrow(db, "run", input.memberSession.run);
  const target = await resolveOrThrow(
    db,
    "financialTransaction",
    input.memberSession.target,
  );
  const q = repositoryQueries(db);
  await q.execute(
    sql`SELECT id FROM "Run" WHERE id=${runId}::uuid FOR NO KEY UPDATE`,
  );
  await assertMemberSessionAssignment(
    db,
    actor,
    runId,
    "financialTransaction",
    target,
  );
  const source = input.import.source;
  const { rows } = await q.execute<{ owner: string }>(sql`
    SELECT o.id::text AS owner
    FROM "SourceOccurrence" o JOIN "SourceTransactionRecord" r ON r.id=o."currentObservationId"
    JOIN "TransactionImport" prior ON prior.id=r."batchId"
    JOIN "FinancialTransaction" f ON f.id=${target}::uuid AND ${notDeleted("f")}
    JOIN "FinancialAccount" a ON a.id=f."accountId" AND ${notDeleted("a")}
    JOIN "LedgerParty" holder ON holder.id=a."ledgerPartyId" AND ${notDeleted("holder")}
    WHERE o.source=${source} AND o."identityKind"=${sourceOccurrenceIdentityKind.enum.provider} AND o."providerIdentity"=${row.providerTransactionId}
      AND ${notDeleted("o")} AND o."withdrawnAt" IS NULL AND o."supersededByOccurrenceId" IS NULL
      AND o."replacementObservationId" IS NULL AND o.disposition=${sourceTransactionRecordDisposition.enum.open} AND o."reviewState"=${sourceOccurrenceReviewState.enum.ready}
      AND ${notDeleted("r")} AND r."occurrenceId"=o.id
      AND holder."userId"=${actor.userId} AND f."ledgerTransferId" IS NULL
      AND f.kind=${financialTransactionKind.enum.purchase}
      AND r."providerAccountId"=${row.providerAccountId} AND r."statementDate"=${row.statementDate}::date
      AND prior."dateKind"=${input.import.dateKind}
      AND (${row.providerStatus}=${sourceTransactionRecordProviderStatus.enum.posted} OR r."providerStatus" IS NULL OR r."providerStatus"=${sourceTransactionRecordProviderStatus.enum.pending})
      AND r."providerAmountMinor"=${moneyToMinor(row.providerAmount)} AND r."amountMinor"=f."amountMinor"
      AND r."accountDescriptor"=${row.accountDescriptor}
      AND r.merchant IS NOT DISTINCT FROM ${row.merchant}
      AND r."rawDescription"=${row.rawDescription}
      AND r."sourceCategory" IS NOT DISTINCT FROM ${row.sourceCategory}
      AND r."providerNotes" IS NOT DISTINCT FROM ${row.providerNotes}
      AND (o."accountId"=a.id OR (o."accountId" IS NULL AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(a."sourceAliases") alias
        WHERE alias->>'source'=${source} AND alias->>'externalAccountId'=${row.providerAccountId})))
      AND (o."acceptedTransactionId"=f.id OR (o."acceptedTransactionId" IS NULL AND EXISTS (
        SELECT 1 FROM "RecordKey" k WHERE k."scopeKind"='bankEvent' AND k."scopeKey"=o.id::text
          AND k.entity=${entitySchema.enum.financialTransaction} AND k."entityId"=f.id AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL)))
  `);
  const [match, rival] = rows;
  if (!match || rival)
    throw new Error(
      "The statement row does not verify the assigned charge and account.",
    );
  return {
    runId,
    target,
    occurrenceId: match.owner,
    source,
    fingerprint: input.import.fingerprint,
    status: row.providerStatus,
  };
}

export async function retainSessionStatementReceipt(
  db: Database,
  session: NonNullable<Awaited<ReturnType<typeof verifySessionStatement>>>,
) {
  const [head] = (
    await repositoryQueries(db).execute<{ id: string }>(sql`
    SELECT statement.id::text FROM "SourceOccurrence" occurrence
    JOIN "SourceTransactionRecord" statement ON statement.id=occurrence."currentObservationId"
    JOIN "TransactionImportRecord" membership ON membership."statementRowId"=statement.id
    JOIN "TransactionImport" batch ON batch.id=membership."importId"
    WHERE occurrence.id=${session.occurrenceId}::uuid AND statement."providerStatus"=${session.status}
      AND ${notDeleted("statement")} AND batch.source=${session.source} AND batch.fingerprint=${session.fingerprint}
  `)
  ).rows;
  if (!head)
    throw new Error(
      "The refresh did not retain the current statement observation.",
    );
  const fingerprint = await sha256Hex(
    JSON.stringify([session.target, session.occurrenceId, head.id]),
  );
  await insertOperation(
    getDb(db),
    {
      runId: session.runId,
      operationId: `statement-research:${fingerprint}`,
      kind: "member_session_evidence",
      inputFingerprint: fingerprint,
      state: "completed",
      result: {
        target: {
          entityKind: "financialTransaction",
          entityId: session.target,
          state: "completed",
        },
        occurrenceId: session.occurrenceId,
        observationId: head.id,
      },
    },
    { ifAbsent: true },
  );
}
