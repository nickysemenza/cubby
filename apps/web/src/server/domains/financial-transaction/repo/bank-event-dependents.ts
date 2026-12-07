import { sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { paymentNoticePrefix } from "~/server/domains/financial-transaction/policy/bank-payment-notice";
import { POSTING_WINDOW_DAYS } from "~/server/domains/financial-transaction/policy/settlement-window";
import {
  allScopes,
  everyScopeRule,
  knownScopeKeys,
  noScopes,
  recordOwners,
  rowRule,
  uuidValues,
  valuesAsScopeKeys,
  type DependentRule,
  type Dependents,
} from "~/server/kernel/declare";

import {
  manualHistory,
  observationAmounts,
  statementCards,
} from "./bank-event-accounts";
import {
  discoverBankProblems,
  type BankPaymentNotices,
} from "./bank-event-problems";
import {
  acceptedOccurrences,
  accountAliases,
  accountCore,
  transactionCandidates,
} from "./money-read-indexes";

/** Statement scopes (occurrence ids) and manual scopes accepting `ids`. */
const acceptingScopes = (ids: readonly string[]) => sql`
  SELECT occurrence.id::text AS key FROM "SourceOccurrence" occurrence
  WHERE occurrence."acceptedTransactionId" = ANY(${uuidArrayParam(ids)})
  UNION
  SELECT 'manual:' || entry.id::text AS key FROM "ManualEntry" entry
  WHERE entry.id = ANY(${uuidArrayParam(ids)})
    AND entry.entity = ${"financialTransaction"}`;

/** `abs(amount):YYYY-MM-DD`, an amount-and-day lookup value. */
const AMOUNT_DAY = /^\d+:\d{4}-\d{2}-\d{2}$/u;

/** `(amount, day)` rows of amount-and-day lookup values. */
const amountDays = (values: readonly string[]) => sql`
  SELECT split_part(value, ':', 1)::bigint AS amount, split_part(value, ':', 2)::date AS day
  FROM unnest(${textArrayParam(values.filter((value) => AMOUNT_DAY.test(value)))}) AS value`;

/**
 * Statement scopes with an observation of the same absolute amount within
 * the posting window of one of the `(amount, day)` rows `pairs`: a scope
 * looks up candidate transactions and nearby observations within that window
 * of its head.
 */
// includes-merged-record-key -- dependent invalidation treats any booked or merged bankEvent as already booked
const statementsNear = (pairs: SQL) => sql`
  SELECT DISTINCT observation."occurrenceId"::text AS key FROM (${pairs}) near
  CROSS JOIN generate_series(${-POSTING_WINDOW_DAYS}::integer, ${POSTING_WINDOW_DAYS}::integer) AS shift(days)
  JOIN "SourceTransactionRecord" observation
    ON observation."statementDate" = near.day + shift.days
    AND observation."providerAmountMinor" IN (near.amount, -near.amount)
  WHERE NOT EXISTS (
    SELECT 1 FROM "RecordKey" owner
    WHERE owner."scopeKind" = 'bankEvent'
      AND owner."scopeKey" = observation."occurrenceId"::text
      AND owner.entity = ${"financialTransaction"}
  )`;

/** `(amount, day)` rows of the transactions selected by `transactions`. */
const transactionDays = (transactions: SQL) => sql`
  SELECT abs(moved."amountMinor") AS amount, coalesce(moved."transactionDate", moved."postedDate") AS day
  FROM "FinancialTransaction" moved WHERE moved.id IN (${transactions})`;

/**
 * Statement scopes that can read the occurrences `ids` as a peer or linked
 * occurrence, or read their heads as the posted head of a candidate: every
 * scope near one of their observations or of a transaction they accept or own.
 */
const statementsReadingOccurrences = (ids: readonly string[]) => sql`
  SELECT unnest(${textArrayParam(ids)}) AS key
  UNION
  ${statementsNear(sql`
    SELECT abs(observation."providerAmountMinor") AS amount, observation."statementDate" AS day
    FROM "SourceTransactionRecord" observation WHERE observation."occurrenceId" = ANY(${uuidArrayParam(ids)})
    UNION
    ${transactionDays(
      // includes-merged-record-key -- dependent invalidation follows occurrence ownership across merged keys
      sql`
      SELECT occurrence."acceptedTransactionId" FROM "SourceOccurrence" occurrence
      WHERE occurrence.id = ANY(${uuidArrayParam(ids)})
      UNION
      SELECT owner."entityId" FROM "RecordKey" owner
      WHERE owner."scopeKind" = 'bankEvent' AND owner.entity = ${"financialTransaction"}
        AND owner."scopeKey" = ANY(${textArrayParam(ids)})`,
    )}`)}`;

/** Every known payment-notice scope. */
const noticeScopes = sql`
  SELECT state."scopeKey" AS key FROM "ScopeState" state
  WHERE state."scopeKind" = 'bankEvent' AND starts_with(state."scopeKey", ${paymentNoticePrefix})
  UNION
  SELECT dirty."scopeKey" FROM "ScopeDirty" dirty
  WHERE dirty."scopeKind" = 'bankEvent' AND starts_with(dirty."scopeKey", ${paymentNoticePrefix})`;

/**
 * Payment-notice scopes whose admitted payment has the amount of one of the
 * `(amount, day)` rows `pairs` and a date up to three days before its day.
 */
const noticesNear = (pairs: SQL) => sql`
  SELECT notice.key FROM (${noticeScopes}) notice
  JOIN "Decision" admitted ON admitted.subject = 'email:' || substr(notice.key, ${paymentNoticePrefix.length + 1})
    AND admitted.slot = 'bankPaymentNotice'
  CROSS JOIN LATERAL (SELECT CASE WHEN admitted.value->'event'->>'occurredOn' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    THEN (admitted.value->'event'->>'occurredOn')::date END AS day) occurred
  JOIN (${pairs}) near ON admitted.value->'event'->'amount'->>'minor' = near.amount::text
    AND near.day - occurred.day BETWEEN 0 AND 3`;

/**
 * Statement and manual scopes referencing any of the `(id, shortcode)` rows
 * selected by `accounts`, via an owned or accepted transaction,
 * `SourceOccurrence.accountId`, or a `bank:` `accountId` decision.
 */
// includes-merged-record-key -- dependent invalidation wakes bankEvent scopes across merged keys
const scopesOfAccounts = (accounts: SQL) => sql`
  SELECT key FROM (
    WITH account AS (${accounts})
    SELECT owner."scopeKey" AS key
    FROM "RecordKey" owner
    JOIN "FinancialTransaction" ft ON ft.id = owner."entityId"
    JOIN account ON account.id = ft."accountId"
    WHERE owner."scopeKind" = 'bankEvent' AND owner.entity = ${"financialTransaction"}
    UNION
    SELECT occurrence.id::text AS key
    FROM "SourceOccurrence" occurrence
    JOIN "FinancialTransaction" ft ON ft.id = occurrence."acceptedTransactionId"
    JOIN account ON account.id = ft."accountId"
    UNION
    SELECT occurrence.id::text AS key
    FROM "SourceOccurrence" occurrence
    JOIN account ON account.id = occurrence."accountId"
    UNION
    SELECT substring(d.subject FROM 6) AS key
    FROM "Decision" d
    JOIN account ON d.value #>> '{}' IN (account.id::text, account.shortcode)
    WHERE starts_with(d.subject, 'bank:')
      AND d.channel = ${"assignment"}
      AND d.slot = ${"accountId"}
  ) matched`;

/** The payment-notice scopes of the Emails `ids`. */
const noticesOfEmails = (ids: readonly string[]) =>
  knownScopeKeys(
    "bankEvent",
    ids.map((id) => `${paymentNoticePrefix}${id}`),
  );

/**
 * A statement scope is keyed by its SourceOccurrence id and a manual scope by
 * `manual:<ManualEntry id>`; both read their observations, manual entry,
 * `bank:` and record decisions and owned transaction, and look up candidate
 * transactions and peer observations within the posting window. A
 * payment-notice scope `work:payment-notice:<Email id>` reads its Email, its
 * admission decision and the movements near the admitted payment. Problem
 * scopes are found by `discover`. Accounts, their parties and providers are
 * reference data read across every scope.
 */
export const bankEventDependents = (
  notices: BankPaymentNotices,
): Dependents => ({
  rules: [
    { family: "occurrence:", scopes: valuesAsScopeKeys },
    rowRule("row:SourceOccurrence:", statementsReadingOccurrences),
    rowRule(
      "row:SourceTransactionRecord:",
      (ids) => sql`
          WITH occurrence AS (
            SELECT observation."occurrenceId"::text AS id FROM "SourceTransactionRecord" observation
            WHERE observation.id = ANY(${uuidArrayParam(ids)})
          )
          SELECT id AS key FROM occurrence
          UNION
          ${statementsNear(sql`
            SELECT abs(observation."providerAmountMinor") AS amount, observation."statementDate" AS day
            FROM "SourceTransactionRecord" observation
            WHERE observation."occurrenceId"::text IN (SELECT id FROM occurrence)
            UNION
            ${transactionDays(sql`
              SELECT accepted."acceptedTransactionId" FROM "SourceOccurrence" accepted
              WHERE accepted.id::text IN (SELECT id FROM occurrence)`)}`)}`,
    ),
    rowRule(
      "row:TransactionImport:",
      (ids) => sql`
        SELECT observation."occurrenceId"::text AS key FROM "SourceTransactionRecord" observation
        WHERE observation."batchId" = ANY(${uuidArrayParam(ids)})`,
    ),
    rowRule("manual:", acceptingScopes),
    rowRule("row:ManualEntry:", acceptingScopes),
    rowRule(
      "row:FinancialTransaction:",
      (ids) => sql`
        ${acceptingScopes(ids)}
        UNION
        ${recordOwners("bankEvent", "financialTransaction", ids)}`,
    ),
    {
      family: "decision:bank:",
      scopes: (keys) => knownScopeKeys("bankEvent", keys),
    },
    rowRule("decision:purchaseEvent:", (ids) =>
      recordOwners("bankEvent", "financialTransaction", ids),
    ),
    rowRule("decision:sourceOccurrence:", valuesAsScopeKeys),
    {
      family: "record:financialTransaction:",
      scopes: (ids) =>
        recordOwners("bankEvent", "financialTransaction", uuidValues(ids)),
    },
    // Candidate transactions, peer observations and admitted payments.
    {
      family: `index:${transactionCandidates.name}:`,
      scopes: (values) => sql`
        ${statementsNear(amountDays(values))}
        UNION
        ${noticesNear(amountDays(values))}`,
    },
    {
      family: `index:${observationAmounts.name}:`,
      scopes: (values) => statementsNear(amountDays(values)),
    },
    // A transaction's accepting occurrence, read for owned transactions and
    // for candidates.
    rowRule(
      `index:${acceptedOccurrences.name}:`,
      (ids) => sql`
        ${recordOwners("bankEvent", "financialTransaction", ids)}
        UNION
        ${statementsNear(transactionDays(sql`SELECT unnest(${uuidArrayParam(ids)})`))}`,
    ),
    // Manual history of a statement merchant, compared without whitespace.
    {
      family: `index:${manualHistory.name}:`,
      scopes: (merchants) => sql`
        SELECT observation."occurrenceId"::text AS key FROM "SourceTransactionRecord" observation
        WHERE lower(regexp_replace(observation.merchant, '\\s', '', 'g')) = ANY(${textArrayParam(
          merchants.map((merchant) =>
            merchant.replace(/\s/gu, "").toLowerCase(),
          ),
        )})`,
    },
    // A payment notice's Email, admission and the transfers of its movements.
    rowRule("row:Email:", noticesOfEmails),
    rowRule("decision:email:", noticesOfEmails),
    {
      family: paymentNoticePrefix,
      scopes: (ids) => noticesOfEmails(ids),
    },
    rowRule("row:LedgerTransfer:", (ids) =>
      noticesNear(
        transactionDays(
          sql`SELECT linked.id FROM "FinancialTransaction" linked WHERE linked."ledgerTransferId" = ANY(${uuidArrayParam(ids)})`,
        ),
      ),
    ),
    // Issuers a notice's sender names.
    ...[
      "row:Vendor:",
      ...notices.vendorIndexes.map((index) => `index:${index.name}:`),
    ].map((family): DependentRule => ({
      family,
      scopes: (values) =>
        family === "row:Vendor:"
          ? sql`
              ${noticeScopes}
              UNION
              SELECT every.key FROM (${allScopes("bankEvent")}) every
              WHERE EXISTS (
                SELECT 1 FROM "FinancialAccount" provided
                WHERE provided."providerVendorId" = ANY(${uuidArrayParam(uuidValues(values))})
                  AND ${notDeleted("provided")})`
          : noticeScopes,
    })),
    // Statement account aliases route only unaccepted statements matching the changed alias.
    {
      family: `index:${accountAliases.name}:`,
      scopes: (values) => {
        const externals: string[] = [];
        const descriptors: string[] = [];
        for (const raw of values) {
          try {
            const parsed: unknown = JSON.parse(raw);
            if (!Array.isArray(parsed) || parsed.length !== 3) continue;
            const [kind, src, val] = parsed;
            if (typeof src !== "string" || typeof val !== "string") continue;
            if (kind === "external") externals.push(`${src}\u001f${val}`);
            else if (kind === "descriptor")
              descriptors.push(`${src}\u001f${val}`);
          } catch {
            // SILENT: non-JSON alias index keys cannot match structured alias tuples.
          }
        }
        const parts: SQL[] = [];
        if (externals.length)
          // includes-merged-record-key -- dependent invalidation treats any booked or merged bankEvent as already booked
          parts.push(sql`
            SELECT observation."occurrenceId"::text AS key
            FROM "SourceTransactionRecord" observation
            JOIN "TransactionImport" batch ON batch.id = observation."batchId"
            WHERE (batch.source || chr(31) || coalesce(observation."providerAccountId", '')) = ANY(${textArrayParam(externals)})
              AND NOT EXISTS (
                SELECT 1 FROM "RecordKey" owner
                WHERE owner."scopeKind" = 'bankEvent'
                  AND owner."scopeKey" = observation."occurrenceId"::text
                  AND owner.entity = ${"financialTransaction"}
              )`);
        if (descriptors.length)
          // includes-merged-record-key -- dependent invalidation treats any booked or merged bankEvent as already booked
          parts.push(sql`
            SELECT observation."occurrenceId"::text AS key
            FROM "SourceTransactionRecord" observation
            JOIN "TransactionImport" batch ON batch.id = observation."batchId"
            WHERE (batch.source || chr(31) || lower(regexp_replace(trim(coalesce(observation."accountDescriptor", '')), '\\s+', ' ', 'g'))) = ANY(${textArrayParam(descriptors)})
              AND NOT EXISTS (
                SELECT 1 FROM "RecordKey" owner
                WHERE owner."scopeKind" = 'bankEvent'
                  AND owner."scopeKey" = observation."occurrenceId"::text
                  AND owner.entity = ${"financialTransaction"}
              )`);
        return parts.length ? sql.join(parts, sql` UNION `) : noScopes;
      },
    },
    // Card/account last4 digits route only unaccepted statements whose descriptor mentions that last4.
    {
      family: `index:${statementCards.name}:`,
      scopes: (values) => {
        const lastFours = values.filter((v) => /^\d{4}$/u.test(v));
        if (!lastFours.length) return noScopes;
        // includes-merged-record-key -- dependent invalidation treats any booked or merged bankEvent as already booked
        return sql`
          SELECT observation."occurrenceId"::text AS key
          FROM "SourceTransactionRecord" observation
          WHERE EXISTS (
            SELECT 1 FROM unnest(${textArrayParam(lastFours)}) AS d(last4)
            WHERE position(d.last4 IN coalesce(observation."accountDescriptor", '')) > 0
          )
            AND NOT EXISTS (
              SELECT 1 FROM "RecordKey" owner
              WHERE owner."scopeKind" = 'bankEvent'
                AND owner."scopeKey" = observation."occurrenceId"::text
                AND owner.entity = ${"financialTransaction"}
            )`;
      },
    },
    // Account core reaches scopes referencing that account via an owned or
    // accepted transaction, SourceOccurrence.accountId, or an accountId decision.
    {
      family: `index:${accountCore.name}:`,
      scopes: (values) => {
        const uuids = uuidValues(values);
        const codes = values.filter((v) => !uuids.includes(v.toLowerCase()));
        return scopesOfAccounts(sql`
          SELECT fa.id, fa.shortcode FROM "FinancialAccount" fa
          WHERE fa.id = ANY(${uuidArrayParam(uuids)})
            OR fa.shortcode = ANY(${textArrayParam(codes)})`);
      },
    },
    // Payment notice account indexes apply only to payment-notice scopes.
    ...notices.accountIndexes.map((index): DependentRule => ({
      family: `index:${index.name}:`,
      scopes: () => noticeScopes,
    })),
    // Parties reach scopes referencing an account owned by that party (and payment notices).
    // FinancialAccount is read only through its indexes above, not by raw row id.
    rowRule(
      "row:LedgerParty:",
      (ids) => sql`
        ${scopesOfAccounts(sql`
          SELECT fa.id, fa.shortcode FROM "FinancialAccount" fa
          WHERE fa."ledgerPartyId" = ANY(${uuidArrayParam(ids)})`)}
        UNION
        ${noticeScopes}`,
    ),
    everyScopeRule("bankEvent", "presentation:account-choices"),
    // Transaction-ref problems over evidence aliases.
    rowRule(
      "row:FinancialEvidenceAlias:",
      (ids) =>
        discoverBankProblems(
          ids.map((id) => `row:FinancialEvidenceAlias:${id}`),
        ) ?? noScopes,
    ),
  ],
  // Decisions, RecordKey and FinancialAccount rows are read by subject, owner or index keys.
  unread: [
    "table:",
    "column:",
    "row:Decision:",
    "row:RecordKey:",
    "row:FinancialAccount:",
  ],
});
