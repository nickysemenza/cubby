import { randomUUID } from "node:crypto";

import { entitySchema } from "@cubby/schemas/entity";
import type { FinancialTransactionSourceRef } from "@cubby/schemas/financial-transaction-fields";
import {
  parseEntityId,
  shortcodeSchema,
  type FinancialTransactionId,
} from "@cubby/schemas/identifiers";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { uniq, uniqBy } from "es-toolkit";
import { z } from "zod";

import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
import {
  repositoryQueries,
  type RepositoryQueryInput,
  type RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  sourceOccurrence,
  sourceTransactionRecord,
  financialEvidenceAlias,
  financialTransaction,
  recordKey,
} from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  financialEvidenceAmountMinor,
  lockFinancialEvidenceKeys,
} from "~/server/domains/financial-transaction/repo/financial-evidence";
import { transactionDollars } from "~/server/domains/financial-transaction/repo/transaction-money";
import { createAppError } from "~/server/errors/app-error";
import { findPgError } from "~/server/errors/db-errors";
import { recordChange } from "~/server/generic/changes/repo/change";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";

export const refPrefix = "work:transaction-ref:";
export const observedReferencePrefix = "observed-transaction-reference:";
export const observedReferenceKey = (source: string, value: string) =>
  observedReferencePrefix + JSON.stringify([source, value]);

type SourceRef = FinancialTransactionSourceRef;
const refKey = (ref: SourceRef) => JSON.stringify([ref.source, ref.externalId]);
const occurrenceCode = (ref: SourceRef) =>
  shortcodeSchema("sourceOccurrence").safeParse(ref.externalId);
const refuse = (message: string): never => {
  throw createAppError("FINANCIAL_TRANSACTION_SOURCE_REF_CONFLICT", message);
};

/**
 * Presentation of retained references on an already identified transaction. Never resolve acceptance from these rows.
 * `owner` is a plain column in every branch so an owner filter reaches each
 * branch's index; an accepted occurrence belongs to its accepted owner, not to
 * its reserved bank key.
 */
export const financialSourceReferenceRows = sql`(
  -- includes-deleted: occurrence reservations and accepted history survive source tombstones.
  SELECT occurrence."acceptedTransactionId" AS owner,occurrence.source,occurrence.shortcode AS "externalId"
  FROM "SourceOccurrence" occurrence
  WHERE occurrence."acceptedTransactionId" IS NOT NULL
  UNION ALL
  SELECT bank."entityId",occurrence.source,occurrence.shortcode
  FROM "RecordKey" bank JOIN "SourceOccurrence" occurrence
    ON occurrence.id = CASE WHEN pg_input_is_valid(bank."scopeKey", ${"uuid"}) THEN bank."scopeKey"::uuid END
    AND occurrence.id::text = bank."scopeKey" AND occurrence."acceptedTransactionId" IS NULL
  WHERE bank."scopeKind" = 'bankEvent' AND bank.entity = ${sqlEnumConstant(entitySchema, entitySchema.enum.financialTransaction)}
    AND bank."rejectedAt" IS NULL AND bank."mergedAt" IS NULL
  UNION
  SELECT alias."historicalTransactionId",alias.source,alias.value FROM "FinancialEvidenceAlias" alias
  WHERE alias."historicalTransactionId" IS NOT NULL AND ${notDeleted("alias")}
)`;

/** Existing sourceRefs remain readable provenance. Only an SOC handle addresses an accepted owner. */
export async function financialSourceRefsFor(
  db: RepositoryQueryInput,
  transactionIds: readonly string[],
): Promise<Map<string, SourceRef[]>> {
  const out = new Map<string, SourceRef[]>();
  if (!transactionIds.length) return out;
  const ids = transactionIds.map((id) =>
    parseEntityId("financialTransaction", id),
  );
  // Accepted owners and reserved bank keys are read through their own
  // indexes; a coalesce over the join would scan every occurrence.
  const occurrences = (
    await repositoryQueries(db).execute<{
      transactionId: string;
      source: string;
      externalId: string;
    }>(sql`
      SELECT occurrence."acceptedTransactionId" AS "transactionId", occurrence.source, occurrence.shortcode AS "externalId"
      FROM ${sourceOccurrence} occurrence
      WHERE occurrence."acceptedTransactionId" = ANY(${uuidArrayParam(ids)})
      UNION ALL
      SELECT bank."entityId", occurrence.source, occurrence.shortcode
      FROM ${recordKey} bank
      JOIN ${sourceOccurrence} occurrence
        ON occurrence.id = CASE WHEN pg_input_is_valid(bank."scopeKey", ${"uuid"}) THEN bank."scopeKey"::uuid END
        AND occurrence.id::text = bank."scopeKey" AND occurrence."acceptedTransactionId" IS NULL
      WHERE bank.entity = ${sqlEnumConstant(entitySchema, entitySchema.enum.financialTransaction)}
        AND bank."entityId" = ANY(${uuidArrayParam(ids)}) AND bank."scopeKind" = 'bankEvent'
        AND bank."rejectedAt" IS NULL AND bank."mergedAt" IS NULL`)
  ).rows.map((row) => ({
    ...row,
    transactionId: parseEntityId("financialTransaction", row.transactionId),
  }));
  const aliases = await repositoryQueries(db)
    .select({
      transactionId: financialEvidenceAlias.historicalTransactionId,
      source: financialEvidenceAlias.source,
      externalId: financialEvidenceAlias.value,
    })
    .from(financialEvidenceAlias)
    .where(
      and(
        inArray(financialEvidenceAlias.historicalTransactionId, ids),
        notDeleted(financialEvidenceAlias),
      ),
    );
  for (const row of [...occurrences, ...aliases]) {
    if (row.transactionId === null) continue;
    const values = out.get(row.transactionId) ?? [];
    if (!values.some((value) => refKey(value) === refKey(row)))
      values.push({ source: row.source, externalId: row.externalId });
    out.set(row.transactionId, values);
  }
  for (const values of out.values())
    values.sort(
      (left, right) =>
        left.source.localeCompare(right.source) ||
        left.externalId.localeCompare(right.externalId),
    );
  return out;
}

/** Call before party, Purchase and FinancialTransaction row locks, including ordinary money edits. */
export async function lockFinancialSourceOccurrences(
  tx: RepositoryQueryTransaction,
  refs: readonly SourceRef[],
  transactionIds: readonly string[] = [],
) {
  const retainedRefs = transactionIds.length
    ? [...(await financialSourceRefsFor(tx, transactionIds)).values()].flat()
    : [];
  await lockFinancialEvidenceKeys(
    tx,
    "transaction-ref",
    [...refs, ...retainedRefs]
      .filter((ref) => !occurrenceCode(ref).success)
      .map(refKey),
  );
  const codes = refs.flatMap((ref) => {
    const code = occurrenceCode(ref);
    return code.success ? [code.data] : [];
  });
  const where = or(
    codes.length ? inArray(sourceOccurrence.shortcode, codes) : undefined,
    transactionIds.length
      ? inArray(
          sourceOccurrence.acceptedTransactionId,
          transactionIds.map((id) => parseEntityId("financialTransaction", id)),
        )
      : undefined,
  );
  if (!where) return [];
  return repositoryQueries(tx)
    .select()
    .from(sourceOccurrence)
    .where(where)
    .orderBy(asc(sourceOccurrence.id))
    .for("update");
}

/**
 * Set-based availability check. Every fact is read up front; the checks then
 * run in entry and ref order, so the first refusal matches a per-ref check.
 */
export async function assertFinancialSourceRefsAvailableFor(
  db: RepositoryQueryInput,
  entries: readonly {
    refs: readonly SourceRef[];
    exceptTransactionId?: string;
  }[],
): Promise<void> {
  const query = repositoryQueries(db);
  const exceptIds = uniq(
    entries.flatMap((entry) =>
      entry.exceptTransactionId ? [entry.exceptTransactionId] : [],
    ),
  );
  const retainedById = exceptIds.length
    ? await financialSourceRefsFor(db, exceptIds)
    : new Map<string, SourceRef[]>();
  const retainedKeys = (exceptTransactionId: string | undefined) =>
    new Set(
      (exceptTransactionId
        ? (retainedById.get(exceptTransactionId) ?? [])
        : []
      ).map(refKey),
    );
  const codes = uniq(
    entries.flatMap((entry) =>
      entry.refs.flatMap((ref) => {
        const code = occurrenceCode(ref);
        return code.success ? [code.data] : [];
      }),
    ),
  );
  const owners = new Map(
    (codes.length
      ? await query
          .select()
          .from(sourceOccurrence)
          .where(inArray(sourceOccurrence.shortcode, codes))
      : []
    ).map((owner) => [owner.shortcode, owner]),
  );
  // The history predicate aliases its own occurrence join as `owner`.
  const checked = requestedRows(
    [...owners.values()].map((owner) => ({
      id: owner.id,
      accepted: owner.acceptedTransactionId,
    })),
    { id: "uuid", accepted: "uuid" },
    "checked",
  );
  const history = new Map(
    owners.size
      ? (
          await query.execute<{ id: string; held: boolean }>(
            sql`SELECT ${checked.col("id")}::text AS id, ${sourceOccurrenceHasUnresolvedHistory(checked.col("id"), checked.col("accepted"))} AS held
            FROM ${checked.from}`,
          )
        ).rows.map((row) => [row.id, row.held])
      : [],
  );
  const aliasRefs = uniqBy(
    entries.flatMap((entry) => {
      const have = retainedKeys(entry.exceptTransactionId);
      return entry.refs.filter(
        (ref) => !occurrenceCode(ref).success && !have.has(refKey(ref)),
      );
    }),
    refKey,
  );
  const wantedAliases = requestedRows(
    aliasRefs.map((ref) => ({ source: ref.source, value: ref.externalId })),
    { source: "text", value: "text" },
    "wanted",
  );
  const aliased = new Set(
    (aliasRefs.length
      ? await query
          .selectDistinct({
            source: financialEvidenceAlias.source,
            externalId: financialEvidenceAlias.value,
          })
          .from(financialEvidenceAlias)
          .where(
            and(
              sql`(${financialEvidenceAlias.source}, ${financialEvidenceAlias.value}) IN (SELECT ${wantedAliases.col("source")}, ${wantedAliases.col("value")} FROM ${wantedAliases.from})`,
              or(
                isNotNull(financialEvidenceAlias.observationId),
                sql`(${financialEvidenceAlias.deletedAt} IS NULL AND EXISTS(SELECT 1 FROM "FinancialTransaction" bound WHERE bound.id=${financialEvidenceAlias.historicalTransactionId} AND ${notDeleted("bound")}))`,
              ),
            ),
          )
      : []
    ).map(refKey),
  );
  for (const { refs, exceptTransactionId } of entries) {
    const have = retainedKeys(exceptTransactionId);
    for (const ref of refs) {
      const code = occurrenceCode(ref);
      if (code.success) {
        const owner = owners.get(code.data);
        // Retaining an existing reservation is not a fresh acceptance, even after withdrawal or replacement.
        if (
          owner?.source === ref.source &&
          owner.acceptedTransactionId === exceptTransactionId &&
          have.has(refKey(ref))
        )
          continue;
        if (
          !owner ||
          owner.source !== ref.source ||
          owner.deletedAt !== null ||
          owner.reviewState !== "ready" ||
          owner.currentObservationId === null ||
          owner.withdrawnAt !== null ||
          owner.supersededByOccurrenceId !== null ||
          owner.replacementObservationId !== null ||
          (owner.acceptedTransactionId !== null &&
            owner.acceptedTransactionId !== exceptTransactionId)
        ) {
          return refuse(
            "The proven occurrence is unavailable or has a different accepted owner. Refresh its source review.",
          );
        }
        if (history.get(owner.id))
          refuse(
            "Unresolved historical bindings require an explicit ownership review before accepting this source occurrence.",
          );
        continue;
      }
      if (have.has(refKey(ref))) continue;
      // Retired and ambiguous bindings block fresh actions too; alias uniqueness never proves ownership.
      if (aliased.has(refKey(ref)) || /^v[123]:/.test(ref.externalId))
        refuse(
          "Retained source evidence requires an explicit identity and ownership review before it can authorize a new transaction.",
        );
    }
  }
}

type AcceptedSourceChanges = {
  aliasIds: string[];
  before: (typeof sourceOccurrence.$inferSelect)[];
  after: (typeof sourceOccurrence.$inferSelect)[];
};

/**
 * The caller holds every affected occurrence and target lock. Aliases are
 * provenance only. One owner read, one release and one acceptance statement
 * across every transaction. An occurrence named
 * by two transactions refuses before any write.
 */
export async function replaceFinancialSourceRefsFor(
  tx: RepositoryQueryTransaction,
  entries: readonly { transactionId: string; refs: readonly SourceRef[] }[],
): Promise<AcceptedSourceChanges> {
  if (!entries.length) return { before: [], after: [], aliasIds: [] };
  const query = repositoryQueries(tx);
  const ids = entries.map((entry) =>
    parseEntityId("financialTransaction", entry.transactionId),
  );
  if (new Set(ids).size !== ids.length)
    throw new Error("One source ref replacement names a transaction twice");
  const transactions = new Map(
    (
      await query
        .select()
        .from(financialTransaction)
        .where(
          and(
            inArray(financialTransaction.id, ids),
            notDeleted(financialTransaction),
          ),
        )
    )
      .map(transactionDollars)
      .map((row) => [row.id, row]),
  );
  if (ids.some((id) => !transactions.has(id)))
    return refuse("The accepted transaction is no longer live.");
  const currentById = await financialSourceRefsFor(tx, ids);
  const codesByEntry = entries.map(
    (entry) =>
      new Set<string>(
        entry.refs.flatMap((ref) => {
          const code = occurrenceCode(ref);
          return code.success ? [code.data] : [];
        }),
      ),
  );
  const ownerOf = new Map<string, (typeof ids)[number]>();
  for (const [index, codes] of codesByEntry.entries())
    for (const code of codes) {
      if (ownerOf.has(code))
        refuse(
          "The proven occurrence is unavailable or has a different accepted owner. Refresh its source review.",
        );
      ownerOf.set(code, ids[index]!);
    }
  const owners = ownerOf.size
    ? await query
        .select()
        .from(sourceOccurrence)
        .where(inArray(sourceOccurrence.shortcode, [...ownerOf.keys()]))
    : [];
  const addedOwners = owners.filter(
    (owner) => owner.acceptedTransactionId !== ownerOf.get(owner.shortcode),
  );
  const headIds = uniq(
    addedOwners.flatMap((owner) =>
      owner.currentObservationId ? [owner.currentObservationId] : [],
    ),
  );
  const heads = new Map(
    (headIds.length
      ? await query
          .select()
          .from(sourceTransactionRecord)
          .where(
            and(
              inArray(sourceTransactionRecord.id, headIds),
              notDeleted(sourceTransactionRecord),
            ),
          )
      : []
    ).map((head) => [head.id, head]),
  );
  for (const owner of addedOwners) {
    const transaction = transactions.get(ownerOf.get(owner.shortcode)!)!;
    const head = owner.currentObservationId
      ? heads.get(owner.currentObservationId)
      : undefined;
    if (
      !head ||
      owner.accountId !== transaction.accountId ||
      head.amount !== financialEvidenceAmountMinor(transaction.amount)
    )
      refuse(
        "The current source amount or resolved account differs from the accepted transaction. Review the current facts.",
      );
  }
  await assertFinancialSourceRefsAvailableFor(
    tx,
    entries.map((entry) => ({
      refs: entry.refs,
      exceptTransactionId: entry.transactionId,
    })),
  );
  const previousOwners = await query
    .select()
    .from(sourceOccurrence)
    .where(inArray(sourceOccurrence.acceptedTransactionId, ids));
  const removedOwners = previousOwners.filter(
    (owner) =>
      !codesByEntry[ids.indexOf(owner.acceptedTransactionId!)]!.has(
        owner.shortcode,
      ),
  );
  const releasing = requestedRows(
    removedOwners.map((owner) => ({
      id: owner.id,
      accepted: owner.acceptedTransactionId,
    })),
    { id: "uuid", accepted: "uuid" },
    "releasing",
  );
  const released = removedOwners.length
    ? await query
        .update(sourceOccurrence)
        .set({
          acceptedTransactionId: null,
          version: sql`${sourceOccurrence.version}+1`,
        })
        .where(
          sql`(${sourceOccurrence.id}, ${sourceOccurrence.acceptedTransactionId}) IN (SELECT ${releasing.col("id")}, ${releasing.col("accepted")} FROM ${releasing.from})`,
        )
        .returning()
    : [];
  const admitted = addedOwners.length
    ? await query
        .update(sourceOccurrence)
        .set({
          acceptedTransactionId: sql`CASE ${sourceOccurrence.id} ${sql.join(
            addedOwners.map(
              (owner) =>
                sql`WHEN ${owner.id}::uuid THEN ${ownerOf.get(owner.shortcode)!}::uuid`,
            ),
            sql` `,
          )} END`,
          version: sql`${sourceOccurrence.version}+1`,
        })
        .where(
          and(
            inArray(
              sourceOccurrence.id,
              addedOwners.map((owner) => owner.id),
            ),
            isNull(sourceOccurrence.acceptedTransactionId),
          ),
        )
        .returning()
    : [];
  if (
    released.length !== removedOwners.length ||
    admitted.length !== addedOwners.length
  )
    refuse(
      "Accepted source ownership changed while applying the review; refresh and retry.",
    );
  const added: { ref: SourceRef; id: (typeof ids)[number] }[] = [];
  const retiredAliases: string[] = [];
  let refsDropped = false;
  for (const [index, entry] of entries.entries()) {
    const id = ids[index]!;
    const current = currentById.get(id) ?? [];
    const wanted = new Set(entry.refs.map(refKey));
    const have = new Set(current.map(refKey));
    for (const removed of current.filter(
      (ref) => !wanted.has(refKey(ref)) && !occurrenceCode(ref).success,
    )) {
      const retired = await query
        .update(financialEvidenceAlias)
        .set({ deletedAt: new Date() })
        .where(
          and(
            eq(financialEvidenceAlias.historicalTransactionId, id),
            eq(financialEvidenceAlias.source, removed.source),
            eq(financialEvidenceAlias.value, removed.externalId),
            notDeleted(financialEvidenceAlias),
          ),
        )
        .returning({ id: financialEvidenceAlias.id });
      retiredAliases.push(...retired.map(({ id }) => id));
    }
    for (const ref of entry.refs)
      if (!have.has(refKey(ref)) && !occurrenceCode(ref).success)
        added.push({ ref, id });
    if (current.some((ref) => !wanted.has(refKey(ref)))) refsDropped = true;
  }
  const inserted = added.length
    ? await insertTransactionRefAliases(tx, added)
    : [];
  if (added.length || removedOwners.length || addedOwners.length || refsDropped)
    await recordChange(tx, {
      kind: "source",
      categories: ["financialTransaction"],
    });
  return {
    before: [...removedOwners, ...addedOwners],
    after: [...released, ...admitted],
    aliasIds: [...retiredAliases, ...inserted],
  };
}

/** Explicit non-occurrence references are provenance aliases on their transaction. */
async function insertTransactionRefAliases(
  tx: RepositoryQueryTransaction,
  added: readonly { ref: SourceRef; id: FinancialTransactionId }[],
) {
  await ensureExternalSources(
    tx,
    added.map(({ ref }) => ref.source),
  );
  try {
    const inserted = await repositoryQueries(tx)
      .insert(financialEvidenceAlias)
      .values(
        added.map(({ ref, id }) => ({
          source: ref.source,
          kind: "transaction_ref",
          value: ref.externalId,
          historicalTransactionId: id,
          provenanceKey: `manual:${randomUUID()}`,
          provenance: { kind: "explicit_transaction_reference" },
          scopeEvidence: {},
        })),
      )
      .returning({ id: financialEvidenceAlias.id });
    return inserted.map(({ id }) => id);
  } catch (error) {
    if (
      findPgError(error)?.constraint ===
      "FinancialEvidenceAlias_live_manual_reference_key"
    )
      refuse(
        "Another transaction accepted this explicit reference while the reviewed write was waiting.",
      );
    throw error;
  }
}

type FreshSourceEntry = {
  refs: readonly SourceRef[];
  accountId: string;
  /** Dollars, as the transaction will store them. */
  amount: number;
};

const UNAVAILABLE_OCCURRENCE =
  "The proven occurrence is unavailable or has a different accepted owner. Refresh its source review.";

/**
 * Before a fresh create: row-lock every named occurrence and prove, in one
 * statement, what `assertFinancialSourceRefsAvailableFor` and
 * `replaceFinancialSourceRefsFor` prove for a new owner: available, no
 * unresolved history, current head on the transaction's account and amount,
 * and no occurrence named twice. Explicit references keep the alias checks
 * and refuse outright. Each entry gets its first occurrence refusal in
 * today's check order (availability, then repeats, then current facts);
 * `refusal` names the one a whole-set create reports.
 */
export async function lockFreshFinancialSources(
  tx: RepositoryQueryTransaction,
  entries: readonly FreshSourceEntry[],
) {
  const aliasEntries = entries.flatMap((entry) => {
    const refs = entry.refs.filter((ref) => !occurrenceCode(ref).success);
    return refs.length ? [{ refs }] : [];
  });
  if (aliasEntries.length)
    await lockFinancialEvidenceKeys(
      tx,
      "transaction-ref",
      aliasEntries.flatMap(({ refs }) => refs.map(refKey)),
    );
  const codesOf = (refs: readonly SourceRef[]) =>
    uniq(
      refs.flatMap((ref) => {
        const code = occurrenceCode(ref);
        return code.success ? [code.data] : [];
      }),
    );
  const codes = uniq(entries.flatMap((entry) => codesOf(entry.refs)));
  const locked = codes.length
    ? await repositoryQueries(tx)
        .select({
          occurrence: sourceOccurrence,
          held: sql<boolean>`${sourceOccurrenceHasUnresolvedHistory(sql`${sourceOccurrence.id}`, sql`${sourceOccurrence.acceptedTransactionId}`)}`,
          headAmount: sourceTransactionRecord.amount,
        })
        .from(sourceOccurrence)
        .leftJoin(
          sourceTransactionRecord,
          and(
            eq(
              sourceTransactionRecord.id,
              sourceOccurrence.currentObservationId,
            ),
            notDeleted(sourceTransactionRecord),
          ),
        )
        .where(inArray(sourceOccurrence.shortcode, codes))
        .orderBy(asc(sourceOccurrence.id))
        .for("update", { of: sourceOccurrence })
    : [];
  // A head joined before an occurrence-lock wait can be an older READ COMMITTED snapshot.
  // Removal takes the occurrence first, so re-read and lock the live heads after that wait.
  const liveHeads = locked.length
    ? await repositoryQueries(tx)
        .select({
          id: sourceTransactionRecord.id,
          amount: sourceTransactionRecord.amount,
        })
        .from(sourceTransactionRecord)
        .where(
          and(
            inArray(
              sourceTransactionRecord.id,
              locked.flatMap((row) =>
                row.occurrence.currentObservationId
                  ? [row.occurrence.currentObservationId]
                  : [],
              ),
            ),
            notDeleted(sourceTransactionRecord),
          ),
        )
        .orderBy(sourceTransactionRecord.id)
        .for("update")
    : [];
  const owners = new Map(
    locked.map(
      (row) =>
        [
          row.occurrence.shortcode,
          {
            ...row,
            headAmount:
              liveHeads.find(
                (head) => head.id === row.occurrence.currentObservationId,
              )?.amount ?? null,
          },
        ] as const,
    ),
  );
  const available = (ref: SourceRef) => {
    const code = occurrenceCode(ref);
    if (!code.success) return null;
    const owner = owners.get(code.data)?.occurrence;
    if (
      !owner ||
      owner.source !== ref.source ||
      owner.deletedAt !== null ||
      owner.reviewState !== "ready" ||
      owner.currentObservationId === null ||
      owner.withdrawnAt !== null ||
      owner.supersededByOccurrenceId !== null ||
      owner.replacementObservationId !== null ||
      owner.acceptedTransactionId !== null
    )
      return UNAVAILABLE_OCCURRENCE;
    return owners.get(code.data)!.held
      ? "Unresolved historical bindings require an explicit ownership review before accepting this source occurrence."
      : null;
  };
  const current = (entry: FreshSourceEntry) => {
    for (const code of codesOf(entry.refs)) {
      const { occurrence, headAmount } = owners.get(code)!;
      if (
        headAmount === null ||
        occurrence.accountId !== entry.accountId ||
        headAmount !== financialEvidenceAmountMinor(entry.amount)
      )
        return "The current source amount or resolved account differs from the accepted transaction. Review the current facts.";
    }
    return null;
  };
  const named = new Set<string>();
  const ranked = entries.map((entry) => {
    const availability = entry.refs.map(available).find(Boolean);
    const codes = codesOf(entry.refs);
    const repeated = codes.some((code) => named.has(code));
    for (const code of codes) named.add(code);
    if (availability) return { rank: 0, message: availability };
    if (repeated) return { rank: 1, message: UNAVAILABLE_OCCURRENCE };
    const changed = current(entry);
    return changed ? { rank: 2, message: changed } : null;
  });
  if (aliasEntries.length && ranked.every((entry) => entry?.rank !== 0))
    await assertFinancialSourceRefsAvailableFor(tx, aliasEntries);
  const first = ranked.reduce<{ rank: number; message: string } | null>(
    (best, entry) =>
      entry && (!best || entry.rank < best.rank) ? entry : best,
    null,
  );
  return {
    owners: new Map(
      locked.map((row) => [row.occurrence.shortcode, row.occurrence] as const),
    ),
    refusals: ranked.map((entry) => entry?.message ?? null),
    refusal: first?.message ?? null,
  };
}

/** A refusal `lockFreshFinancialSources` reported, as the source-ref conflict. */
export const refuseFreshFinancialSource = (message: string): never =>
  refuse(message);

/**
 * After the fresh insert: accept every locked occurrence for its new owner
 * with one compare-and-set, and record explicit references as aliases.
 */
export async function acceptFreshFinancialSources(
  tx: RepositoryQueryTransaction,
  created: readonly {
    transactionId: FinancialTransactionId;
    refs: readonly SourceRef[];
  }[],
  owners: Awaited<ReturnType<typeof lockFreshFinancialSources>>["owners"],
): Promise<AcceptedSourceChanges> {
  const accepting = created.flatMap(({ transactionId, refs }) =>
    uniqBy(
      refs.flatMap((ref) => {
        const code = occurrenceCode(ref);
        return code.success ? [owners.get(code.data)!] : [];
      }),
      (owner) => owner.id,
    ).map((owner) => ({ owner, transactionId })),
  );
  const admitted = accepting.length
    ? await repositoryQueries(tx)
        .update(sourceOccurrence)
        .set({
          acceptedTransactionId: sql`CASE ${sourceOccurrence.id} ${sql.join(
            accepting.map(
              ({ owner, transactionId }) =>
                sql`WHEN ${owner.id}::uuid THEN ${transactionId}::uuid`,
            ),
            sql` `,
          )} END`,
          version: sql`${sourceOccurrence.version}+1`,
        })
        .where(
          and(
            inArray(
              sourceOccurrence.id,
              accepting.map(({ owner }) => owner.id),
            ),
            isNull(sourceOccurrence.acceptedTransactionId),
          ),
        )
        .returning()
    : [];
  if (admitted.length !== accepting.length)
    refuse(
      "Accepted source ownership changed while applying the review; refresh and retry.",
    );
  const aliases = created.flatMap(({ transactionId, refs }) =>
    uniqBy(
      refs.filter((ref) => !occurrenceCode(ref).success),
      refKey,
    ).map((ref) => ({ ref, id: transactionId })),
  );
  const aliasIds = aliases.length
    ? await insertTransactionRefAliases(tx, aliases)
    : [];
  if (accepting.length || aliases.length)
    await recordChange(tx, {
      kind: "source",
      categories: ["financialTransaction"],
    });
  return {
    before: accepting.map(({ owner }) => owner),
    after: admitted,
    aliasIds,
  };
}

const refGroup = z.object({ source: z.string(), value: z.string() });
export const transactionRefKeeper = refGroup.extend({
  claimantIds: z.array(z.uuid()).min(2),
  keeperId: z.uuid(),
});

export const transactionRefScope = (source: SQL, value: SQL) =>
  sql`${refPrefix} || encode(convert_to(jsonb_build_array(${source}, ${value})::text, 'UTF8'), 'hex')`;

/** Observation aliases are retained evidence, including tombstones. */
export const transactionRefClaimants = (source: SQL, value: SQL) => sql`
    SELECT DISTINCT ft.id, ft.shortcode
    FROM "FinancialEvidenceAlias" a
    JOIN "FinancialTransaction" ft ON ft.id = a."historicalTransactionId" AND ${notDeleted("ft")}
    WHERE a.source = ${source} AND a.value = ${value} AND a.kind = 'transaction_ref'
      AND ${notDeleted("a")}
      -- includes-deleted: retained observation aliases remain evidence.
      AND NOT EXISTS (
        SELECT 1 FROM "FinancialEvidenceAlias" o
        WHERE o.source = a.source AND o.value = a.value AND o."observationId" IS NOT NULL
      )`;

export async function loadTransactionRefKeeper(
  tx: RepositoryQueryInput,
  answer: z.output<typeof transactionRefKeeper>,
  memberPartyId: string | null,
): Promise<{ id: string; accessible: boolean; key: string }[]> {
  const { rows } = await repositoryQueries(tx).execute<{
    id: string;
    accessible: boolean;
    key: string;
  }>(sql`
      SELECT c.id, (account."ledgerPartyId" = ${memberPartyId}::uuid) IS TRUE AS accessible,
        ${transactionRefScope(sql`(${answer.source}::text)`, sql`(${answer.value}::text)`)} AS key
      FROM (${transactionRefClaimants(sql`${answer.source}`, sql`${answer.value}`)}) c
      JOIN "FinancialTransaction" ft ON ft.id = c.id
      LEFT JOIN "FinancialAccount" account ON account.id = ft."accountId" AND ${notDeleted("account")}
      ORDER BY c.id`);
  return rows;
}

export async function retireTransactionRefClaims(
  tx: RepositoryQueryInput,
  answer: z.output<typeof transactionRefKeeper>,
): Promise<{ id: string; transactionId: string }[]> {
  const { rows } = await repositoryQueries(tx).execute<{
    id: string;
    transactionId: string;
  }>(sql`
      UPDATE "FinancialEvidenceAlias" a SET "deletedAt" = now()
      WHERE a.source = ${answer.source} AND a.value = ${answer.value} AND a.kind = 'transaction_ref'
        AND a."historicalTransactionId" = ANY(${uuidArrayParam(answer.claimantIds)})
        AND a."historicalTransactionId" <> ${answer.keeperId}::uuid AND ${notDeleted("a")}
      RETURNING a.id, a."historicalTransactionId" AS "transactionId"`);
  return rows;
}
