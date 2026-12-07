import { entitySchema } from "@cubby/schemas/entity-core";
import {
  financialTransactionCreateInput,
  financialTransactionKind,
  financialTransactionSettlementViolation,
  type FinancialTransactionCreateInput,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction";
import {
  STALE_STATEMENT_ACCEPTANCE,
  STALE_STATEMENT_ACCOUNT,
  STALE_STATEMENT_OBSERVATION,
} from "@cubby/schemas/kernel/background-work";
import type { KernelGapAction } from "@cubby/schemas/kernel/stage";
import {
  sourceOccurrenceIdentityKind,
  sourceOccurrenceReviewState,
} from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { minorToMoney, moneyToMinor } from "@cubby/shared";
import { sql, type SQL } from "drizzle-orm";
import { groupBy, pick, uniq } from "es-toolkit";

import { shiftPlainDate } from "~/lib/household-date";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { activeRecordKeySql } from "~/server/db/helpers/record-key";
import { decision, manualEntry, recordKey } from "~/server/db/kernel-schema";
import { email } from "~/server/db/retained-tables";
import {
  financialAccount,
  financialEvidenceAlias,
  financialTransaction,
  ledgerParty,
  ledgerTransfer,
  sourceOccurrence,
  sourceTransactionRecord,
  transactionImport,
  vendor,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  accountAliasPrefix,
  type AliasGroup,
  declareAccountAliasGap,
  discoverAccountAliasClaims,
  loadAccountAliasClaims,
} from "~/server/domains/financial-account/repo/account-alias-claims";
import {
  paymentNoticePrefix,
  type BankPaymentNoticePlan,
} from "~/server/domains/financial-transaction/policy/bank-payment-notice";
import { paymentAmountKey } from "~/server/domains/financial-transaction/policy/payment-amount-key";
import {
  POSTING_WINDOW_DAYS,
  withinPostingDateWindow,
} from "~/server/domains/financial-transaction/policy/settlement-window";
import {
  canonicalDescriptor,
  descriptorLast4,
  matchStatementAccount,
} from "~/server/domains/financial-transaction/policy/statement-account";
import { mergeBankEvents } from "~/server/domains/financial-transaction/repo/bank-merge";
import { allocationIntegrityDefectSql } from "~/server/domains/financial-transaction/repo/financial-allocation-integrity";
import {
  refPrefix,
  observedReferencePrefix,
  transactionRefClaimants,
  transactionRefScope,
} from "~/server/domains/financial-transaction/repo/financial-source-evidence";
import {
  canonicalCopy,
  canonicalRenamedCopy,
  crossSourceCopyGroup,
  exactTwinAttachmentRule,
  historicalAttachmentRule,
  keyedHistoricalAttachment,
  legacyProviderAttachmentRule,
  matchesCopyDateAndDescriptor,
  matchesExactTwin,
  renamedAccountCopyGroup,
  renamedCopyStandIns,
  renamedReexportAttachmentRule,
  type RenamedCopy,
  type StatementCopy,
} from "~/server/domains/financial-transaction/repo/keyed-historical-attachment";
import { isTransferPairKind } from "~/server/domains/ledger-transfer/policy/transfer-kind";
import { sourceOccurrenceReview } from "~/server/domains/transaction-import/policy/source-occurrence-review";
import { statementProviderAccountId } from "~/server/domains/transaction-import/policy/source-transaction-record-identity";
import {
  statementEffectiveMovement,
  statementLoanInput,
} from "~/server/domains/transaction-import/policy/statement-effective-movement";
import {
  statementTransactionKind,
  decideStatementKind,
  kindAgreed,
  ownAccountNamed,
  ownAccountNameCandidates,
  ownAccountNameKey,
} from "~/server/domains/transaction-import/policy/statement-transaction-kind";
import {
  independentBankOccurrences,
  occurrenceEvidence,
  statementEvidence,
} from "~/server/domains/transaction-import/repo/statement-evidence";
import {
  offerStandingFact,
  standingFactKey,
  standingFactRef,
} from "~/server/domains/work/repo/standing-facts";
import {
  defineReconciler,
  defineReadIndex,
  allScopes,
  everyScopeRule,
  knownScopeKeys,
  noScopes,
  policyRemoval,
  recordOwners,
  recordSubject,
  rowRule,
  source,
  uuidValues,
  valuesAsScopeKeys,
  writes,
  type DependentRule,
  type Dependents,
  type Desired,
  type Pure,
  type ReadIndex,
  type Reads,
  type ScopeReads,
} from "~/server/kernel/declare";
import { rowKey } from "~/server/kernel/keys";
import {
  decisionKey,
  recordIdentity,
  scopeOwnerKey,
} from "~/server/kernel/keys";

import { manualTransactionEvidence } from "./manual-evidence";
import {
  accountAliases,
  idsFor,
  transactionAllocations,
  accountCore,
  accountCoreColumns,
  amountDayValue,
  transactionCandidates,
  acceptedOccurrences,
  merchantNameCandidatesSql,
} from "./money-read-indexes";
import {
  allocationCohort,
  refCohort,
  transactionRefKeeperField,
} from "./work-facts";

const allocationPrefix = "work:financialTransaction:";
const isBankProblemScope = (key: string) =>
  key.startsWith(allocationPrefix) ||
  key.startsWith(refPrefix) ||
  key.startsWith(accountAliasPrefix) ||
  key.startsWith(paymentNoticePrefix);

function discoverBankProblems(keys: readonly string[]) {
  const accountClaims = discoverAccountAliasClaims(keys);
  const transactions = idsFor(keys, "row:FinancialTransaction:");
  const aliases = idsFor(keys, "row:FinancialEvidenceAlias:");
  const ids = [
    ...new Set([
      ...transactions,
      ...idsFor(keys, `index:${transactionAllocations.name}:`),
    ]),
  ];
  const observed = idsFor(keys, observedReferencePrefix);
  if (!ids.length && !aliases.length && !observed.length) return accountClaims;
  return sql`
    WITH affected_refs AS MATERIALIZED (
      -- includes-deleted: alias removal wakes the prior publication.
      SELECT a.source, a.value FROM "FinancialEvidenceAlias" a
      WHERE a.kind = 'transaction_ref' AND
        (a."historicalTransactionId" = ANY(${uuidArrayParam(transactions)}) OR a.id = ANY(${uuidArrayParam(aliases)}))
      ${
        observed.length
          ? sql`UNION SELECT keys.pair::jsonb->>0, keys.pair::jsonb->>1
              FROM unnest(${textArrayParam(observed)}) keys(pair)`
          : sql``
      }
    )
    SELECT ${allocationPrefix} || ids.id::text AS key FROM unnest(${uuidArrayParam(ids)}) ids(id)
    LEFT JOIN "FinancialTransaction" ft ON ft.id = ids.id AND ${notDeleted("ft")}
    WHERE (ft.id IS NOT NULL AND ${allocationIntegrityDefectSql("ft")})
      OR EXISTS (SELECT 1 FROM "ScopeState" s WHERE s."scopeKind" = 'bankEvent'
        AND s."scopeKey" = ${allocationPrefix} || ids.id::text AND s.gaps <> '[]'::jsonb)
    UNION
    SELECT ref.key FROM affected_refs affected
    CROSS JOIN LATERAL (SELECT ${transactionRefScope(sql`affected.source`, sql`affected.value`)} AS key) ref
    WHERE EXISTS (SELECT 1 FROM "ScopeState" s
      WHERE s."scopeKind" = 'bankEvent' AND s."scopeKey" = ref.key AND s.gaps <> '[]'::jsonb)
      OR EXISTS (SELECT 1 FROM (${transactionRefClaimants(sql`affected.source`, sql`affected.value`)}) claim OFFSET 1)
    ${accountClaims ? sql`UNION ${accountClaims}` : sql``}`;
}

/** Statement scopes (occurrence ids) and manual scopes accepting `ids`. */
const acceptingScopes = (ids: readonly string[]) => sql`
  SELECT occurrence.id::text AS key FROM "SourceOccurrence" occurrence
  WHERE occurrence."acceptedTransactionId" = ANY(${uuidArrayParam(ids)})
  UNION
  SELECT 'manual:' || entry.id::text AS key FROM "ManualEntry" entry
  WHERE entry.id = ANY(${uuidArrayParam(ids)})
    AND entry.entity = ${"financialTransaction"}`;

/**
 * A statement scope is keyed by its SourceOccurrence id and a manual scope by
 * `manual:<ManualEntry id>`; both read their observations, manual entry,
 * `bank:` and record decisions and owned transaction.
 */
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
const bankEventDependents = (notices: BankPaymentNotices): Dependents => ({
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

type RefProblem = {
  source: string;
  value: string;
  claims: { id: string; shortcode: string }[];
};
type BankProblem = {
  bankProblem: true;
  accountAlias?: AliasGroup;
  paymentNotice?: {
    key: string;
    plan: BankPaymentNoticePlan;
  };
  allocationDefect?: string;
  ref?: RefProblem;
};

/**
 * Mail payment notices the bank settles as its own problem scopes. Purchase
 * money owns the notice evidence and matching; the bank ledger owns the scope,
 * its reads and the gap it publishes.
 */
export type BankPaymentNotices = {
  /** FinancialAccount read indexes `load` reads through. */
  readonly accountIndexes: readonly ReadIndex[];
  /** Vendor read indexes `load` reads through. */
  readonly vendorIndexes: readonly ReadIndex[];
  load(scoped: ScopeReads, key: string): Promise<BankPaymentNoticePlan>;
  declare(key: string, plan: BankPaymentNoticePlan, c: Pure): Desired;
};

async function loadBankProblemScopes(
  reads: Reads,
  keys: readonly string[],
  notices: BankPaymentNotices,
): Promise<Map<string, BankProblem>> {
  if (!keys.length) return new Map();
  const allocationKeys = keys.filter((key) => key.startsWith(allocationPrefix));
  const refKeys = keys.filter((key) => key.startsWith(refPrefix));
  const ids = allocationKeys.map((key) => key.slice(allocationPrefix.length));
  const [defects, refs, accountClaims, paymentNotices] = await Promise.all([
    allocationKeys.length
      ? reads.prepareEach<{ key: string; detail: string }>(
          new Map(
            allocationKeys.map((key, i) => [
              key,
              [rowKey("FinancialTransaction", ids[i]!)],
            ]),
          ),
          sql`SELECT ${allocationPrefix} || ft.id::text AS key,
       'Review the settlement split. The ' || ft.kind || ' is for ' ||
       (ft."amountMinor" / 100.0)::numeric(30,2) || ', and its ' || split.count ||
       ' allocations add up to ' || (split.total / 100.0)::numeric(30,2) || '.' AS detail
      FROM "FinancialTransaction" ft
      CROSS JOIN LATERAL (
        SELECT count(*) AS count, sum(a."amountMinor") AS total
        FROM "FinancialTransactionAllocation" a
        WHERE a."transactionId" = ft.id AND ${notDeleted("a")}
      ) split
      WHERE ft.id = ANY(${uuidArrayParam(ids)}) AND ${notDeleted("ft")}
        AND ${allocationIntegrityDefectSql("ft")}`,
        )
      : [],
    refKeys.length
      ? reads.prepareEach<RefProblem & { key: string }>(
          new Map(refKeys.map((key) => [key, []])),
          sql`WITH wanted AS MATERIALIZED (
        SELECT key, convert_from(decode(substr(key, ${refPrefix.length + 1}), 'hex'), 'UTF8')::jsonb AS pair
        FROM unnest(${textArrayParam(refKeys)}) wanted(key)
      ) SELECT w.key, w.pair->>0 AS source, w.pair->>1 AS value,
          jsonb_agg(to_jsonb(c) ORDER BY c.id) AS claims
        FROM wanted w CROSS JOIN LATERAL (${transactionRefClaimants(sql`(w.pair->>0)`, sql`(w.pair->>1)`)}) c
        GROUP BY w.key, w.pair HAVING count(*) > 1`,
        )
      : [],
    loadAccountAliasClaims(
      reads,
      keys.filter((key) => key.startsWith(accountAliasPrefix)),
    ),
    Promise.all(
      keys
        .filter((key) => key.startsWith(paymentNoticePrefix))
        .map(async (key) => ({
          key,
          plan: await notices.load(reads.for(key), key),
        })),
    ),
  ]);
  const problems = new Map<string, BankProblem>(
    keys.map((key) => [key, { bankProblem: true }]),
  );
  for (const { key, detail } of defects)
    problems.set(key, { bankProblem: true, allocationDefect: detail });
  for (const { key, ...ref } of refs)
    problems.set(key, { bankProblem: true, ref });
  for (const [key, accountAlias] of accountClaims)
    problems.set(key, { bankProblem: true, accountAlias });
  for (const paymentNotice of paymentNotices)
    problems.set(paymentNotice.key, { bankProblem: true, paymentNotice });
  return problems;
}

function declareBankProblem(
  problem: BankProblem,
  c: Pure,
  notices: BankPaymentNotices,
) {
  if (problem.paymentNotice)
    return notices.declare(
      problem.paymentNotice.key,
      problem.paymentNotice.plan,
      c,
    );
  if (problem.accountAlias) declareAccountAliasGap(problem.accountAlias, c);
  if (problem.allocationDefect)
    c.gap.agent(problem.allocationDefect, {
      cause: "bankEvent.allocation-defect",
      cohort: allocationCohort,
    });
  if (problem.ref) {
    const { claims, source, value } = problem.ref;
    const [first, ...rest] = claims.map<KernelGapAction>(
      ({ id, shortcode }) => ({
        channel: "assignment",
        kind: "set",
        subject: recordSubject("financialTransaction", id),
        field: transactionRefKeeperField,
        value: {
          source,
          value,
          claimantIds: claims.map((claim) => claim.id),
          keeperId: id,
        },
        label: `Keep on ${shortcode}`,
      }),
    );
    if (first)
      c.gap.hold(
        `Which of ${claims.length} transactions should keep this ${source} reference?`,
        {
          cause: "bankEvent.which-transactions-should-keep-reference",
          cohort: `${refCohort}:${JSON.stringify([source, value])}`,
          relatedSubjects: claims.map(({ id }) =>
            recordSubject("financialTransaction", id),
          ),
          holdKind: "identity_ambiguity",
          actions: [first, ...rest],
        },
      );
  }
  return c.done();
}

const bankColumns = [
  "accountId",
  "kind",
  "status",
  "amount",
  "transactionDate",
  "postedDate",
  "merchant",
  "rawDescription",
  "sourceCategory",
  "notes",
  "spendingCategoryId",
  "itemizationExpectation",
] as const;

export const bankTransactionWrites = writes(financialTransaction, bankColumns, {
  entity: "financialTransaction",
  review: {
    money: ["kind", "status", "amount", "transactionDate", "postedDate"],
    ownership: ["accountId"],
    moneyRecord: true,
  },
  merge: mergeBankEvents,
  remove: policyRemoval("financialTransaction"),
  keys: (row) =>
    row.amount == null ? [] : [paymentAmountKey(BigInt(String(row.amount)))],
  discovers: (row) => [
    { kind: "purchaseEvent", key: row.id },
    ...(typeof row.kind === "string" && isTransferPairKind(row.kind)
      ? [{ kind: "transferPair", key: row.id }]
      : []),
  ],
});

import {
  STATEMENT_TRANSACTION_KIND_FEATURE,
  STATEMENT_COUNTERPARTY_FEATURE,
} from "~/server/ai/policy/features";

import type { statementAsks } from "../service/statement-asks";

/** Merchant history uses the statement key; the load keeps live accounts. */
const manualHistory = defineReadIndex(manualEntry, {
  name: "manualTransaction.merchant",
  values: (row) => {
    const p = row.payload;
    return row.entity === "financialTransaction" &&
      p &&
      typeof p === "object" &&
      !Array.isArray(p) &&
      typeof p.merchant === "string"
      ? [statementMerchantKey(p.merchant)]
      : [];
  },
  where: (values) =>
    sql`${manualEntry.entity} = ${sqlEnumConstant(entitySchema, "financialTransaction")}
      AND (${manualEntry.payload}->>'merchant') IS NOT NULL
      AND ${merchantNameCandidatesSql(sql`${manualEntry.payload}->>'merchant'`, values)}`,
});

const observationAmounts = defineReadIndex(sourceTransactionRecord, {
  name: "observation.amountDay",
  values: (row) => [amountDayValue(row.providerAmount, row.statementDate)],
  where: (
    values,
  ) => sql`EXISTS (SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(
    values.map((value) => {
      const [amount, date] = value.split(":");
      return { amount, date };
    }),
  )}::jsonb) AS v(amount bigint,date date) WHERE ${sourceTransactionRecord.statementDate}=v.date
    AND ${sourceTransactionRecord.providerAmount} IN (v.amount,-v.amount))`,
});
const statementCards = defineReadIndex(financialAccount, {
  name: "financialAccount.statementCard",
  routesUntilAccepted: "financialTransaction",
  values: (row) =>
    row.deletedAt ? [] : row.cardNumbers.map((card) => card.last4),
  project: () => null,
  where: () => notDeleted(financialAccount),
});

const transferNames = defineReadIndex(financialAccount, {
  name: "financialAccount.transferName",
  routesUntilAccepted: "financialTransaction",
  values: (row) =>
    !row.deletedAt &&
    (row.identity.kind === "bank_account" ||
      row.identity.kind === "stored_value")
      ? [row.name, ...row.sourceAliases.map((alias) => alias.alias)]
          .map(ownAccountNameKey)
          .filter((name) => name.length >= 3)
      : [],
  project: () => null,
  where: () => notDeleted(financialAccount),
});

type Account = typeof financialAccount.$inferSelect & {
  ledgerParty: typeof ledgerParty.$inferSelect | null;
  vendorName: string | null;
  vendorAliases: string[] | null;
  /** The issuer a last-four match must see named in the descriptor. */
  institutions: string[];
};
const isNonProviderKind = (kind: string | undefined | null) =>
  kind === sourceOccurrenceIdentityKind.enum.legacy ||
  kind === sourceOccurrenceIdentityKind.enum.positioned;

async function loadStrictV1Pairs(
  reads: Reads,
  unbookedReady: { key: string; input: BankInput }[],
) {
  const nonProviderPeerIds = unbookedReady.flatMap(({ input }) =>
    input.peers
      .filter(
        (p) =>
          isNonProviderKind(p.owner.identityKind) &&
          p.owner.reviewState === "ready" &&
          p.owner.disposition === "open",
      )
      .map((p) => p.owner.id),
  );
  const v1CheckIds = uniq([
    ...unbookedReady.map(({ key }) => key),
    ...nonProviderPeerIds,
  ]);
  const strictPairs = await reads.prepareEach<{
    legacyId: string;
    legacyAcceptedTransactionId: string | null;
    providerId: string;
    providerAcceptedTransactionId: string | null;
  }>(
    new Map(
      unbookedReady.map(({ key, input }) => [
        key,
        [
          rowKey("SourceOccurrence", key),
          ...input.peers
            .filter((p) => isNonProviderKind(p.owner.identityKind))
            .map((p) => rowKey("SourceOccurrence", p.owner.id)),
        ],
      ]),
    ),
    sql`
      WITH target_obs AS (
        SELECT r."occurrenceId", r.id AS "observationId"
        FROM "SourceTransactionRecord" r
        WHERE r."occurrenceId" = ANY(${uuidArrayParam(v1CheckIds)})
          AND ${notDeleted("r")}
      ),
      target_v1 AS (
        SELECT a."occurrenceId", a.source, a.value
        FROM "FinancialEvidenceAlias" a
        WHERE a."occurrenceId" = ANY(${uuidArrayParam(v1CheckIds)})
          AND ${notDeleted("a")}
          AND a.value LIKE 'v1:%'
        UNION
        SELECT COALESCE(a."occurrenceId", t."occurrenceId") AS "occurrenceId", a.source, a.value
        FROM target_obs t
        JOIN "FinancialEvidenceAlias" a ON a."observationId" = t."observationId"
        WHERE ${notDeleted("a")}
          AND a.value LIKE 'v1:%'
      ),
      v1_keys AS (
        SELECT DISTINCT source, value FROM target_v1
      ),
      v1_members AS (
        SELECT DISTINCT
          k.source,
          k.value,
          o.id AS "occurrenceId",
          o."identityKind",
          o."reviewState",
          o."acceptedTransactionId",
          head."amountMinor"
        FROM v1_keys k
        JOIN "FinancialEvidenceAlias" a
          ON a.source = k.source
         AND a.value = k.value
         AND ${notDeleted("a")}
        LEFT JOIN "SourceTransactionRecord" r
          ON r.id = a."observationId"
         AND ${notDeleted("r")}
        JOIN "SourceOccurrence" o
          ON o.id = COALESCE(a."occurrenceId", r."occurrenceId")
         AND o.source = k.source
         AND ${notDeleted("o")}
         AND o."withdrawnAt" IS NULL
         AND o."supersededByOccurrenceId" IS NULL
         AND o.disposition = ${sourceTransactionRecordDisposition.enum.open}
        JOIN "SourceTransactionRecord" head
          ON head.id = o."currentObservationId"
         AND ${notDeleted("head")}
      ),
      strict_pairs AS (
        SELECT
          min(CASE WHEN "identityKind" IN (${sourceOccurrenceIdentityKind.enum.legacy}, ${sourceOccurrenceIdentityKind.enum.positioned}) THEN "occurrenceId"::text END) AS "legacyId",
          min(CASE WHEN "identityKind" IN (${sourceOccurrenceIdentityKind.enum.legacy}, ${sourceOccurrenceIdentityKind.enum.positioned}) THEN "acceptedTransactionId"::text END) AS "legacyAcceptedTransactionId",
          min(CASE WHEN "identityKind" = ${sourceOccurrenceIdentityKind.enum.provider} THEN "occurrenceId"::text END) AS "providerId",
          min(CASE WHEN "identityKind" = ${sourceOccurrenceIdentityKind.enum.provider} THEN "acceptedTransactionId"::text END) AS "providerAcceptedTransactionId"
        FROM v1_members
        GROUP BY source, value
        HAVING count(*) = 2
           AND count(*) FILTER (WHERE "identityKind" IN (${sourceOccurrenceIdentityKind.enum.legacy}, ${sourceOccurrenceIdentityKind.enum.positioned}) AND "reviewState" = ${sourceOccurrenceReviewState.enum.ready}) = 1
           AND count(*) FILTER (WHERE "identityKind" = ${sourceOccurrenceIdentityKind.enum.provider} AND "reviewState" = ${sourceOccurrenceReviewState.enum.ready}) = 1
           AND count(DISTINCT "amountMinor") = 1
      )
      SELECT DISTINCT "legacyId", "legacyAcceptedTransactionId", "providerId", "providerAcceptedTransactionId"
      FROM strict_pairs`,
  );
  const pairsByLegacy = groupBy(strictPairs, (row) => row.legacyId);
  const pairsByProvider = groupBy(strictPairs, (row) => row.providerId);
  const uniqueLegacyToProvider = new Map<
    string,
    { providerId: string; acceptedTransactionId: string | null }
  >();
  const uniqueProviderToLegacy = new Map<
    string,
    { legacyId: string; acceptedTransactionId: string | null }
  >();
  for (const pair of strictPairs) {
    if (
      (pairsByLegacy[pair.legacyId]?.length ?? 0) === 1 &&
      (pairsByProvider[pair.providerId]?.length ?? 0) === 1
    ) {
      uniqueLegacyToProvider.set(pair.legacyId, {
        providerId: pair.providerId,
        acceptedTransactionId: pair.providerAcceptedTransactionId,
      });
      uniqueProviderToLegacy.set(pair.providerId, {
        legacyId: pair.legacyId,
        acceptedTransactionId: pair.legacyAcceptedTransactionId,
      });
    }
  }
  const partnerWatchByScope = new Map<string, string[]>();
  for (const { key, input } of unbookedReady) {
    if (isNonProviderKind(input.occurrence?.identityKind)) {
      const match = uniqueLegacyToProvider.get(key);
      if (match) partnerWatchByScope.set(key, [match.providerId]);
    } else if (
      input.occurrence?.identityKind ===
      sourceOccurrenceIdentityKind.enum.provider
    ) {
      const match = uniqueProviderToLegacy.get(key);
      if (match) partnerWatchByScope.set(key, [match.legacyId]);
    }
  }
  const watchedPartners = uniq([...partnerWatchByScope.values()].flat());
  const partnerKeys = watchedPartners.length
    ? await reads.selectEach(
        recordKey,
        new Map(
          [...partnerWatchByScope].map(([key, ids]) => [
            key,
            ids.map((id) => scopeOwnerKey({ kind: "bankEvent", key: id })),
          ]),
        ),
        sql`${recordKey.scopeKind}='bankEvent' AND ${recordKey.entity}=${"financialTransaction"} AND ${recordKey.scopeKey}=ANY(${textArrayParam(watchedPartners)}) AND ${activeRecordKeySql()}`,
      )
    : [];
  const partnerBookedByScope = groupBy(partnerKeys, (row) => row.scopeKey);
  for (const { key, input } of unbookedReady) {
    if (isNonProviderKind(input.occurrence?.identityKind)) {
      const match = uniqueLegacyToProvider.get(key);
      if (match)
        input.legacyProviderPeers.push({
          occurrenceId: match.providerId,
          transactionId:
            match.acceptedTransactionId ??
            partnerBookedByScope[match.providerId]?.[0]?.entityId ??
            null,
        });
    } else if (
      input.occurrence?.identityKind ===
      sourceOccurrenceIdentityKind.enum.provider
    ) {
      const match = uniqueProviderToLegacy.get(key);
      if (match)
        input.providerLegacyPeers.push({
          occurrenceId: match.legacyId,
          transactionId:
            match.acceptedTransactionId ??
            partnerBookedByScope[match.legacyId]?.[0]?.entityId ??
            null,
        });
    }
    for (const peer of input.peers) {
      if (isNonProviderKind(peer.owner.identityKind)) {
        const match = uniqueLegacyToProvider.get(peer.owner.id);
        if (match) peer.deferredToProviderId = match.providerId;
      }
    }
  }
}

function independentBankHeads(
  left: typeof sourceTransactionRecord.$inferSelect | undefined,
  right: typeof sourceTransactionRecord.$inferSelect | undefined,
) {
  return (
    !!left &&
    !!right &&
    !left.deletedAt &&
    !right.deletedAt &&
    left.providerStatus !== "pending" &&
    right.providerStatus !== "pending"
  );
}

type BankInput = {
  key: string;
  occurrence: typeof sourceOccurrence.$inferSelect | null;
  observations: (typeof sourceTransactionRecord.$inferSelect)[];
  manual: typeof manualEntry.$inferSelect | null;
  accounts: Account[];
  aliasAccounts: Account[];
  choices: Pick<Account, "id" | "shortcode" | "name">[];
  peerAccounts: Map<string, Account[]>;
  transferAliases: Map<string, string[]>;
  candidates: (typeof financialTransaction.$inferSelect)[];
  acceptedCandidates: Set<string>;
  sameSourceTargets: Set<string>;
  independentSourceTargets: Set<string>;
  /** Candidates a statement occurrence other than this one attaches. */
  statementTargets: Set<string>;
  historicalTargets: Set<string>;
  legacyProviderPeers: { occurrenceId: string; transactionId: string | null }[];
  providerLegacyPeers: { occurrenceId: string; transactionId: string | null }[];
  pendingAcceptances: ReadonlySet<string>;
  peers: {
    inBatch: boolean;
    owner: typeof sourceOccurrence.$inferSelect;
    observation: typeof sourceTransactionRecord.$inferSelect;
    transactionId: string | null;
    deferredToProviderId: string | null;
  }[];
  history: { id: string; kind: string | null }[];
  accepted: typeof financialTransaction.$inferSelect | null;
  dateKind: (typeof transactionImport.$inferSelect)["dateKind"];
  /** Another bank event attaches, or another live occurrence accepts, this scope's transaction. */
  shared: boolean;
};

/**
 * The live roster with the source aliases the alias index read for this row:
 * the matcher applies its alias rules, provider-account conflicts included,
 * to exactly the aliases the scope depends on.
 */
const withReadAliases = (
  accounts: readonly Account[],
  aliasAccounts: readonly (typeof financialAccount.$inferSelect)[],
) =>
  accounts.map((account) => ({
    ...account,
    sourceAliases:
      aliasAccounts.find((candidate) => candidate.id === account.id)
        ?.sourceAliases ?? [],
  }));

const statementRow = (
  observation: Pick<
    typeof sourceTransactionRecord.$inferSelect,
    | "source"
    | "accountDescriptor"
    | "providerAccountId"
    | "statementDate"
    | "providerData"
  >,
) => ({
  source: observation.source,
  descriptor: observation.accountDescriptor,
  providerAccountId: statementProviderAccountId(
    observation.source,
    observation.providerAccountId,
    observation.providerData,
  ),
  date: observation.statementDate,
});

const observationAliasKey = (row: ReturnType<typeof statementRow>) =>
  standingFactKey("statementAccountAlias", row);

async function matchingAccounts(
  scoped: ScopeReads,
  current: ReturnType<typeof statementRow> | null,
) {
  const lastFour = current && descriptorLast4(current.descriptor);
  const [aliases, cards] = await Promise.all([
    scoped.lookup(
      financialAccount,
      accountAliases,
      current ? [observationAliasKey(current) ?? []].flat() : [],
    ),
    scoped.lookup(financialAccount, statementCards, lastFour ? [lastFour] : []),
  ]);
  return { aliases, cards };
}

async function accountInputs(
  scoped: ScopeReads,
  ids: readonly string[],
): Promise<Account[]> {
  const rows = await scoped.lookup(
    financialAccount,
    accountCore,
    uniq([...ids]),
  );
  const [providers, parties] = await Promise.all([
    scoped.rows(
      vendor,
      rows.flatMap((row) =>
        row.providerVendorId ? [row.providerVendorId] : [],
      ),
    ),
    scoped.rows(
      ledgerParty,
      rows.flatMap((row) => (row.ledgerPartyId ? [row.ledgerPartyId] : [])),
    ),
  ]);
  return rows.map((row) => {
    const provider = providers.get(row.providerVendorId ?? "");
    const issuer = provider && !provider.deletedAt ? provider : null;
    return {
      ...row,
      ledgerParty: row.ledgerPartyId
        ? (parties.get(row.ledgerPartyId) ?? null)
        : null,
      vendorName: row.identity.kind === "loan" ? (issuer?.name ?? null) : null,
      vendorAliases:
        row.identity.kind === "loan" ? (issuer?.aliases ?? null) : null,
      institutions: issuer ? [issuer.name, ...issuer.aliases] : [],
    };
  });
}

/** A member's decisions on the record's own fields still apply during a gap. */
const retained = (c: Pure) => {
  for (const key of c.existing(bankTransactionWrites)) {
    const id = c.recordId(bankTransactionWrites, key);
    const decided = id
      ? [...c.assignments(recordSubject("financialTransaction", id))].filter(
          ([field]) => bankTransactionWrites.columns.includes(field),
        )
      : [];
    if (key.startsWith("accepted:") || !decided.length) {
      c.retire(bankTransactionWrites, key, "keep");
      continue;
    }
    const values: Parameters<Pure["record"]>[2] = {};
    const provenance: Record<string, string> = {};
    for (const [field, decision] of decided) {
      const value = decision.kind === "none" ? null : decision.value;
      values[field] =
        typeof value === "string" && field === "accountId"
          ? c.reference("financialAccount", value)
          : typeof value === "string" && field === "spendingCategoryId"
            ? c.reference("spendingCategory", value)
            : typeof value === "string" && field === "amount"
              ? BigInt(value)
              : value;
      provenance[field] = decision.id;
    }
    c.record(bankTransactionWrites, key, values, { provenance });
  }
  return c.done();
};

/**
 * The kinds a reviewer can record a disputed statement charge as: the decided
 * kind and the votes first, then every other kind the schema accepts at this
 * sign. Each sets the bank subject's `kind`, which the scope reads before it
 * counts votes, so choosing one settles the review.
 */
function statementKindActions(
  subject: string,
  /** Cubby convention: positive is money out of the account. */
  amountMinor: bigint,
  proposed: readonly (string | null)[],
): KernelGapAction[] {
  const sign = amountMinor > 0n ? 1 : amountMinor < 0n ? -1 : 0;
  return uniq([...proposed, ...financialTransactionKind.options])
    .filter(
      (kind): kind is FinancialTransactionKind =>
        financialTransactionKind.safeParse(kind).success,
    )
    .filter(
      (kind) =>
        !financialTransactionSettlementViolation({
          linked: false,
          kind,
          amount: sign,
        }),
    )
    .map((kind) => ({
      channel: "assignment",
      kind: "set",
      subject,
      field: "kind",
      value: kind,
      label: `Record as ${kind.replaceAll("_", " ")}`,
    }));
}

export function createBankEvent(
  {
    statementKindAsk,
    counterpartyAsk,
    historyAsk,
    historyInput,
    historyAnswer,
    choiceRequest,
    choiceAnswer,
  }: typeof statementAsks,
  notices: BankPaymentNotices,
) {
  // oxlint-disable-next-line complexity -- movement, kind voting and counterparty checks must agree before booking.
  function deriveBankValues({
    input,
    observation,
    manual,
    resolved,
    kindAssigned,
    dateAssigned,
    bulk,
    fill,
    retainedDates,
    c,
  }: {
    input: BankInput;
    observation: typeof sourceTransactionRecord.$inferSelect | undefined;
    manual: FinancialTransactionCreateInput | null;
    resolved: Account;
    kindAssigned: boolean;
    dateAssigned: boolean;
    bulk: boolean;
    /** No transaction of this scope exists yet, so answers only fill new values. */
    fill: boolean;
    retainedDates: Pick<
      typeof financialTransaction.$inferSelect,
      "transactionDate" | "postedDate"
    >;
    c: Pure;
  }) {
    const movement = observation
      ? statementEffectiveMovement({
          providerAmountMinor: observation.providerAmount,
          description: observation.rawDescription,
          merchant: observation.merchant,
          sourceCategory: observation.sourceCategory,
          loan: statementLoanInput(
            {
              source: observation.source,
              account: observation.accountDescriptor,
              providerAccountId: statementProviderAccountId(
                observation.source,
                observation.providerAccountId,
                observation.providerData,
              ),
            },
            resolved,
            input.aliasAccounts,
            input.observations,
          ),
        })
      : null;
    if (movement?.reviewReason) {
      if (bulk)
        c.gap.evidence(movement.reviewReason, "agent", {
          cause: "bankEvent.review-reason",
        });
      else
        c.gap.agent(movement.reviewReason, {
          cause: "bankEvent.review-reason",
        });
      return null;
    }
    const amount =
      movement?.effectiveAmountMinor ?? moneyToMinor(manual!.amount);
    const { dateKind } = input;
    const day = observation?.statementDate;
    // Untyped days keep a single legacy ledger date. Known days establish only
    // their own field; later statements cannot erase the other day's evidence.
    const untypedWithRecordedDate =
      observation &&
      dateKind === "unknown" &&
      (retainedDates.transactionDate !== null ||
        retainedDates.postedDate !== null);
    const matchesRetainedDay =
      day === retainedDates.transactionDate || day === retainedDates.postedDate;
    const untypedDateRevision =
      untypedWithRecordedDate &&
      !matchesRetainedDay &&
      !dateAssigned &&
      input.observations.some(
        (prior) =>
          prior.createdAt < observation.createdAt &&
          (prior.statementDate === retainedDates.transactionDate ||
            prior.statementDate === retainedDates.postedDate),
      );
    if (untypedDateRevision)
      c.gap.evidence(
        "Whether the revised statement day is a transaction or posting date",
        "agent",
        {
          cause:
            "bankEvent.whether-revised-statement-day-transaction-posting-date",
        },
      );
    const transactionDate =
      dateKind === "posted" || untypedWithRecordedDate
        ? retainedDates.transactionDate
        : (day ?? null);
    const postedDate =
      dateKind === "posted" ? (day ?? null) : retainedDates.postedDate;
    const accepted = input.accepted;
    const values = {
      accountId: resolved.id,
      amount,
      kind: manual?.kind ?? "other",
      status:
        manual?.status ??
        observation?.providerStatus ??
        accepted?.status ??
        "observed",
      transactionDate: manual ? manual.transactionDate : transactionDate,
      postedDate: manual ? manual.postedDate : postedDate,
      merchant: manual?.merchant ?? observation?.merchant ?? null,
      rawDescription:
        manual?.rawDescription ?? observation?.rawDescription ?? null,
      sourceCategory:
        manual?.sourceCategory ?? observation?.sourceCategory ?? null,
      notes: manual?.notes ?? null,
      spendingCategoryId: null,
      itemizationExpectation: manual?.itemizationExpectation ?? null,
    };
    const matchesAcceptedDay =
      dateKind === "posted"
        ? accepted?.postedDate === day
        : accepted?.transactionDate === day ||
          (dateKind === "unknown" &&
            (accepted?.postedDate === day || dateAssigned));
    if (
      accepted &&
      observation &&
      !accepted.deletedAt &&
      accepted.accountId === resolved.id &&
      accepted.amount === amount &&
      matchesAcceptedDay &&
      accepted.status === values.status &&
      accepted.merchant === observation.merchant &&
      accepted.rawDescription === observation.rawDescription &&
      accepted.sourceCategory === observation.sourceCategory
    )
      return {
        ...values,
        kind: accepted.kind,
        transactionDate: accepted.transactionDate,
        postedDate: accepted.postedDate,
        notes: accepted.notes,
        spendingCategoryId: accepted.spendingCategoryId,
        itemizationExpectation: accepted.itemizationExpectation,
      };
    const rule = observation
      ? statementTransactionKind({
          amountMinor: amount,
          sourceCategory: observation.sourceCategory,
          rawDescription: observation.rawDescription,
          accountKind: resolved.identity.kind,
        })
      : null;
    let kind = manual?.kind ?? rule?.kind ?? "other";
    if (observation && !kindAssigned) {
      const question = {
        descriptor: observation.rawDescription,
        merchant: observation.merchant,
        category: observation.sourceCategory,
        date: observation.statementDate,
        amount: minorToMoney(amount),
        status: observation.providerStatus,
        accountKind: resolved.identity.kind,
      };
      const votes = () => {
        const answer = c.answer(
          statementKindAsk,
          choiceRequest(
            STATEMENT_TRANSACTION_KIND_FEATURE,
            JSON.stringify(question),
          ),
          { fill, request: !bulk },
        );
        const counterparty = c.answer(
          counterpartyAsk,
          choiceRequest(
            STATEMENT_COUNTERPARTY_FEATURE,
            JSON.stringify(question),
          ),
          { fill, request: !bulk },
        );
        if (answer.status === "missing" || counterparty.status === "missing") {
          if (bulk) {
            // Only the routine Pass may file and send this funded Ask.
            const answer = c.answer(
              historyAsk,
              historyInput(observation, resolved.identity.kind, amount),
              { request: false },
            );
            return answer.status === "answered"
              ? historyAnswer(answer.output)
              : null;
          }
          return null;
        }
        return {
          kind: choiceAnswer(
            answer.output,
            STATEMENT_TRANSACTION_KIND_FEATURE.choices,
          ),
          counterparty: choiceAnswer(
            counterparty.output,
            STATEMENT_COUNTERPARTY_FEATURE.choices,
          ),
        };
      };
      const result = votes();
      if (!result) return null;
      const { kind: label, counterparty: party } = result;
      if (bulk && (!label || !party || party === "insufficient_evidence")) {
        c.gap.evidence(
          "Statement evidence supporting the kind and counterparty",
          "agent",
          {
            cause: "bankEvent.statement-evidence-supporting-kind-counterparty",
          },
        );
        return null;
      }
      const resolvedHistory = input.history.flatMap((row) => {
        const id =
          c.reference("financialTransaction", row.id) ??
          c.reference(
            "financialTransaction",
            recordIdentity(
              { kind: "bankEvent", key: `manual:${row.id}` },
              bankTransactionWrites.name,
              "transaction",
            ),
          );
        return id ? [{ ...row, id }] : [];
      });
      const history = resolvedHistory
        .filter((row) => row.id !== input.occurrence?.acceptedTransactionId)
        .map(
          (row) =>
            c.decision(
              "assignment",
              recordSubject("financialTransaction", row.id),
              "kind",
            )?.value ?? row.kind,
        )
        .filter((value) => financialTransactionKind.safeParse(value).success);
      const historyKinds = [...new Set(history)];
      const businessHistory = resolvedHistory.some((row) => {
        const advice = c.decision(
          "assignment",
          `purchaseEvent:${row.id}`,
          "advice",
        )?.value;
        return (
          advice &&
          typeof advice === "object" &&
          !Array.isArray(advice) &&
          advice.counterparty === "business"
        );
      });
      const own = input.accounts.map((account) => ({
        id: account.id,
        kind: account.identity.kind,
        names: [
          account.name,
          account.vendorName ?? "",
          ...(account.vendorAliases ?? []),
          ...(input.transferAliases.get(account.id) ?? []),
        ],
        ledgerPartyId: account.ledgerPartyId,
      }));
      const transfer = ownAccountNamed(
        `${observation.rawDescription ?? ""} ${observation.merchant ?? ""}`,
        own.find((row) => row.id === resolved.id)!,
        own,
      );
      const decision = decideStatementKind({
        amountMinor: amount,
        votes: {
          rule: rule?.kindSource === "rule" ? rule.kind : null,
          label: financialTransactionKind.safeParse(label).success
            ? financialTransactionKind.parse(label)
            : null,
          history:
            historyKinds.length > 1
              ? "mixed"
              : historyKinds.length
                ? financialTransactionKind.parse(historyKinds[0])
                : null,
        },
        counterparty: {
          label: party === "person" || party === "business" ? party : null,
          history: businessHistory ? "business" : null,
          storedValue: resolved.identity.kind === "stored_value",
        },
        transfer,
        descriptor: observation,
      });
      kind = decision.kind;
      if (
        !label ||
        !kindAgreed(
          {
            ...decision,
            rawDescription: observation.rawDescription,
            merchant: observation.merchant,
          },
          transfer,
        )
      ) {
        if (bulk)
          c.gap.evidence(
            "Statement evidence supporting the classification votes",
            "agent",
            {
              cause:
                "bankEvent.statement-evidence-supporting-classification-votes",
            },
          );
        else
          c.gap.agent(
            `the statement transaction kind (${kind}); the votes and counterparty require review`,
            {
              cause:
                "bankEvent.statement-transaction-kind-votes-counterparty-require",
              actions: statementKindActions(`bank:${input.key}`, amount, [
                decision.kind,
                decision.votes.rule,
                decision.votes.label,
                decision.votes.history,
              ]),
            },
          );
        return null;
      }
    }
    values.kind = kind;
    return values;
  }

  const bankEvent = defineReconciler<BankInput | BankProblem>({
    scope: "bankEvent",
    lane: "money",
    version: 15,
    causes: {
      "kernel.held-baseline": 3,
      "bankEvent.whether-statement-charge-existing-transaction-same-dis": 2,
      "bankEvent.statement-transaction-kind-votes-counterparty-require": 2,
    },
    discover: discoverBankProblems,
    dependents: bankEventDependents(notices),
    discoversFrom: [financialEvidenceAlias],
    drift: {
      // A reviewed acceptance over an empty baseline records the member's
      // acceptance of the bank event before it re-derives.
      firstBooking: {
        applies: ({ storedBindings }) =>
          storedBindings.some(
            (binding) =>
              binding.basis === "baseline" &&
              binding.eventKey.startsWith("baseline:empty:"),
          ),
        authority: ({ key }) => ({ subject: `bank:${key}`, field: "accept" }),
      },
      keyedMatch: keyedHistoricalAttachment,
    },
    reads: [
      source.evidence(occurrenceEvidence),
      source.evidence(statementEvidence),
      source.table(transactionImport, ["dateKind"]),
      source.evidence(manualTransactionEvidence),
      source.table(manualEntry, ["entity", "payload"], [manualHistory]),
      source.table(
        financialTransaction,
        [
          "accountId",
          "amount",
          "kind",
          "merchant",
          "rawDescription",
          "sourceCategory",
          "status",
          "transactionDate",
          "postedDate",
          "deletedAt",
        ],
        [transactionCandidates],
        [
          "notes",
          "spendingCategoryId",
          "itemizationExpectation",
          "ledgerTransferId",
        ],
      ),
      source.table(
        sourceOccurrence,
        [
          "currentObservationId",
          "accountId",
          "reviewState",
          "disposition",
          "withdrawnAt",
          "acceptedTransactionId",
          "supersededByOccurrenceId",
          "identityKind",
          "identityScope",
          "providerIdentity",
          "physicalImportId",
          "physicalPosition",
          "replacementObservationId",
        ],
        [acceptedOccurrences],
      ),
      source.table(
        financialAccount,
        [...accountCoreColumns, "sourceAliases"],
        [
          accountAliases,
          accountCore,
          statementCards,
          transferNames,
          ...notices.accountIndexes,
        ],
      ),
      source.table(sourceTransactionRecord, [], [observationAmounts]),
      source.table(ledgerParty, ["kind", "userId", "deletedAt"]),
      source.table(ledgerTransfer, ["deletedAt"]),
      source.table(
        decision,
        ["subject", "channel", "kind", "value"],
        undefined,
        ["at"],
      ),
      source.table(
        vendor,
        [
          "name",
          "aliases",
          "website",
          "orderEmailSenders",
          "orderEmailSenderPolicies",
          "deletedAt",
        ],
        notices.vendorIndexes,
      ),
      source.table(email, [
        "checksum",
        "sender",
        "status",
        "runId",
        "orderMailId",
        "ledgerPartyId",
        "contentClearedAt",
        "deletedAt",
      ]),
      source.table(recordKey, ["scopeKind", "scopeKey", "entity", "entityId"]),
    ],
    writes: [bankTransactionWrites],
    asks: [statementKindAsk, counterpartyAsk, historyAsk],
    async load(reads, scopeKeys) {
      const keys = scopeKeys.filter((key) => !isBankProblemScope(key));
      const problems = await loadBankProblemScopes(
        reads,
        scopeKeys.filter(isBankProblemScope),
        notices,
      );
      if (!keys.length) return problems;
      const loadedSubjects = keys.map((key) => `bank:${key}`);
      const [choices, owned, selections] = await Promise.all([
        // Choice labels are presentation. The answer handler rechecks live targets.
        reads.select(
          financialAccount,
          ["presentation:account-choices"],
          notDeleted(financialAccount),
        ),
        reads.selectEach(
          recordKey,
          new Map(
            keys.map((key) => [
              key,
              [scopeOwnerKey({ kind: "bankEvent", key })],
            ]),
          ),
          sql`${recordKey.scopeKind}='bankEvent' AND ${recordKey.entity}=${"financialTransaction"} AND ${recordKey.scopeKey}=ANY(${textArrayParam(keys)})`,
        ),
        // Selections change one bank subject. Their Pass advances that scope explicitly.
        reads.selectEach(
          decision,
          new Map(
            keys.map((key, index) => [
              key,
              [decisionKey(loadedSubjects[index]!)],
            ]),
          ),
          sql`${decision.subject}=ANY(${textArrayParam(loadedSubjects)})
          AND ${decision.channel}=${"assignment"} AND ${decision.slot}=${"accept"} AND ${decision.value} ? 'selection'
          AND (EXISTS (SELECT 1 FROM "StatementHistorySelection" s
            WHERE s.selection = CASE WHEN pg_input_is_valid(${decision.value}->>'selection', 'uuid') THEN (${decision.value}->>'selection')::uuid END
            AND ((s.cursor->'failed') ? substr(${decision.subject},6) OR
            ((s."doneAt" IS NULL OR s.cursor ? 'stoppedError')
            AND s.cursor->>'active' IS DISTINCT FROM substr(${decision.subject},6)
            AND substr(${decision.subject},6)>coalesce(s.cursor->>'drained',''))))
          OR EXISTS (SELECT 1 FROM "SourceOccurrence" o WHERE ${notDeleted("o")} AND 'bank:' || o.id=${decision.subject}
            AND (o.disposition<>${"open"} OR o."replacementObservationId" IS NOT NULL OR
              ${sourceOccurrenceHasUnresolvedHistory(sql`o.id`, sql`o."acceptedTransactionId"`)})))`,
        ),
      ]);
      const ownByScope = new Map(
        owned.map((row) => [row.scopeKey, row.entityId]),
      );
      const subjects = new Map(
        keys.map((key) => {
          const own = ownByScope.get(key);
          return [
            key,
            [
              `bank:${key}`,
              ...(!key.startsWith("manual:")
                ? [recordSubject("sourceOccurrence", key)]
                : []),
              ...(own ? [recordSubject("financialTransaction", own)] : []),
            ],
          ];
        }),
      );
      const choicesBySubject = groupBy(
        await reads.selectEach(
          decision,
          new Map(
            [...subjects].map(([key, subjects]) => [
              key,
              subjects.map(decisionKey),
            ]),
          ),
          sql`${decision.subject} = ANY(${textArrayParam([...subjects.values()].flat())})
            AND ${decision.channel} = ${"assignment"} AND ${decision.slot} IN (${"accountId"}, ${"accept"})`,
        ),
        (choice) => choice.subject,
      );
      const ownIds = [...new Set(ownByScope.values())];
      const [sharing, accepting] = ownIds.length
        ? await Promise.all([
            reads.select(
              recordKey,
              ownIds.map((id) => `record:financialTransaction:${id}`),
              sql`${recordKey.scopeKind}='bankEvent' AND ${recordKey.entity}=${"financialTransaction"} AND ${recordKey.entityId}=ANY(${textArrayParam(ownIds)}::uuid[]) AND ${activeRecordKeySql()}`,
            ),
            reads.lookup(sourceOccurrence, acceptedOccurrences, ownIds),
          ])
        : [[], []];
      const loaded = await Promise.all(
        keys.map(async (key) => {
          const scoped = reads.for(key);
          const occurrence = key.startsWith("manual:")
            ? null
            : ((await scoped.rows(sourceOccurrence, [key])).get(key) ?? null);
          const manualId = key.startsWith("manual:")
            ? key.slice(7)
            : occurrence?.acceptedTransactionId;
          const [observations, manuals] = await Promise.all([
            scoped.facts(
              statementEvidence,
              occurrence ? [`occurrence:${occurrence.id}`] : [],
            ),
            scoped.facts(
              manualTransactionEvidence,
              manualId ? [`manual:${manualId}`] : [],
            ),
          ]);
          const observationsForScope =
            observations.get(`occurrence:${key}`) ?? [];
          const current = observationsForScope.find(
            (row) => row.id === occurrence?.currentObservationId,
          );
          const batch = current
            ? (await scoped.rows(transactionImport, [current.batchId])).get(
                current.batchId,
              )
            : null;
          if (!key.startsWith("manual:")) {
            const acceptedSource = occurrence
              ? [
                  occurrence.accountId,
                  occurrence.reviewState,
                  occurrence.disposition,
                  occurrence.withdrawnAt?.toISOString() ?? null,
                  occurrence.acceptedTransactionId,
                  occurrence.supersededByOccurrenceId,
                  occurrence.identityKind,
                  occurrence.identityScope,
                  occurrence.providerIdentity,
                  occurrence.physicalImportId,
                  occurrence.physicalPosition,
                  occurrence.replacementObservationId,
                  current ? statementEvidence.content!(current) : null,
                  batch?.dateKind ?? "unknown",
                ]
              : null;
            scoped.acceptedContent(
              rowKey("SourceOccurrence", key),
              1,
              acceptedSource,
            );
          }
          const description = current
            ? `${current.rawDescription} ${current.merchant ?? ""}`
            : "";
          const own = ownByScope.get(key);
          const acceptedId = occurrence?.acceptedTransactionId;
          const unaccepted = !own && !acceptedId;
          const [{ aliases, cards }, transferAccounts] = await Promise.all([
            matchingAccounts(
              scoped,
              current && unaccepted ? statementRow(current) : null,
            ),
            scoped.lookup(
              financialAccount,
              transferNames,
              unaccepted ? ownAccountNameCandidates(description) : [],
            ),
          ]);
          const dates = current
            ? Array.from({ length: POSTING_WINDOW_DAYS * 2 + 1 }, (_, index) =>
                shiftPlainDate(
                  current.statementDate,
                  index - POSTING_WINDOW_DAYS,
                ),
              )
            : [];
          // The lookup spans accounts; later reads key only live-account rows.
          const candidates =
            current && unaccepted
              ? await scoped.lookup(
                  financialTransaction,
                  transactionCandidates,
                  dates.map((date) =>
                    amountDayValue(current.providerAmount, date),
                  ),
                )
              : [];
          const past = current?.merchant
            ? await scoped.lookup(manualEntry, manualHistory, [
                statementMerchantKey(current.merchant),
              ])
            : [];
          const stored = await scoped.rows(
            financialTransaction,
            uniq([own, acceptedId].filter((id) => typeof id === "string")),
          );
          const assignments = (subjects.get(key) ?? []).flatMap(
            (subject) => choicesBySubject[subject] ?? [],
          );
          const manual = manuals.get(`manual:${manualId}`)?.[0] ?? null;
          const accountHint = (payload: unknown) =>
            payload &&
            typeof payload === "object" &&
            "accountId" in payload &&
            typeof payload.accountId === "string"
              ? [payload.accountId]
              : [];
          const accounts = await accountInputs(scoped, [
            ...[...aliases, ...cards, ...transferAccounts].map(
              (account) => account.id,
            ),
            ...[...stored.values(), ...candidates].map((row) => row.accountId),
            ...assignments.flatMap((assignment) =>
              typeof assignment.value === "string"
                ? [assignment.value]
                : accountHint(assignment.value),
            ),
            ...(occurrence?.accountId ? [occurrence.accountId] : []),
            ...accountHint(manual?.payload),
            ...past.flatMap((row) => accountHint(row.payload)),
          ]);
          const liveAccounts = new Set(
            accounts.flatMap((row) => [row.id, row.shortcode]),
          );
          const history = past
            .filter((row) =>
              accountHint(row.payload).some((id) => liveAccounts.has(id)),
            )
            .flatMap((row) => {
              const saved = row.payload;
              return saved &&
                typeof saved === "object" &&
                !Array.isArray(saved) &&
                typeof saved.kind === "string"
                ? [{ id: row.id, kind: saved.kind }]
                : [];
            });
          const accepted = await scoped.lookup(
            sourceOccurrence,
            acceptedOccurrences,
            candidates.map((row) => row.id),
          );
          const postedHeads = await scoped.rows(
            sourceTransactionRecord,
            accepted.flatMap((row) =>
              row.currentObservationId ? [row.currentObservationId] : [],
            ),
          );
          const acceptedTransaction =
            acceptedId && (!own || own === acceptedId)
              ? (stored.get(acceptedId) ?? null)
              : own
                ? (stored.get(own) ?? null)
                : null;
          const peers: BankInput["peers"] = [];
          const legacyProviderPeers: BankInput["legacyProviderPeers"] = [];
          const providerLegacyPeers: BankInput["providerLegacyPeers"] = [];
          return [
            key,
            {
              key,
              occurrence,
              observations: observations.get(`occurrence:${key}`) ?? [],
              manual,
              accounts,
              aliasAccounts: accounts.flatMap((account) => {
                const aliasRow = aliases.find((row) => row.id === account.id);
                return aliasRow
                  ? [{ ...account, sourceAliases: aliasRow.sourceAliases }]
                  : [];
              }),
              choices,
              peerAccounts: new Map(),
              transferAliases: new Map(
                transferAccounts.map((account) => [
                  account.id,
                  account.sourceAliases.map((alias) => alias.alias),
                ]),
              ),
              history,
              accepted: acceptedTransaction,
              dateKind: batch?.dateKind ?? "unknown",
              shared:
                !!own &&
                (sharing.some(
                  (row) => row.entityId === own && row.scopeKey !== key,
                ) ||
                  accepting.some(
                    (row) =>
                      row.acceptedTransactionId === own &&
                      row.id !== key &&
                      !row.deletedAt &&
                      !row.withdrawnAt &&
                      !row.supersededByOccurrenceId,
                  )),
              candidates: candidates.filter((row) =>
                liveAccounts.has(row.accountId),
              ),
              pendingAcceptances: new Set(
                selections
                  .filter((d) => d.subject === `bank:${key}`)
                  .map((d) => d.id),
              ),
              sameSourceTargets: new Set(
                accepted
                  .filter(
                    (row) =>
                      row.source === occurrence?.source &&
                      !row.deletedAt &&
                      !row.withdrawnAt &&
                      !row.supersededByOccurrenceId,
                  )
                  .map((row) => String(row.acceptedTransactionId)),
              ),
              independentSourceTargets: new Set<string>(
                accepted.flatMap((row) => {
                  const other = row.currentObservationId
                    ? postedHeads.get(row.currentObservationId)
                    : undefined;
                  return occurrence &&
                    row.acceptedTransactionId &&
                    !row.deletedAt &&
                    !row.withdrawnAt &&
                    !row.supersededByOccurrenceId &&
                    !row.replacementObservationId &&
                    row.disposition === "open" &&
                    row.reviewState === "ready" &&
                    independentBankHeads(current, other) &&
                    independentBankOccurrences(occurrence, row)
                    ? [row.acceptedTransactionId]
                    : [];
                }),
              ),
              acceptedCandidates: new Set(
                accepted
                  .filter((row) => !row.deletedAt)
                  .map((row) => String(row.acceptedTransactionId)),
              ),
              statementTargets: new Set<string>(),
              historicalTargets: new Set<string>(),
              legacyProviderPeers,
              providerLegacyPeers,
              peers,
            },
          ] as const;
        }),
      );
      // Also inspect unbooked siblings so mixed-source copies and same-source
      // legacy/provider pairs serialize cleanly and never double-book.
      const unbooked = loaded.flatMap(([key, input]) => {
        const head = input.observations.find(
          (row) => row.id === input.occurrence?.currentObservationId,
        );
        return head &&
          !owned.some((row) => row.scopeKey === key) &&
          !input.occurrence?.acceptedTransactionId
          ? [{ key, input, head }]
          : [];
      });
      const targetsByScope = new Map(
        unbooked
          .filter(({ input }) => input.candidates.length > 0)
          .map(
            ({ key, input }) =>
              [key, input.candidates.map((row) => row.id)] as const,
          ),
      );
      const targetIds = uniq([...targetsByScope.values()].flat());
      const links = targetIds.length
        ? await reads.selectEach(
            recordKey,
            new Map(
              [...targetsByScope].map(([key, ids]) => [
                key,
                ids.map((id) => `record:financialTransaction:${id}`),
              ]),
            ),
            sql`${recordKey.scopeKind}='bankEvent' AND ${recordKey.entity}=${"financialTransaction"} AND ${recordKey.entityId}=ANY(${textArrayParam(targetIds)}::uuid[]) AND ${activeRecordKeySql()}`,
          )
        : [];
      const linksByTarget = groupBy(
        links.filter((link) => !link.scopeKey.startsWith("manual:")),
        (link) => link.entityId,
      );
      const peerSets = await Promise.all(
        unbooked.map(async ({ key, input, head }) => {
          const scoped = reads.for(key);
          const occurrenceLinks = input.candidates.flatMap(
            (row) => linksByTarget[row.id] ?? [],
          );
          const linked = await scoped.rows(
            sourceOccurrence,
            occurrenceLinks.map((link) => link.scopeKey),
          );
          const linkedHeads = await scoped.rows(
            sourceTransactionRecord,
            [...linked.values()].flatMap((row) =>
              row.currentObservationId ? [row.currentObservationId] : [],
            ),
          );
          for (const link of occurrenceLinks) {
            const row = linked.get(link.scopeKey);
            if (link.scopeKey !== key)
              input.statementTargets.add(link.entityId);
            if (
              row &&
              row.source === head.source &&
              !row.deletedAt &&
              !row.withdrawnAt &&
              !row.supersededByOccurrenceId
            )
              input.sameSourceTargets.add(link.entityId);
            const own = input.occurrence;
            if (
              own &&
              row &&
              !row.deletedAt &&
              !row.withdrawnAt &&
              !row.supersededByOccurrenceId &&
              !row.replacementObservationId &&
              row.disposition === "open" &&
              row.reviewState === "ready" &&
              independentBankHeads(
                head,
                row.currentObservationId
                  ? linkedHeads.get(row.currentObservationId)
                  : undefined,
              ) &&
              independentBankOccurrences(own, row)
            )
              input.independentSourceTargets.add(link.entityId);
          }
          const nearby = await scoped.lookup(
            sourceTransactionRecord,
            observationAmounts,
            Array.from({ length: POSTING_WINDOW_DAYS * 2 + 1 }, (_, i) =>
              amountDayValue(
                head.providerAmount,
                shiftPlainDate(head.statementDate, i - POSTING_WINDOW_DAYS),
              ),
            ),
          );
          const otherNearby = nearby.filter(
            (row) => row.occurrenceId !== key && !row.deletedAt,
          );
          if (
            !input.candidates.length &&
            !isNonProviderKind(input.occurrence?.identityKind) &&
            otherNearby.every(
              (row) =>
                row.source === head.source &&
                row.providerTransactionId !== null,
            )
          )
            return {
              key,
              input,
              owners: new Map<string, typeof sourceOccurrence.$inferSelect>(),
              others: [],
            };
          const owners = otherNearby.length
            ? await scoped.rows(
                sourceOccurrence,
                otherNearby.map((row) => row.occurrenceId),
              )
            : new Map<string, typeof sourceOccurrence.$inferSelect>();
          const others = otherNearby.filter(
            (row) =>
              owners.get(row.occurrenceId)?.currentObservationId === row.id,
          );
          const hasCrossSource = others.some(
            (row) => owners.get(row.occurrenceId)?.source !== head.source,
          );
          const hasNonProvider =
            isNonProviderKind(input.occurrence?.identityKind) ||
            others.some((row) =>
              isNonProviderKind(owners.get(row.occurrenceId)?.identityKind),
            );
          if (!input.candidates.length && !hasCrossSource && !hasNonProvider)
            return { key, input, owners, others: [] };
          await Promise.all(
            others.map(async (row) => {
              const current = statementRow(row);
              const { aliases, cards } = await matchingAccounts(
                scoped,
                current,
              );
              const matched = await accountInputs(
                scoped,
                [...aliases, ...cards].map((account) => account.id),
              );
              input.peerAccounts.set(row.id, withReadAliases(matched, aliases));
            }),
          );
          return { key, input, owners, others };
        }),
      );
      const peersByScope = new Map(
        peerSets
          .filter(({ others }) => others.length > 0)
          .map(
            ({ key, others }) =>
              [key, others.map((row) => row.occurrenceId)] as const,
          ),
      );
      const allPeerIds = uniq([...peersByScope.values()].flat());
      const booked = allPeerIds.length
        ? await reads.selectEach(
            recordKey,
            new Map(
              [...peersByScope].map(([key, ids]) => [
                key,
                ids.map((id) => scopeOwnerKey({ kind: "bankEvent", key: id })),
              ]),
            ),
            sql`${recordKey.scopeKind}='bankEvent' AND ${recordKey.entity}=${"financialTransaction"} AND ${recordKey.scopeKey}=ANY(${textArrayParam(allPeerIds)}) AND ${activeRecordKeySql()}`,
          )
        : [];
      const bookedByScope = groupBy(booked, (row) => row.scopeKey);
      for (const { input, owners, others } of peerSets) {
        for (const row of others) {
          const owner = owners.get(row.occurrenceId)!;
          if (
            !owner.deletedAt &&
            !owner.withdrawnAt &&
            !owner.supersededByOccurrenceId &&
            owner.disposition !== "ignored"
          )
            input.peers.push({
              inBatch: keys.includes(owner.id),
              owner,
              observation: row,
              transactionId:
                owner.acceptedTransactionId ??
                bookedByScope[owner.id]?.[0]?.entityId ??
                null,
              deferredToProviderId: null,
            });
        }
      }
      const unbookedReady = unbooked.filter(
        ({ input }) =>
          input.occurrence?.reviewState === "ready" &&
          input.occurrence.disposition === "open" &&
          input.peers.length > 0 &&
          (isNonProviderKind(input.occurrence.identityKind) ||
            input.peers.some((p) => isNonProviderKind(p.owner.identityKind))),
      );
      if (unbookedReady.length) await loadStrictV1Pairs(reads, unbookedReady);
      const unbookedWithCandidates = unbooked.filter(
        ({ input }) =>
          input.candidates.length > 0 &&
          input.occurrence?.reviewState === "ready",
      );
      if (unbookedWithCandidates.length) {
        const scopeIds = unbookedWithCandidates.map(({ key }) => key);
        const historicalRows = await reads.prepareEach<{
          occurrenceId: string;
          transactionId: string;
        }>(
          new Map(
            unbookedWithCandidates.map(({ key, input }) => [
              key,
              [
                rowKey("SourceOccurrence", key),
                ...input.candidates.map((row) =>
                  rowKey("FinancialTransaction", row.id),
                ),
              ],
            ]),
          ),
          sql`
            WITH scope_obs AS (
              SELECT r."occurrenceId", r.id AS "observationId"
              FROM "SourceTransactionRecord" r
              WHERE r."occurrenceId" = ANY(${uuidArrayParam(scopeIds)})
                AND ${notDeleted("r")}
            ),
            evidence AS (
              SELECT a."occurrenceId", a.source, a.value
              FROM "FinancialEvidenceAlias" a
              WHERE a."occurrenceId" = ANY(${uuidArrayParam(scopeIds)})
                AND ${notDeleted("a")}
              UNION
              SELECT COALESCE(a."occurrenceId", s."occurrenceId") AS "occurrenceId", a.source, a.value
              FROM scope_obs s
              JOIN "FinancialEvidenceAlias" a ON a."observationId" = s."observationId"
              WHERE ${notDeleted("a")}
            )
            SELECT DISTINCT e."occurrenceId"::text AS "occurrenceId",
              b."historicalTransactionId"::text AS "transactionId"
            FROM evidence e
            JOIN "FinancialEvidenceAlias" b
              ON b.source = e.source
             AND b.value = e.value
             AND b.kind = ${"transaction_ref"}
             AND b."historicalTransactionId" IS NOT NULL
             AND ${notDeleted("b")}
            JOIN "FinancialTransaction" ft
              ON ft.id = b."historicalTransactionId"
             AND ${notDeleted("ft")}`,
        );
        const targetsByOccurrence = groupBy(
          historicalRows,
          (row) => row.occurrenceId,
        );
        for (const { key, input } of unbookedWithCandidates) {
          const targets = targetsByOccurrence[key] ?? [];
          if (targets.length === 1)
            input.historicalTargets.add(targets[0]!.transactionId);
        }
      }
      return new Map<string, BankInput | BankProblem>([...loaded, ...problems]);
    },
    // oxlint-disable-next-line complexity -- bank identity, evidence and assignment refusals form one atomic money plan.
    reconcile(input, c) {
      if ("bankProblem" in input) return declareBankProblem(input, c, notices);
      const owner = input.occurrence;
      const subject = `bank:${input.key}`;
      const [ownedKey] = c.existing(bankTransactionWrites);
      const legacyManualKey = input.key.startsWith("manual:")
        ? `legacy:${input.key.slice(7)}`
        : null;
      // The tombstoned legacy key still reserves this manual transaction.
      if (
        !ownedKey &&
        legacyManualKey &&
        c.recordId(bankTransactionWrites, legacyManualKey)
      )
        return retained(c);
      const naturalKey = ownedKey ?? "transaction";
      const existing = c.recordId(bankTransactionWrites, naturalKey);
      const record = existing
        ? recordSubject("financialTransaction", existing)
        : subject;
      if (
        c.decision("rejection", record)?.kind === "reject" ||
        c.decision("rejection", subject)?.kind === "reject"
      )
        return retained(c);
      if (
        owner &&
        (owner.deletedAt ||
          owner.withdrawnAt ||
          owner.supersededByOccurrenceId ||
          owner.disposition === "ignored")
      ) {
        // A confirmed withdrawal or supersession removes the transaction this
        // scope created, and with it its generated booking, unless another
        // bank event shares it or a member decision holds it.
        const decided =
          !!existing &&
          (c.assignments(record).size > 0 ||
            [...c.assignments(`purchaseEvent:${existing}`).keys()].some(
              (field) => field !== "book",
            ));
        if (
          existing &&
          naturalKey === "transaction" &&
          !owner.deletedAt &&
          owner.disposition !== "ignored" &&
          !input.shared &&
          !decided
        ) {
          c.retire(bankTransactionWrites, naturalKey, "remove");
          return c.done();
        }
        if (existing && !input.shared)
          c.gap.unsupported(
            "accepted transaction evidence is withdrawn or out of scope",
            {
              cause:
                "bankEvent.accepted-transaction-evidence-withdrawn-out-scope",
            },
          );
        return retained(c);
      }
      const observation = input.observations.find(
        (row) => row.id === owner?.currentObservationId,
      );
      const acceptance = c.decision("assignment", subject, "accept");
      const history = acceptance?.value;
      const bulk =
        !!history && typeof history === "object" && !Array.isArray(history);
      if (bulk && history.observationId !== observation?.id) {
        if (existing) c.disagree("The accepted statement observation changed.");
        else
          c.gap.evidence(STALE_STATEMENT_OBSERVATION, "cubby", {
            cause: "bankEvent.s-t-l-e-s-t-t-e-m-e-n-t-o-b-s-e-r-v-t-i-o-n",
            cohort: STALE_STATEMENT_ACCEPTANCE,
          });
        return retained(c);
      }
      if (owner && owner.reviewState !== "ready") {
        // The resolution is a sourceTransactionRecord write outside the
        // kernel decision channels, so the gap names it instead of offering
        // an action.
        c.gap.agent(sourceOccurrenceReview(owner, input.observations), {
          cause: "bankEvent.source-occurrence-identity-current-observation",
        });
        return retained(c);
      }
      if (
        !existing &&
        (owner?.identityKind === "legacy" ||
          owner?.identityKind === "positioned") &&
        !owner.acceptedTransactionId &&
        input.legacyProviderPeers.length === 1 &&
        !input.legacyProviderPeers[0]!.transactionId
      ) {
        c.gap.evidence(
          "The provider source occurrence's first booking",
          "cubby",
          {
            cause: "bankEvent.provider-source-occurrence-s-first-booking",
          },
        );
        return retained(c);
      }
      const assigned = (field: string) => {
        const decisions = [
          record,
          subject,
          ...(owner ? [recordSubject("sourceOccurrence", owner.id)] : []),
        ].flatMap((identity) => {
          const decision = c.decision("assignment", identity, field);
          return decision ? [decision] : [];
        });
        return (
          decisions.sort(
            (a, b) =>
              b.at.getTime() - a.at.getTime() || b.id.localeCompare(a.id),
          )[0] ?? null
        );
      };
      if (owner?.acceptedTransactionId && !existing) {
        const accepted = c.reference(
          "financialTransaction",
          owner.acceptedTransactionId,
        );
        if (!accepted) {
          c.gap.agent(
            "the accepted transaction identity cannot be resolved; retain the stored acceptance",
            {
              cause:
                "bankEvent.accepted-transaction-identity-cannot-resolved-retain-s",
            },
          );
          return retained(c);
        }
        const reviewed = c.decision(
          "assignment",
          subject,
          "transactionAttachment",
        );
        const choice = reviewed?.value;
        const target = input.accepted;
        const accountAssignment = assigned("accountId");
        const reviewedAccount = accountAssignment
          ? accountAssignment.kind === "set" &&
            typeof accountAssignment.value === "string"
            ? c.reference("financialAccount", accountAssignment.value)
            : null
          : owner.accountId;
        const authority =
          reviewed?.kind === "set" &&
          choice &&
          typeof choice === "object" &&
          !Array.isArray(choice) &&
          observation &&
          choice.observationId === observation.id &&
          choice.transactionId === accepted &&
          target?.id === accepted &&
          !target.deletedAt &&
          target.status !== "void" &&
          target.accountId === reviewedAccount &&
          target.amount === observation.amount
            ? reviewed.id
            : undefined;
        c.attach(
          bankTransactionWrites,
          `accepted:${accepted}`,
          accepted,
          authority ? { decision: authority } : undefined,
        );
        c.emit({ kind: "purchaseEvent", key: accepted });
        return c.done();
      }
      if (naturalKey.startsWith("accepted:")) {
        if (existing) c.emit({ kind: "purchaseEvent", key: existing });
        return retained(c);
      }
      const manual =
        input.manual && !input.occurrence
          ? financialTransactionCreateInput.parse(input.manual.payload)
          : null;
      const accountDecision = assigned("accountId");
      if (accountDecision?.kind === "none") {
        c.gap.evidence("a matching financial account", "cubby", {
          cause: "bankEvent.matching-financial-account",
        });
        return retained(c);
      }
      const decidedAccount =
        typeof accountDecision?.value === "string"
          ? c.reference("financialAccount", accountDecision.value)
          : null;
      if (accountDecision?.kind === "set" && !decidedAccount) {
        c.gap.evidence("a live financial account for the assignment", "cubby", {
          cause: "bankEvent.live-financial-account-assignment",
        });
        return retained(c);
      }
      const accepted = existing === input.accepted?.id ? input.accepted : null;
      // A standing alias routes a new occurrence. The accepted transaction owns
      // its Account until a decision on that record changes it.
      const match =
        observation && !accountDecision && !accepted
          ? matchStatementAccount(
              statementRow(observation),
              withReadAliases(input.accounts, input.aliasAccounts),
            )
          : null;
      const standing =
        match?.kind === "matched" && match.aliasKey
          ? {
              account: match.account,
              ref: standingFactRef("statementAccountAlias", match.aliasKey),
            }
          : null;
      const storedAccount = accepted
        ? input.accounts.find(
            (candidate) => candidate.id === accepted.accountId,
          )
        : undefined;
      const resolved =
        input.accounts.find((candidate) => candidate.id === decidedAccount) ??
        storedAccount ??
        standing?.account ??
        input.accounts.find(
          (candidate) => bulk && candidate.id === history.accountId,
        ) ??
        input.accounts.find((candidate) => candidate.id === owner?.accountId) ??
        input.accounts.find(
          (candidate) =>
            candidate.id ===
            (manual ? c.reference("financialAccount", manual.accountId) : null),
        ) ??
        (match?.kind === "matched" ? match.account : undefined);
      if (!existing && bulk && input.pendingAcceptances.has(acceptance!.id)) {
        c.gap.evidence("Routine admission for accepted bank history", "cubby", {
          cause: "bankEvent.routine-admission-accepted-bank-history",
        });
        return retained(c);
      }
      const stored = c.stored(bankTransactionWrites, naturalKey);
      const retainedDates = {
        transactionDate:
          typeof stored?.transactionDate === "string"
            ? stored.transactionDate
            : null,
        postedDate:
          typeof stored?.postedDate === "string" ? stored.postedDate : null,
      };
      const dateAssigned = ["transactionDate", "postedDate"].some((field) => {
        const choice = assigned(field);
        return choice?.kind === "set" || choice?.kind === "none";
      });
      const offered = match?.kind === "ambiguous" ? match.candidates : [];
      const accountGap = (inputName = "the financial account") => {
        const row = observation ? statementRow(observation) : null;
        const key = row ? observationAliasKey(row) : null;
        const choices = [
          ...offered,
          ...input.choices.filter(
            (account) =>
              !offered.some((candidate) => candidate.id === account.id),
          ),
        ];
        c.gap.choose(inputName, {
          cause: "bankEvent.input-name",
          holdKind: "identity_ambiguity",
          actions: choices.flatMap((account) => {
            const exact = {
              channel: "assignment" as const,
              kind: "set" as const,
              subject,
              field: "accountId",
              value: account.shortcode,
              label: key
                ? `Use ${account.name} for this record`
                : `Use ${account.name}`,
            };
            return key && observation && !accepted
              ? [
                  offerStandingFact(
                    "statementAccountAlias",
                    key,
                    account.shortcode,
                    { observationId: observation.id },
                    {
                      subject,
                      label: `Use ${account.name} for this source account`,
                    },
                  ),
                  ...(!row?.providerAccountId ? [exact] : []),
                ]
              : [exact];
          }),
        });
        return retained(c);
      };
      if (bulk && resolved?.id !== history.accountId) {
        if (existing)
          c.disagree(
            "The account of the accepted statement observation changed.",
          );
        else
          c.gap.evidence(STALE_STATEMENT_ACCOUNT, "cubby", {
            cause: "bankEvent.s-t-l-e-s-t-t-e-m-e-n-t-c-c-o-u-n-t",
            cohort: STALE_STATEMENT_ACCEPTANCE,
          });
        return retained(c);
      }
      if (!resolved || (accepted && !accountDecision && !storedAccount))
        return accountGap();
      if (!observation && !manual)
        return accountGap("the current source observation");
      const replay =
        accepted &&
        observation &&
        accepted.accountId === resolved.id &&
        !(c.evidenceChanged ?? observation.createdAt > accepted.createdAt);
      const values = replay
        ? pick(accepted, bankColumns)
        : deriveBankValues({
            input,
            observation,
            manual,
            resolved,
            kindAssigned: assigned("kind") !== null,
            dateAssigned,
            bulk,
            fill: !existing,
            retainedDates,
            c,
          });
      if (!values) return retained(c);
      if (manual && naturalKey === legacyManualKey) {
        Object.assign(values, {
          spendingCategoryId: stored?.spendingCategoryId ?? null,
        });
      }
      const provenance: Record<string, string> = standing
        ? { accountId: standing.ref }
        : {};
      for (const field of bankTransactionWrites.columns) {
        const decision = assigned(field);
        if (!decision) continue;
        let value = decision.kind === "none" ? null : decision.value;
        if (typeof value === "string" && field === "accountId")
          value = c.reference("financialAccount", value);
        if (typeof value === "string" && field === "spendingCategoryId")
          value = c.reference("spendingCategory", value);
        Object.assign(values, {
          [field]:
            field === "amount" && typeof value === "string"
              ? BigInt(value)
              : value,
        });
        provenance[field] = decision.id;
      }
      // A member's explicit acceptance covers every value of the transaction
      // it creates; it never authorizes later changes to an existing one.
      if (!existing && acceptance && (acceptance.value === true || bulk))
        for (const field of Object.keys(values))
          provenance[field] ??= acceptance.id;
      if (!existing && owner && !owner.acceptedTransactionId) {
        const date = values.transactionDate ?? values.postedDate;
        const candidates = input.candidates.filter(
          (row) =>
            !row.deletedAt &&
            row.accountId === resolved.id &&
            row.amount === values.amount &&
            date &&
            (row.transactionDate ?? row.postedDate) &&
            withinPostingDateWindow(
              date,
              (row.transactionDate ?? row.postedDate)!,
            ),
        );
        // Whether a peer's own account is this one; null while it is unresolved.
        const peerOnAccount = (
          peer: (typeof input.peers)[number],
        ): boolean | null => {
          const assigned = c.decision(
            "assignment",
            `bank:${peer.owner.id}`,
            "accountId",
          );
          if (assigned)
            return typeof assigned.value === "string"
              ? c.reference("financialAccount", assigned.value) === resolved.id
              : null;
          if (peer.owner.accountId) return peer.owner.accountId === resolved.id;
          const match = matchStatementAccount(
            statementRow(peer.observation),
            input.peerAccounts.get(peer.observation.id) ?? [],
          );
          return match.kind === "matched"
            ? match.account.id === resolved.id
            : null;
        };
        const peers = input.peers.filter(
          (peer) =>
            (!!peer.transactionId &&
              candidates.some(
                (candidate) => candidate.id === peer.transactionId,
              )) ||
            (peer.observation.providerAmount === observation?.providerAmount &&
              peerOnAccount(peer) !== false),
        );
        const selfAccepted = Boolean(
          acceptance && (acceptance.value === true || bulk),
        );
        const peerAccepted = (p: (typeof peers)[number]) =>
          Boolean(
            c.decision("assignment", `bank:${p.owner.id}`, "accept")?.value,
          );
        const peerRejected = (p: (typeof peers)[number]) =>
          c.decision("rejection", `bank:${p.owner.id}`)?.kind === "reject";
        const asCopy = (
          occurrence: typeof sourceOccurrence.$inferSelect,
          row: typeof sourceTransactionRecord.$inferSelect,
          accepted: boolean,
          transactionId: string | null,
        ): StatementCopy => ({
          occurrenceId: occurrence.id,
          source: occurrence.source,
          identityKind: occurrence.identityKind,
          accepted,
          statementDate: row.statementDate,
          providerAmount: row.providerAmount,
          rawDescription: row.rawDescription,
          merchant: row.merchant,
          transactionId,
        });
        // One export can record a charge again under a renamed account: each
        // unambiguous group books once, from its canonical copy.
        const renamedRows: RenamedCopy[] = peers
          .filter((p) => !peerRejected(p))
          .map((p) => ({
            ...asCopy(p.owner, p.observation, peerAccepted(p), p.transactionId),
            accountDescriptor: p.observation.accountDescriptor,
            bookable:
              p.owner.reviewState === "ready" &&
              p.owner.disposition === "open" &&
              !p.deferredToProviderId &&
              (peerOnAccount(p) === true ||
                candidates.some((row) => row.id === p.transactionId)),
          }));
        const selfRenamed: RenamedCopy | null =
          observation && owner.disposition === "open"
            ? {
                ...asCopy(owner, observation, selfAccepted, null),
                accountDescriptor: observation.accountDescriptor,
                // A legacy row paired with its provider row books there.
                bookable: !input.legacyProviderPeers.length,
              }
            : null;
        const renamedGroup = selfRenamed
          ? renamedAccountCopyGroup(selfRenamed, renamedRows)
          : null;
        const renamedTargets = uniq(
          (renamedGroup ?? []).flatMap((member) => member.transactionId ?? []),
        );
        const standIns = selfRenamed
          ? renamedCopyStandIns([selfRenamed, ...renamedRows])
          : new Set<string>();
        const activePeers = peers.filter(
          (p) => !p.deferredToProviderId && !standIns.has(p.owner.id),
        );
        // Overlapping exports record one charge once per source: the
        // unambiguous copies of this occurrence on this account, if any.
        const copyGroup =
          observation && owner.disposition === "open"
            ? crossSourceCopyGroup(
                asCopy(owner, observation, selfAccepted, null),
                activePeers
                  .filter(
                    (p) =>
                      p.owner.reviewState === "ready" &&
                      p.owner.disposition === "open" &&
                      p.observation.providerAmount ===
                        observation.providerAmount &&
                      !peerRejected(p) &&
                      peerOnAccount(p) === true,
                  )
                  .map((p) =>
                    asCopy(
                      p.owner,
                      p.observation,
                      peerAccepted(p),
                      p.transactionId,
                    ),
                  ),
              )
            : null;
        const copyTargets = uniq(
          (copyGroup ?? []).flatMap((member) =>
            member.transactionId ? [member.transactionId] : [],
          ),
        );
        const copyTarget = copyTargets.length === 1 ? copyTargets[0] : null;
        const perSourceValid = (list: typeof activePeers, targetId: string) => {
          const bySource = groupBy(list, (p) => p.owner.source);
          return Object.values(bySource).every((group) => {
            const unbookedInSource = group.filter((p) => !p.transactionId);
            if (unbookedInSource.length === 0)
              return group.every((p) => p.transactionId === targetId);
            return group.length === 1;
          });
        };
        // A unique occurrence per source on this account and one accepted
        // transaction prove the documented one-to-one copy. Equal money alone does not.
        const isCopy = (row: (typeof candidates)[number]) =>
          !input.sameSourceTargets.has(row.id) &&
          !!observation &&
          matchesCopyDateAndDescriptor(observation, row) &&
          (row.id === copyTarget ||
            (activePeers.some(
              (p) =>
                p.transactionId === row.id && p.owner.source !== owner.source,
            ) &&
              activePeers.every(
                (p) =>
                  p.owner.reviewState === "ready" &&
                  p.observation.providerAmount ===
                    observation?.providerAmount &&
                  (p.transactionId === null || p.transactionId === row.id) &&
                  p.owner.source !== owner.source,
              ) &&
              perSourceValid(activePeers, row.id)));
        // The one live transaction of this amount whose date and descriptor
        // match, when no statement occurrence holds it and no other charge of
        // this account could be its statement row: a manual or legacy entry.
        const exactTwin = (open: readonly (typeof candidates)[number][]) => {
          if (!observation) return null;
          const twins = candidates.filter(
            (row) =>
              row.status !== "void" && matchesExactTwin(observation, row),
          );
          const [twin] = twins;
          if (
            twins.length !== 1 ||
            !twin ||
            !open.includes(twin) ||
            input.acceptedCandidates.has(twin.id) ||
            input.statementTargets.has(twin.id) ||
            input.sameSourceTargets.has(twin.id) ||
            input.peers.some((p) => p.transactionId === twin.id)
          )
            return null;
          const copies = new Set(
            (copyGroup ?? []).map((member) => member.occurrenceId),
          );
          return activePeers.some(
            (p) =>
              !p.transactionId &&
              !copies.has(p.owner.id) &&
              p.observation.providerAmount === observation.providerAmount &&
              matchesExactTwin(p.observation, twin),
          )
            ? null
            : twin;
        };
        const isRenamedAccountReexport = (row: (typeof candidates)[number]) => {
          if (renamedTargets.length === 1 && renamedTargets[0] === row.id)
            return true;
          if (
            !observation ||
            (owner.identityKind !== "legacy" &&
              owner.identityKind !== "positioned") ||
            owner.reviewState !== "ready" ||
            owner.disposition !== "open"
          )
            return false;
          const ownNorm = canonicalDescriptor(observation.rawDescription ?? "");
          if (!ownNorm.length) return false;
          const sameDaySameSource = peers.filter(
            (p) =>
              p.owner.source === owner.source &&
              p.observation.statementDate === observation.statementDate &&
              p.observation.providerAmount === observation.providerAmount,
          );
          if (sameDaySameSource.length !== 1) return false;
          const [peer] = sameDaySameSource;
          return (
            !!peer &&
            peer.transactionId === row.id &&
            peer.owner.reviewState === "ready" &&
            peer.owner.disposition === "open" &&
            peer.observation.batchId !== observation.batchId &&
            peer.observation.accountDescriptor !==
              observation.accountDescriptor &&
            canonicalDescriptor(peer.observation.rawDescription ?? "") ===
              ownNorm
          );
        };
        const pairs = c.resolvePairs(subject, candidates, {
          other: (row) => recordSubject("financialTransaction", row.id),
          classify: (row) =>
            input.independentSourceTargets.has(row.id)
              ? { state: "excluded", basis: "independent-source" }
              : bulk ||
                  input.sameSourceTargets.has(row.id) ||
                  !input.acceptedCandidates.has(row.id) ||
                  peers.some(
                    (p) =>
                      p.transactionId === row.id &&
                      p.owner.source !== owner.source,
                  )
                ? { state: "open" }
                : { state: "excluded", basis: "accepted-elsewhere" },
          prove: (open) => {
            if (open.length === 1 && isCopy(open[0]!))
              return { row: open[0]!, proof: "one-to-one-copy" };
            const copied = open.find(
              (row) => row.id === copyTarget && isCopy(row),
            );
            if (copied) return { row: copied, proof: "one-to-one-copy" };
            const v1PartnerTxId =
              (owner.identityKind === "legacy" ||
                owner.identityKind === "positioned") &&
              input.legacyProviderPeers.length === 1
                ? input.legacyProviderPeers[0]!.transactionId
                : owner.identityKind === "provider" &&
                    input.providerLegacyPeers.length === 1
                  ? input.providerLegacyPeers[0]!.transactionId
                  : null;
            if (v1PartnerTxId) {
              const peerTarget = open.find((row) => row.id === v1PartnerTxId);
              if (peerTarget)
                return { row: peerTarget, proof: legacyProviderAttachmentRule };
            }
            const renamed = open.filter(isRenamedAccountReexport);
            if (
              renamed.length === 1 &&
              (open.length === 1 || renamedTargets.includes(renamed[0]!.id))
            )
              return { row: renamed[0]!, proof: renamedReexportAttachmentRule };
            const [historicalTargetId] = input.historicalTargets;
            if (
              input.historicalTargets.size === 1 &&
              historicalTargetId &&
              owner.reviewState === "ready" &&
              !input.sameSourceTargets.has(historicalTargetId)
            ) {
              const historical = open.find(
                (row) => row.id === historicalTargetId,
              );
              if (historical)
                return { row: historical, proof: historicalAttachmentRule };
            }
            const twin = exactTwin(open);
            return twin ? { row: twin, proof: exactTwinAttachmentRule } : null;
          },
        });
        if (pairs.kind === "same" || pairs.kind === "proven") {
          const attachDecision =
            pairs.kind === "same"
              ? pairs.decision.id
              : pairs.proof === "one-to-one-copy" ||
                  pairs.proof === exactTwinAttachmentRule
                ? acceptance?.id
                : undefined;
          c.attach(
            bankTransactionWrites,
            `accepted:${pairs.row.id}`,
            pairs.row.id,
            attachDecision ? { decision: attachDecision } : undefined,
          );
          for (const peer of input.providerLegacyPeers)
            if (!peer.transactionId)
              c.emit(
                { kind: "bankEvent", key: peer.occurrenceId },
                { when: "changed" },
              );
          for (const member of [...(copyGroup ?? []), ...(renamedGroup ?? [])])
            if (member.occurrenceId !== owner.id && !member.transactionId)
              c.emit(
                { kind: "bankEvent", key: member.occurrenceId },
                { when: "changed" },
              );
          c.emit({ kind: "purchaseEvent", key: pairs.row.id });
          return c.done();
        }
        const unbookedRenamed = renamedGroup?.every(
          (member) => !member.transactionId,
        )
          ? renamedGroup
          : null;
        if (unbookedRenamed) {
          // One renamed copy books; the others attach to it once it exists.
          if (canonicalRenamedCopy(unbookedRenamed).occurrenceId !== owner.id) {
            c.gap.evidence(
              "The preferred renamed-account copy's first booking",
              "cubby",
              { cause: "bankEvent.preferred-source-copy-first-booking" },
            );
            return retained(c);
          }
          for (const member of unbookedRenamed)
            if (member.occurrenceId !== owner.id)
              c.emit(
                { kind: "bankEvent", key: member.occurrenceId },
                { when: "changed" },
              );
        }
        const unbookedCopies = copyGroup?.every(
          (member) => !member.transactionId,
        )
          ? copyGroup
          : null;
        if (pairs.kind === "none" && unbookedCopies) {
          // One copy books; the others attach to it once it exists.
          if (canonicalCopy(unbookedCopies).occurrenceId !== owner.id) {
            c.gap.evidence(
              "The preferred source copy's first booking",
              "cubby",
              {
                cause: "bankEvent.preferred-source-copy-first-booking",
              },
            );
            return retained(c);
          }
          for (const member of unbookedCopies)
            if (member.occurrenceId !== owner.id)
              c.emit(
                { kind: "bankEvent", key: member.occurrenceId },
                { when: "changed" },
              );
        } else if (
          !candidates.length &&
          activePeers.some(
            (p) => !p.transactionId && p.owner.source !== owner.source,
          )
        ) {
          const participating = activePeers.filter(
            (p) =>
              !p.transactionId &&
              p.owner.source !== owner.source &&
              (p.inBatch ||
                (bulk &&
                  c.decision("assignment", `bank:${p.owner.id}`, "accept")
                    ?.value)),
          );
          if (participating.some((p) => p.owner.id < owner.id)) {
            c.gap.evidence(
              "The other accepted source occurrence's first booking",
              "cubby",
              {
                cause:
                  "bankEvent.other-accepted-source-occurrence-s-first-booking",
              },
            );
            return retained(c);
          }
          for (const p of participating)
            c.emit({ kind: "bankEvent", key: p.owner.id }, { when: "changed" });
        }
        switch (pairs.kind) {
          case "open":
            c.gap.choose(
              "whether this statement charge and the existing transaction are the same or distinct",
              {
                cause:
                  "bankEvent.whether-statement-charge-existing-transaction-same-dis",
                holdKind: "duplicate",
                actions: pairs.rows.flatMap((row) => [
                  {
                    channel: "identity",
                    kind: "same",
                    subject,
                    field: recordSubject("financialTransaction", row.id),
                    label: `Same transaction: ${row.shortcode}`,
                  },
                  {
                    channel: "identity",
                    kind: "distinct",
                    subject,
                    field: recordSubject("financialTransaction", row.id),
                    label: `Distinct transaction: ${row.shortcode}`,
                  },
                ]),
              },
            );
            return retained(c);
          case "conflict": {
            const [first, ...rest] = pairs.rows.map((row) => ({
              channel: "identity" as const,
              kind: "distinct" as const,
              subject,
              field: recordSubject("financialTransaction", row.id),
              label: `Distinct transaction: ${row.shortcode}`,
            }));
            c.gap.hold(
              "which existing transaction this statement charge is the same as",
              {
                cause:
                  "bankEvent.which-existing-transaction-statement-charge-same-as",
                holdKind: "identity_ambiguity",
                actions: [first!, ...rest],
              },
            );
            return retained(c);
          }
          case "none":
            break;
          default: {
            const unreachable: never = pairs;
            return unreachable;
          }
        }
      }
      for (const peer of input.providerLegacyPeers)
        if (!peer.transactionId)
          c.emit(
            { kind: "bankEvent", key: peer.occurrenceId },
            { when: "changed" },
          );
      c.record(bankTransactionWrites, naturalKey, values, { provenance });
      return c.done();
    },
  });

  return bankEvent;
}
