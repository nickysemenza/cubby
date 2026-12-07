import type { KernelGapAction } from "@cubby/schemas/kernel/stage";
import { sql } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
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
import { allocationIntegrityDefectSql } from "~/server/domains/financial-transaction/repo/financial-allocation-integrity";
import {
  refPrefix,
  observedReferencePrefix,
  transactionRefClaimants,
  transactionRefScope,
} from "~/server/domains/financial-transaction/repo/financial-source-evidence";
import {
  recordSubject,
  type Desired,
  type Pure,
  type ReadIndex,
  type Reads,
  type ScopeReads,
} from "~/server/kernel/declare";
import { rowKey } from "~/server/kernel/keys";

import { idsFor, transactionAllocations } from "./money-read-indexes";
import {
  allocationCohort,
  refCohort,
  transactionRefKeeperField,
} from "./work-facts";

const allocationPrefix = "work:financialTransaction:";

export const isBankProblemScope = (key: string) =>
  key.startsWith(allocationPrefix) ||
  key.startsWith(refPrefix) ||
  key.startsWith(accountAliasPrefix) ||
  key.startsWith(paymentNoticePrefix);

type RefProblem = {
  source: string;
  value: string;
  claims: { id: string; shortcode: string }[];
};

export type BankProblem = {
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

export function discoverBankProblems(keys: readonly string[]) {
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

export async function loadBankProblemScopes(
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

export function declareBankProblem(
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
