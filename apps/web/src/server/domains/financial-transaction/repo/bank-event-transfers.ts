import {
  sourceOccurrenceIdentityKind,
  sourceOccurrenceReviewState,
} from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import { sql } from "drizzle-orm";
import { groupBy, uniq } from "es-toolkit";

import { shiftPlainDate } from "~/lib/household-date";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { activeRecordKeySql } from "~/server/db/helpers/record-key";
import { manualEntry, recordKey } from "~/server/db/kernel-schema";
import {
  financialTransaction,
  sourceTransactionRecord,
  transactionImport,
} from "~/server/db/schema";
import { POSTING_WINDOW_DAYS } from "~/server/domains/financial-transaction/policy/settlement-window";
import { independentBankEvents } from "~/server/domains/transaction-import/repo/statement-evidence";
import type { Reads } from "~/server/kernel/declare";
import { rowKey, scopeOwnerKey } from "~/server/kernel/keys";

import {
  accountInputs,
  matchingAccounts,
  observationAmounts,
  statementRow,
  withReadAliases,
  type Account,
} from "./bank-event-accounts";
import { amountDayValue } from "./money-read-indexes";

export type BankInput = {
  key: string;
  occurrence: typeof sourceTransactionRecord.$inferSelect | null;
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
    owner: typeof sourceTransactionRecord.$inferSelect;
    observation: typeof sourceTransactionRecord.$inferSelect;
    transactionId: string | null;
    deferredToProviderId: string | null;
  }[];
  /**
   * Past manual rows at this merchant. `direction` follows the row's amount
   * (Cubby convention: positive is money out); null when it has none.
   */
  history: {
    id: string;
    kind: string | null;
    direction: "outflow" | "inflow" | null;
  }[];
  accepted: typeof financialTransaction.$inferSelect | null;
  dateKind: (typeof transactionImport.$inferSelect)["dateKind"];
  /** Another bank event attaches, or another live occurrence accepts, this scope's transaction. */
  shared: boolean;
};

const isNonProviderKind = (kind: string | undefined | null) =>
  kind === sourceOccurrenceIdentityKind.enum.legacy ||
  kind === sourceOccurrenceIdentityKind.enum.positioned;

async function loadStrictV1Pairs(
  reads: Reads,
  unbookedReady: { key: string; input: BankInput }[],
) {
  // Each scope checks itself and its ready non-provider peers; a pair is
  // that scope's input when it names one of them.
  const checkIdsOf = new Map(
    unbookedReady.map(({ key, input }) => [
      key,
      new Set([
        key,
        ...input.peers
          .filter(
            (p) =>
              isNonProviderKind(p.owner.identityKind) &&
              p.owner.reviewState === "ready" &&
              p.owner.disposition === "open",
          )
          .map((p) => p.owner.id),
      ]),
    ]),
  );
  const v1CheckIds = uniq([...checkIdsOf.values()].flatMap((ids) => [...ids]));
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
          rowKey("SourceTransactionRecord", key),
          ...input.peers
            .filter((p) => isNonProviderKind(p.owner.identityKind))
            .map((p) => rowKey("SourceTransactionRecord", p.owner.id)),
        ],
      ]),
    ),
    sql`
      WITH target_obs AS (
        SELECT r."eventId", r.id AS "observationId"
        FROM "SourceTransactionRecord" r
        WHERE r."eventId" = ANY(${uuidArrayParam(v1CheckIds)})
          AND ${notDeleted("r")}
      ),
      target_v1 AS (
        SELECT a."eventId", a.source, a.value
        FROM "FinancialEvidenceAlias" a
        WHERE a."eventId" = ANY(${uuidArrayParam(v1CheckIds)})
          AND ${notDeleted("a")}
          AND a.value LIKE 'v1:%'
        UNION
        SELECT COALESCE(a."eventId", t."eventId") AS "eventId", a.source, a.value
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
        JOIN "SourceTransactionRecord" o
          ON o.id = COALESCE(a."eventId", r."eventId")
         AND o.id = o."eventId"
         AND o.source = k.source
         AND o."retiredAt" IS NULL
         AND o."withdrawnAt" IS NULL
         AND o."supersededByEventId" IS NULL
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
    (scope, row) => {
      const ids = checkIdsOf.get(scope)!;
      return ids.has(row.legacyId) || ids.has(row.providerId);
    },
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

/**
 * Inspect unbooked siblings so mixed-source copies, same-source legacy/provider
 * pairs, and historical transaction refs serialize cleanly and never double-book.
 */
export async function loadBankPeersAndTargets(
  reads: Reads,
  keys: readonly string[],
  loaded: readonly (readonly [string, BankInput])[],
  owned: readonly (typeof recordKey.$inferSelect)[],
) {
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
        sourceTransactionRecord,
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
        if (link.scopeKey !== key) input.statementTargets.add(link.entityId);
        if (
          row &&
          row.source === head.source &&
          !row.retiredAt &&
          !row.withdrawnAt &&
          !row.supersededByEventId
        )
          input.sameSourceTargets.add(link.entityId);
        const own = input.occurrence;
        if (
          own &&
          row &&
          !row.retiredAt &&
          !row.withdrawnAt &&
          !row.supersededByEventId &&
          !row.replacementObservationId &&
          row.disposition === "open" &&
          row.reviewState === "ready" &&
          independentBankEvents(
            { event: own, head },
            {
              event: row,
              head: row.currentObservationId
                ? linkedHeads.get(row.currentObservationId)
                : undefined,
            },
          )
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
        (row) => row.eventId !== key && !row.deletedAt,
      );
      if (
        !input.candidates.length &&
        !isNonProviderKind(input.occurrence?.identityKind) &&
        otherNearby.every(
          (row) =>
            row.source === head.source && row.providerTransactionId !== null,
        )
      )
        return {
          key,
          input,
          owners: new Map<
            string,
            typeof sourceTransactionRecord.$inferSelect
          >(),
          others: [],
        };
      const owners = otherNearby.length
        ? await scoped.rows(
            sourceTransactionRecord,
            otherNearby.map((row) => row.eventId),
          )
        : new Map<string, typeof sourceTransactionRecord.$inferSelect>();
      const others = otherNearby.filter(
        (row) => owners.get(row.eventId)?.currentObservationId === row.id,
      );
      const hasCrossSource = others.some(
        (row) => owners.get(row.eventId)?.source !== head.source,
      );
      const hasNonProvider =
        isNonProviderKind(input.occurrence?.identityKind) ||
        others.some((row) =>
          isNonProviderKind(owners.get(row.eventId)?.identityKind),
        );
      if (!input.candidates.length && !hasCrossSource && !hasNonProvider)
        return { key, input, owners, others: [] };
      await Promise.all(
        others.map(async (row) => {
          const current = statementRow(row);
          const { aliases, cards } = await matchingAccounts(scoped, current);
          const matched = await accountInputs(
            scoped,
            [...aliases, ...cards].map((account) => account.id),
          );
          input.peerAccounts.set(
            row.id,
            withReadAliases(matched, [...aliases, ...cards]),
          );
        }),
      );
      return { key, input, owners, others };
    }),
  );
  const peersByScope = new Map(
    peerSets
      .filter(({ others }) => others.length > 0)
      .map(
        ({ key, others }) => [key, others.map((row) => row.eventId)] as const,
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
      const owner = owners.get(row.eventId)!;
      if (
        !owner.retiredAt &&
        !owner.withdrawnAt &&
        !owner.supersededByEventId &&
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
      input.candidates.length > 0 && input.occurrence?.reviewState === "ready",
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
            rowKey("SourceTransactionRecord", key),
            ...input.candidates.map((row) =>
              rowKey("FinancialTransaction", row.id),
            ),
          ],
        ]),
      ),
      sql`
        WITH scope_obs AS (
          SELECT r."eventId", r.id AS "observationId"
          FROM "SourceTransactionRecord" r
          WHERE r."eventId" = ANY(${uuidArrayParam(scopeIds)})
            AND ${notDeleted("r")}
        ),
        evidence AS (
          SELECT a."eventId", a.source, a.value
          FROM "FinancialEvidenceAlias" a
          WHERE a."eventId" = ANY(${uuidArrayParam(scopeIds)})
            AND ${notDeleted("a")}
          UNION
          SELECT COALESCE(a."eventId", s."eventId") AS "eventId", a.source, a.value
          FROM scope_obs s
          JOIN "FinancialEvidenceAlias" a ON a."observationId" = s."observationId"
          WHERE ${notDeleted("a")}
        )
        SELECT DISTINCT e."eventId"::text AS "occurrenceId",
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
      (scope, row) => row.occurrenceId === scope,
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
}
