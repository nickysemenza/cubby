import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import {
  sourceOccurrenceIdentityKind,
  sourceOccurrenceReviewState,
} from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  POSTING_WINDOW_DAYS,
  withinPostingDateWindow,
} from "~/server/domains/financial-transaction/policy/settlement-window";
import { canonicalDescriptor } from "~/server/domains/financial-transaction/policy/statement-account";
import type { DriftPolicy } from "~/server/kernel/declare";

export const historicalAttachmentRule = "historical-evidence-alias-attachment";
export const legacyProviderAttachmentRule = "legacy-provider-alias-attachment";
export const renamedReexportAttachmentRule =
  "renamed-account-reexport-attachment";
const oneToOneCopyAttachmentRule = "one-to-one-copy-attachment";
export const exactTwinAttachmentRule = "exact-twin-attachment";

const uuidSchema = z.uuid();
const twinCandidates = z.array(
  z.object({
    id: z.string(),
    postedDate: z.string().nullable(),
    transactionDate: z.string().nullable(),
    rawDescription: z.string().nullable(),
    merchant: z.string().nullable(),
  }),
);

type Descriptor = { rawDescription: string | null; merchant: string | null };

/** Whether a raw description or merchant of each names the same descriptor. */
function sharesDescriptor(left: Descriptor, right: Descriptor): boolean {
  return [left.rawDescription, left.merchant].some((label) => {
    const normalized = canonicalDescriptor(label ?? "");
    return (
      normalized.length > 0 &&
      [right.rawDescription, right.merchant].some(
        (candidate) => canonicalDescriptor(candidate ?? "") === normalized,
      )
    );
  });
}

export function matchesCopyDateAndDescriptor(
  observation: { statementDate: string } & Descriptor,
  other: {
    postedDate: string | null;
    transactionDate: string | null;
  } & Descriptor,
): boolean {
  if (
    observation.statementDate === other.postedDate ||
    observation.statementDate === other.transactionDate
  )
    return true;
  if (
    ![other.postedDate, other.transactionDate].some(
      (date) =>
        date && withinPostingDateWindow(observation.statementDate, date, 1),
    )
  )
    return false;
  return sharesDescriptor(observation, other);
}

/**
 * The copy date proof that also names the same descriptor on the same day:
 * equal money on one day alone never makes a twin.
 */
export function matchesExactTwin(
  observation: Parameters<typeof matchesCopyDateAndDescriptor>[0],
  other: Parameters<typeof matchesCopyDateAndDescriptor>[1],
): boolean {
  return (
    matchesCopyDateAndDescriptor(observation, other) &&
    sharesDescriptor(observation, other)
  );
}

/** One live, ready, open statement occurrence of a charge on one account. */
export type StatementCopy = {
  occurrenceId: string;
  source: string;
  identityKind: string | null;
  /** A member accepted this occurrence's booking. */
  accepted: boolean;
  statementDate: string;
  providerAmount: bigint;
  rawDescription: string | null;
  merchant: string | null;
  /** The transaction this occurrence already accepts or attaches. */
  transactionId: string | null;
};

/** Export preference for the copy that books: Monarch, then Copilot, then Mint. */
const COPY_SOURCE_PREFERENCE = ["monarch", "copilot", "mint"];

const copySourceRank = (source: string) => {
  const rank = COPY_SOURCE_PREFERENCE.indexOf(source);
  return rank < 0 ? COPY_SOURCE_PREFERENCE.length : rank;
};

/** Two occurrences from different exports that record one charge. */
function isCrossSourceCopy(left: StatementCopy, right: StatementCopy): boolean {
  return (
    left.occurrenceId !== right.occurrenceId &&
    left.source !== right.source &&
    left.providerAmount === right.providerAmount &&
    matchesCopyDateAndDescriptor(left, {
      postedDate: right.statementDate,
      transactionDate: null,
      rawDescription: right.rawDescription,
      merchant: right.merchant,
    })
  );
}

/**
 * `self` with exactly one copy per other source, when the copies are
 * unambiguous: every member copies every other member, and no other row
 * (another charge of a member's source included) copies any member. Two
 * same-source charges therefore never collapse. `rows` are the other ready,
 * open occurrences of the same account and amount. Null without a copy.
 */
export function crossSourceCopyGroup<T extends StatementCopy>(
  self: T,
  rows: readonly T[],
): readonly [T, ...T[]] | null {
  const copies = rows.filter((row) => isCrossSourceCopy(self, row));
  if (!copies.length) return null;
  const group: [T, ...T[]] = [self, ...copies];
  if (new Set(group.map((member) => member.source)).size !== group.length)
    return null;
  const members = new Set(group.map((member) => member.occurrenceId));
  for (const member of group) {
    if (
      group.some(
        (other) => other !== member && !isCrossSourceCopy(member, other),
      ) ||
      rows.some(
        (row) =>
          !members.has(row.occurrenceId) && isCrossSourceCopy(member, row),
      )
    )
      return null;
  }
  return group;
}

/**
 * The copy that books for its group, the same from every member: an accepted
 * occurrence, then the preferred export, then a provider identity, then id.
 */
export function canonicalCopy<T extends StatementCopy>(
  group: readonly [T, ...T[]],
): T {
  return group.reduce((best, member) =>
    (Number(member.accepted) - Number(best.accepted) ||
      copySourceRank(best.source) - copySourceRank(member.source) ||
      Number(member.identityKind === "provider") -
        Number(best.identityKind === "provider") ||
      Number(member.occurrenceId < best.occurrenceId)) > 0
      ? member
      : best,
  );
}

/** A statement copy with the account name its export recorded. */
export type RenamedCopy = StatementCopy & {
  accountDescriptor: string | null;
  /** Ready, open, unrejected and on this account: it may book here. */
  bookable: boolean;
};

const isPositionalIdentity = (kind: string | null) =>
  kind === sourceOccurrenceIdentityKind.enum.legacy ||
  kind === sourceOccurrenceIdentityKind.enum.positioned;

/**
 * `self` and the bookable rows that record its charge again under another
 * name of the same account: one source, day, amount and description, each
 * exported under its own account descriptor (a renamed card or a respelled
 * account in one export). Two rows sharing an account descriptor are two
 * charges, so any repeated, missing or provider-keyed copy of the charge
 * makes the group ambiguous. Rows that cannot book here still count toward
 * that proof but never join. Null without a second member.
 */
export function renamedAccountCopyGroup<T extends RenamedCopy>(
  self: T,
  rows: readonly T[],
): readonly [T, ...T[]] | null {
  const descriptor = canonicalDescriptor(self.rawDescription ?? "");
  if (!descriptor || !self.bookable) return null;
  const matching = [
    self,
    ...rows.filter(
      (row) =>
        row.occurrenceId !== self.occurrenceId &&
        row.source === self.source &&
        row.statementDate === self.statementDate &&
        row.providerAmount === self.providerAmount &&
        canonicalDescriptor(row.rawDescription ?? "") === descriptor,
    ),
  ];
  if (
    matching.some(
      (row) =>
        !row.accountDescriptor || !isPositionalIdentity(row.identityKind),
    ) ||
    new Set(matching.map((row) => row.accountDescriptor)).size !==
      matching.length
  )
    return null;
  const [first, second, ...rest] = matching.filter((row) => row.bookable);
  return first && second ? [first, second, ...rest] : null;
}

/**
 * The renamed copy that books for its group, the same from every member: a
 * booked copy, then an accepted one, then a provider identity, then id.
 */
export function canonicalRenamedCopy<T extends RenamedCopy>(
  group: readonly [T, ...T[]],
): T {
  return group.reduce((best, member) =>
    (Number(!!member.transactionId) - Number(!!best.transactionId) ||
      Number(member.accepted) - Number(best.accepted) ||
      Number(member.identityKind === "provider") -
        Number(best.identityKind === "provider") ||
      Number(member.occurrenceId < best.occurrenceId)) > 0
      ? member
      : best,
  );
}

/**
 * The rows another renamed copy of their charge stands in for: each
 * unambiguous renamed-account group keeps only its canonical copy, unless
 * its members already hold two transactions.
 */
export function renamedCopyStandIns<T extends RenamedCopy>(
  rows: readonly T[],
): ReadonlySet<string> {
  const away = new Set<string>();
  for (const row of rows) {
    const group = renamedAccountCopyGroup(row, rows);
    if (
      group &&
      new Set(group.flatMap((member) => member.transactionId ?? [])).size <=
        1 &&
      canonicalRenamedCopy(group) !== row
    )
      away.add(row.occurrenceId);
  }
  return away;
}

const renamedReexportPeers = z.array(
  z.object({
    id: z.string(),
    identityKind: z.string(),
    ready: z.boolean(),
    owner: z.boolean(),
    booked: z.boolean(),
    accountDescriptor: z.string().nullable(),
    rawDescription: z.string().nullable(),
  }),
);

/**
 * Whether every same-source holder of the transaction is a renamed-account
 * copy of this occurrence's charge, in one unambiguous group that holds no
 * other transaction.
 */
function isRenamedGroupAttachment(row: {
  occurrenceId: string;
  source: string;
  identityKind: string;
  statementDate: string;
  rawDescription: string | null;
  accountDescriptor: string | null;
  sameSourceOwnerCount: number;
  renamedReexportPeers: string;
}): boolean {
  const copy = (
    occurrenceId: string,
    fields: Pick<
      RenamedCopy,
      | "identityKind"
      | "rawDescription"
      | "accountDescriptor"
      | "transactionId"
      | "bookable"
    >,
  ): RenamedCopy & { owner?: boolean } => ({
    occurrenceId,
    source: row.source,
    accepted: false,
    statementDate: row.statementDate,
    providerAmount: 0n,
    merchant: null,
    ...fields,
  });
  const peers = renamedReexportPeers
    .parse(JSON.parse(row.renamedReexportPeers))
    .map((peer) => ({
      ...copy(peer.id, {
        identityKind: peer.identityKind,
        rawDescription: peer.rawDescription,
        accountDescriptor: peer.accountDescriptor,
        // The held transaction, another one, or none.
        transactionId: peer.owner ? "held" : peer.booked ? peer.id : null,
        bookable: peer.ready,
      }),
      owner: peer.owner,
    }));
  const group = renamedAccountCopyGroup(
    copy(row.occurrenceId, {
      identityKind: row.identityKind,
      rawDescription: row.rawDescription,
      accountDescriptor: row.accountDescriptor,
      transactionId: null,
      bookable: true,
    }),
    peers,
  );
  const owners = peers.filter((peer) => peer.owner);
  return (
    !!group &&
    owners.length > 0 &&
    owners.length === row.sameSourceOwnerCount &&
    owners.every((owner) => group.includes(owner)) &&
    group.every((member) => !member.transactionId || member.owner)
  );
}

/**
 * Attach an unbooked SourceOccurrence to an existing FinancialTransaction
 * without creating or mutating any money record when proven by:
 * 1. A unique direct `historicalTransactionId` FinancialEvidenceAlias binding,
 * 2. A unique 1-to-1 same-source `v1:` alias linking a `legacy` occurrence to
 *    the `provider` occurrence that already owns the transaction, or
 * 3. A renamed-account re-export: every same-source holder of the
 *    transaction records this charge under another name of the account, or
 * 4. A strict 1-to-1 cross-source copy matching an existing transaction owned
 *    by another source, or
 * 5. The one exact twin on the account: the only live transaction of this
 *    amount whose date and descriptor match, which no other statement
 *    occurrence owns or accepts and no same-source charge competes for.
 */
export const keyedHistoricalAttachment: NonNullable<
  DriftPolicy["keyedMatch"]
> = async (tx, computed, diff) => {
  if (computed.scope.kind !== "bankEvent") return null;
  const parsedScope = uuidSchema.safeParse(computed.scope.key);
  if (!parsedScope.success) return null;
  const occurrenceId = parsedScope.data;

  const added = (computed.desired?.attachments ?? []).filter(
    (entry) =>
      !computed.owned.some(
        (record) =>
          record.target.name === entry.target.name &&
          record.entityId === entry.id,
      ),
  );
  if (added.length !== 1) return null;
  const [attachment] = added;
  if (
    !attachment ||
    attachment.target.name !== "FinancialTransaction" ||
    attachment.naturalKey !== `accepted:${attachment.id}` ||
    attachment.decision
  )
    return null;
  if (
    diff.inserts.length ||
    diff.updates.length ||
    diff.removals.length ||
    diff.merges.length ||
    diff.rejections.length ||
    diff.bindingsAdd.length ||
    diff.bindingsRemove.length ||
    computed.missing.length
  )
    return null;

  const transactionId = attachment.id;
  const q = repositoryQueries(tx);
  const read = async (applied: boolean) => {
    const [row] = (
      await q.execute<{
        occurrenceShortcode: string;
        source: string;
        identityKind: string;
        statementDate: string;
        rawDescription: string | null;
        accountDescriptor: string | null;
        merchant: string | null;
        postedDate: string | null;
        transactionDate: string | null;
        ftRawDescription: string | null;
        ftMerchant: string | null;
        transactionShortcode: string;
        transaction: string;
        historicalCount: number;
        historicalMatch: boolean;
        sameSourceConflict: boolean;
        legacyProviderPeerCount: number;
        legacyProviderPeerMatch: boolean;
        otherSameSourceConflict: boolean;
        sameSourceOwnerCount: number;
        renamedReexportRawDescription: string | null;
        renamedReexportCompetitor: boolean;
        renamedReexportPeers: string;
        crossSourceOwnerCount: number;
        sameSourceWindowCompetitor: boolean;
        ownAttached: boolean;
        statementOwned: boolean;
        twinCandidates: string;
      }>(sql`
      WITH scope_obs AS (
        SELECT r.id AS "observationId"
        FROM "SourceTransactionRecord" r
        WHERE r."eventId" = ${occurrenceId}::uuid
          AND ${notDeleted("r")}
      ),
      evidence AS (
        SELECT a.source, a.value
        FROM "FinancialEvidenceAlias" a
        WHERE a."eventId" = ${occurrenceId}::uuid
          AND ${notDeleted("a")}
        UNION
        SELECT a.source, a.value
        FROM scope_obs s
        JOIN "FinancialEvidenceAlias" a ON a."observationId" = s."observationId"
        WHERE ${notDeleted("a")}
      ),
      historical AS (
        SELECT DISTINCT b."historicalTransactionId" AS id
        FROM evidence e
        JOIN "FinancialEvidenceAlias" b
          ON b.source = e.source
         AND b.value = e.value
         AND b.kind = ${"transaction_ref"}
         AND b."historicalTransactionId" IS NOT NULL
         AND ${notDeleted("b")}
        JOIN "FinancialTransaction" live_ft
          ON live_ft.id = b."historicalTransactionId"
         AND ${notDeleted("live_ft")}
      ),
      v1_keys AS (
        SELECT DISTINCT e.source, e.value
        FROM evidence e
        WHERE e.value LIKE 'v1:%'
      ),
      v1_members AS (
        SELECT DISTINCT
          k.source,
          k.value,
          m.id AS "occurrenceId",
          m."identityKind",
          m."reviewState",
          m."acceptedTransactionId",
          m_head."amountMinor"
        FROM v1_keys k
        JOIN "FinancialEvidenceAlias" a
          ON a.source = k.source
         AND a.value = k.value
         AND ${notDeleted("a")}
        LEFT JOIN "SourceTransactionRecord" r
          ON r.id = a."observationId"
         AND ${notDeleted("r")}
        JOIN "SourceTransactionRecord" m
          ON m.id = COALESCE(a."eventId", r."eventId")
         AND m.id = m."eventId"
         AND m.source = k.source
         AND m."retiredAt" IS NULL
         AND m."withdrawnAt" IS NULL
         AND m."supersededByEventId" IS NULL
         AND m.disposition = ${sourceTransactionRecordDisposition.enum.open}
        JOIN "SourceTransactionRecord" m_head
          ON m_head.id = m."currentObservationId"
         AND ${notDeleted("m_head")}
      ),
      legacy_provider_peers AS (
        SELECT DISTINCT
          min(CASE WHEN "occurrenceId" <> ${occurrenceId}::uuid THEN "occurrenceId"::text END)::uuid AS "partnerId"
        FROM v1_members
        GROUP BY source, value
        HAVING count(*) = 2
           AND count(*) FILTER (WHERE "occurrenceId" = ${occurrenceId}::uuid AND "reviewState" = ${sourceOccurrenceReviewState.enum.ready}) = 1
           AND count(*) FILTER (WHERE "identityKind" IN (${sourceOccurrenceIdentityKind.enum.legacy}, ${sourceOccurrenceIdentityKind.enum.positioned}) AND "reviewState" = ${sourceOccurrenceReviewState.enum.ready}) = 1
           AND count(*) FILTER (WHERE "identityKind" = ${sourceOccurrenceIdentityKind.enum.provider} AND "reviewState" = ${sourceOccurrenceReviewState.enum.ready}) = 1
           AND count(DISTINCT "amountMinor") = 1
      ),
      tx_owners AS (
        SELECT
          other.id,
          other.source,
          other."reviewState",
          other.disposition,
          other_head."amountMinor",
          other_head."statementDate",
          other_head."batchId",
          other_head."accountDescriptor",
          other_head."rawDescription"
        FROM "SourceTransactionRecord" other
        JOIN "SourceTransactionRecord" other_head
          ON other_head.id = other."currentObservationId"
         AND ${notDeleted("other_head")}
        WHERE other.id = other."eventId"
          AND other.id <> ${occurrenceId}::uuid
          AND other."retiredAt" IS NULL
          AND other."withdrawnAt" IS NULL
          AND other."supersededByEventId" IS NULL
          AND (
            other."acceptedTransactionId" = ${transactionId}::uuid
            OR EXISTS (
              SELECT 1 FROM "RecordKey" rk
              WHERE rk."scopeKind" = ${"bankEvent"}
                AND rk.entity = ${"financialTransaction"}
                AND rk."entityId" = ${transactionId}::uuid
                AND rk."scopeKey" = other.id::text
                AND rk."mergedAt" IS NULL
                AND rk."rejectedAt" IS NULL
            )
          )
      )
      SELECT
        o.shortcode AS "occurrenceShortcode",
        o.source AS source,
        o."identityKind" AS "identityKind",
        head."statementDate"::text AS "statementDate",
        head."rawDescription" AS "rawDescription",
        head."accountDescriptor" AS "accountDescriptor",
        head.merchant AS merchant,
        ft."postedDate"::text AS "postedDate",
        ft."transactionDate"::text AS "transactionDate",
        ft."rawDescription" AS "ftRawDescription",
        ft.merchant AS "ftMerchant",
        ft.shortcode AS "transactionShortcode",
        to_jsonb(ft)::text AS transaction,
        (SELECT count(*)::int FROM historical) AS "historicalCount",
        EXISTS (SELECT 1 FROM historical WHERE id = ft.id) AS "historicalMatch",
        EXISTS (SELECT 1 FROM tx_owners t WHERE t.source = o.source) AS "sameSourceConflict",
        (SELECT count(*)::int FROM legacy_provider_peers) AS "legacyProviderPeerCount",
        EXISTS (
          SELECT 1 FROM legacy_provider_peers lp
          JOIN tx_owners t ON t.id = lp."partnerId"
          WHERE t.source = o.source
            AND t."amountMinor" = ft."amountMinor"
        ) AS "legacyProviderPeerMatch",
        EXISTS (
          SELECT 1 FROM tx_owners t
          WHERE t.source = o.source
            AND t.id NOT IN (SELECT "partnerId" FROM legacy_provider_peers)
        ) AS "otherSameSourceConflict",
        (SELECT count(*)::int FROM tx_owners t WHERE t.source = o.source) AS "sameSourceOwnerCount",
        (
          SELECT t."rawDescription"
          FROM tx_owners t
          WHERE t.source = o.source
            AND t."reviewState" = ${sourceOccurrenceReviewState.enum.ready}
            AND t.disposition = ${sourceTransactionRecordDisposition.enum.open}
            AND t."amountMinor" = head."amountMinor"
            AND t."statementDate" = head."statementDate"
            AND t."batchId" IS DISTINCT FROM head."batchId"
            AND t."accountDescriptor" IS DISTINCT FROM head."accountDescriptor"
          LIMIT 1
        ) AS "renamedReexportRawDescription",
        -- includes-deleted: anchor event lifecycle uses retiredAt
        EXISTS (
          SELECT 1
          FROM "SourceTransactionRecord" other
          JOIN "SourceTransactionRecord" other_head
            ON other_head.id = other."currentObservationId"
           AND ${notDeleted("other_head")}
          WHERE other.id = other."eventId"
            AND other.id <> o.id
            AND other.id NOT IN (SELECT t.id FROM tx_owners t WHERE t.source = o.source)
            AND other.source = o.source
            AND other."retiredAt" IS NULL
            AND other."withdrawnAt" IS NULL
            AND other."supersededByEventId" IS NULL
            AND other.disposition <> ${sourceTransactionRecordDisposition.enum.ignored}
            AND other_head."amountMinor" = head."amountMinor"
            AND other_head."statementDate" = head."statementDate"
            AND (
              other."accountId" = ft."accountId"
              OR other_head."accountDescriptor" = head."accountDescriptor"
              OR other_head."accountDescriptor" IN (
                SELECT t."accountDescriptor" FROM tx_owners t WHERE t.source = o.source
              )
            )
        ) AS "renamedReexportCompetitor",
        (
          SELECT coalesce(jsonb_agg(jsonb_build_object(
            'id', other.id,
            'identityKind', other."identityKind",
            'ready', other."reviewState" = ${sourceOccurrenceReviewState.enum.ready}
              AND other.disposition = ${sourceTransactionRecordDisposition.enum.open},
            'owner', EXISTS (SELECT 1 FROM tx_owners t WHERE t.id = other.id),
            'booked', other."acceptedTransactionId" IS NOT NULL OR EXISTS (
              SELECT 1 FROM "RecordKey" rk
              WHERE rk."scopeKind" = ${"bankEvent"}
                AND rk.entity = ${"financialTransaction"}
                AND rk."scopeKey" = other.id::text
                AND rk."mergedAt" IS NULL
                AND rk."rejectedAt" IS NULL
            ),
            'accountDescriptor', other_head."accountDescriptor",
            'rawDescription', other_head."rawDescription"
          )), '[]'::jsonb)::text
          FROM "SourceTransactionRecord" other
          JOIN "SourceTransactionRecord" other_head
            ON other_head.id = other."currentObservationId"
           AND ${notDeleted("other_head")}
          WHERE other.id = other."eventId"
            AND other.id <> o.id
            AND other.source = o.source
            AND other."retiredAt" IS NULL
            AND other."withdrawnAt" IS NULL
            AND other."supersededByEventId" IS NULL
            AND other.disposition <> ${sourceTransactionRecordDisposition.enum.ignored}
            AND other_head."amountMinor" = head."amountMinor"
            AND other_head."statementDate" = head."statementDate"
            AND (other."accountId" IS NULL OR other."accountId" = ft."accountId")
        ) AS "renamedReexportPeers",
        (
          SELECT count(*)::int FROM tx_owners t
          WHERE t.source <> o.source
            AND t."reviewState" = ${sourceOccurrenceReviewState.enum.ready}
            AND t.disposition = ${sourceTransactionRecordDisposition.enum.open}
            AND t."amountMinor" = ft."amountMinor"
        ) AS "crossSourceOwnerCount",
        -- includes-deleted: anchor event lifecycle uses retiredAt
        EXISTS (
          SELECT 1
          FROM "SourceTransactionRecord" other
          JOIN "SourceTransactionRecord" other_head
            ON other_head.id = other."currentObservationId"
           AND ${notDeleted("other_head")}
          WHERE other.id = other."eventId"
            AND other.id <> o.id
            AND other.source = o.source
            AND other."retiredAt" IS NULL
            AND other."withdrawnAt" IS NULL
            AND other."supersededByEventId" IS NULL
            AND other.disposition <> ${sourceTransactionRecordDisposition.enum.ignored}
            AND other_head."amountMinor" = head."amountMinor"
            AND abs(other_head."statementDate"::date - head."statementDate"::date) <= ${POSTING_WINDOW_DAYS}
            AND (
              other."accountId" = ft."accountId"
              OR (
                other."accountId" IS NULL
                AND (
                  (head."providerAccountId" IS NOT NULL AND other_head."providerAccountId" = head."providerAccountId")
                  OR (head."providerAccountId" IS NULL AND other_head."accountDescriptor" = head."accountDescriptor")
                )
              )
            )
        ) AS "sameSourceWindowCompetitor",
        EXISTS (
          SELECT 1 FROM "RecordKey" rk
          WHERE rk."scopeKind" = ${"bankEvent"}
            AND rk."scopeKey" = ${occurrenceId}
            AND rk.entity = ${"financialTransaction"}
            AND rk."entityId" = ft.id
            AND rk."mergedAt" IS NULL
            AND rk."rejectedAt" IS NULL
        ) AS "ownAttached",
        (
          EXISTS (
            SELECT 1 FROM "RecordKey" rk
            WHERE rk."scopeKind" = ${"bankEvent"}
              AND rk.entity = ${"financialTransaction"}
              AND rk."entityId" = ft.id
              AND rk."scopeKey" <> ${occurrenceId}
              AND NOT starts_with(rk."scopeKey", ${"manual:"})
              AND rk."mergedAt" IS NULL
              AND rk."rejectedAt" IS NULL
          )
          -- includes-deleted: anchor event lifecycle uses retiredAt
          OR EXISTS (
            SELECT 1 FROM "SourceTransactionRecord" accepting
            WHERE accepting.id = accepting."eventId"
              AND accepting."acceptedTransactionId" = ft.id
              AND accepting.id <> o.id
              AND accepting."retiredAt" IS NULL
          )
        ) AS "statementOwned",
        (
          SELECT coalesce(jsonb_agg(jsonb_build_object(
            'id', twin.id,
            'postedDate', twin."postedDate",
            'transactionDate', twin."transactionDate",
            'rawDescription', twin."rawDescription",
            'merchant', twin.merchant
          )), '[]'::jsonb)::text
          FROM "FinancialTransaction" twin
          WHERE twin."accountId" = ft."accountId"
            AND ${notDeleted("twin")}
            AND twin.status <> ${financialTransactionStatus.enum.void}
            AND twin."amountMinor" = head."amountMinor"
            AND (
              abs(twin."transactionDate" - head."statementDate") <= 1
              OR abs(twin."postedDate" - head."statementDate") <= 1
            )
        ) AS "twinCandidates"
      FROM "SourceTransactionRecord" o
      JOIN "SourceTransactionRecord" head
        ON head.id = o."currentObservationId"
       AND ${notDeleted("head")}
      JOIN "FinancialTransaction" ft
        ON ft.id = ${transactionId}::uuid
       AND ${notDeleted("ft")}
      WHERE o.id = ${occurrenceId}::uuid
        AND o.id = o."eventId"
        AND o."retiredAt" IS NULL
        AND o."withdrawnAt" IS NULL
        AND o."supersededByEventId" IS NULL
        AND o."acceptedTransactionId" IS NULL
        AND o."reviewState" = ${sourceOccurrenceReviewState.enum.ready}
        AND o.disposition = ${sourceTransactionRecordDisposition.enum.open}
        AND ft.status <> ${financialTransactionStatus.enum.void}
        AND ft."amountMinor" = head."amountMinor"`)
    ).rows;
    if (!row || row.ownAttached !== applied) return null;

    let rule: string | null = null;
    if (
      row.historicalCount === 1 &&
      row.historicalMatch &&
      !row.sameSourceConflict
    ) {
      rule = historicalAttachmentRule;
    } else if (
      row.legacyProviderPeerCount === 1 &&
      row.legacyProviderPeerMatch &&
      !row.otherSameSourceConflict
    ) {
      rule = legacyProviderAttachmentRule;
    } else if (
      (isPositionalIdentity(row.identityKind) &&
        row.sameSourceOwnerCount === 1 &&
        !row.renamedReexportCompetitor &&
        row.renamedReexportRawDescription !== null &&
        canonicalDescriptor(row.rawDescription ?? "").length > 0 &&
        canonicalDescriptor(row.rawDescription ?? "") ===
          canonicalDescriptor(row.renamedReexportRawDescription)) ||
      isRenamedGroupAttachment({ ...row, occurrenceId })
    ) {
      rule = renamedReexportAttachmentRule;
    } else if (
      !row.sameSourceConflict &&
      row.crossSourceOwnerCount >= 1 &&
      !row.sameSourceWindowCompetitor &&
      matchesCopyDateAndDescriptor(
        {
          statementDate: row.statementDate,
          rawDescription: row.rawDescription,
          merchant: row.merchant,
        },
        {
          postedDate: row.postedDate,
          transactionDate: row.transactionDate,
          rawDescription: row.ftRawDescription,
          merchant: row.ftMerchant,
        },
      )
    ) {
      rule = oneToOneCopyAttachmentRule;
    } else if (!row.statementOwned && !row.sameSourceWindowCompetitor) {
      const head = {
        statementDate: row.statementDate,
        rawDescription: row.rawDescription,
        merchant: row.merchant,
      };
      const twins = twinCandidates
        .parse(JSON.parse(row.twinCandidates))
        .filter((candidate) => matchesExactTwin(head, candidate));
      if (twins.length === 1 && twins[0]!.id === transactionId)
        rule = exactTwinAttachmentRule;
    }
    if (!rule) return null;

    return {
      rule,
      occurrenceShortcode: row.occurrenceShortcode,
      transactionShortcode: row.transactionShortcode,
      transaction: row.transaction,
    };
  };

  const before = await read(false);
  if (!before) return null;
  return {
    rule: before.rule,
    receipt: {
      entityKind: "financialTransaction",
      entityId: transactionId,
      changes: {
        historicalSourceAttachment: {
          from: null,
          to: before.occurrenceShortcode,
        },
      },
    },
    async verify() {
      const after = await read(true);
      if (!after || before.transaction !== after.transaction)
        throw new Error(
          "The keyed source attachment changed existing transaction money or fields",
        );
    },
  };
};
