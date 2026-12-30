import { entityRefKey } from "@cubby/schemas/entity";
import { toPublicImpact } from "@cubby/schemas/entity-integrity";
import type { ExpenseId, LedgerTransferId } from "@cubby/schemas/identifiers";
import {
  ledgerSourceClaimNormalizedEvidence,
  type LedgerSourceClaimInput,
} from "@cubby/schemas/ledger-transfer-fields";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, sql } from "drizzle-orm";
import { countBy, groupBy, isEqual } from "es-toolkit";

import {
  moneyPatchSql,
  rethrowMoneyRefusal,
  type MoneyPatch,
} from "~/domains/financial-transaction/server/repo/money-patches";
import type { DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerSourceClaim } from "~/server/db/schema";
import {
  AppError,
  createAppError,
  createBlockedError,
} from "~/server/errors/app-error";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { lookupShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";

const SOURCE_KEY_VERSION = 1;

const digestKey = async (payload: readonly unknown[]) =>
  `v${SOURCE_KEY_VERSION}:${await sha256Hex(JSON.stringify(payload))}`;

// The evidence is hashed in `ledgerSourceClaimNormalizedEvidence` key order, the
// order it had when the key was first made; a stored jsonb value is reordered.
const evidenceKey = (
  source: string,
  evidence: LedgerSourceClaimInput["normalizedEvidence"],
) =>
  digestKey([
    SOURCE_KEY_VERSION,
    source,
    ledgerSourceClaimNormalizedEvidence.parse(evidence),
  ]);

type ResolvedKey = { key: string; version: number };

async function newClaimKey(
  claim: LedgerSourceClaimInput,
): Promise<ResolvedKey> {
  // Provider identities are stable, but still external identifiers: hash the
  // source namespace and provider id rather than storing either in sourceKey.
  const key = claim.providerId
    ? await digestKey([
        SOURCE_KEY_VERSION,
        claim.source,
        "provider",
        claim.providerId,
      ])
    : await evidenceKey(claim.source, claim.normalizedEvidence);
  return { key, version: SOURCE_KEY_VERSION };
}

type ClaimOwner =
  | {
      expenseId: ExpenseId;
      ledgerTransferId?: never;
      targetAmount: number | null;
    }
  | {
      ledgerTransferId: LedgerTransferId;
      expenseId?: never;
      targetAmount: number;
    };

type ClaimOwnerReference =
  | { expenseId: ExpenseId; ledgerTransferId?: never }
  | { ledgerTransferId: LedgerTransferId; expenseId?: never };

const isExpenseOwner = (
  owner: ClaimOwner | ClaimOwnerReference,
): owner is Extract<
  ClaimOwner | ClaimOwnerReference,
  { expenseId: ExpenseId }
> => owner.expenseId !== undefined;

const exactClaimAmount = (amount: number | null): bigint => {
  if (amount !== null) {
    try {
      return moneyToMinor(amount);
    } catch {
      // SILENT: Replace the conversion failure with the owning source-claim constraint below.
    }
  }
  throw createAppError(
    "CONSTRAINT_VIOLATION",
    "The source claim target amount must be an exact, supported whole-cent amount.",
  );
};

const sameAmount = (left: number | null, right: number | null) =>
  left === null || right === null
    ? left === right
    : exactClaimAmount(left) === exactClaimAmount(right);

const assertClaimAmounts = (
  targetAmount: number | null,
  claims: readonly LedgerSourceClaimInput[],
): bigint | null => {
  if (claims.length === 0) return null;
  if (targetAmount === null) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "An Expense needs a cost before it can claim normalized source evidence.",
    );
  }
  const targetAmountMinor = exactClaimAmount(targetAmount);
  for (const claim of claims) {
    const matches =
      exactClaimAmount(claim.normalizedEvidence.amount) === targetAmountMinor;
    if ((claim.reconciliation.decision === "amounts_match") === matches) {
      continue;
    }
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      matches
        ? "Matching source and target amounts require the amounts_match decision."
        : "A source/target amount mismatch requires accept_target_amount with a note.",
    );
  }
  return targetAmountMinor;
};

/**
 * A claim's reconciliation decision is about the target amount captured when
 * the claim was made. Once that amount changes, omission cannot mean "leave
 * the nested set alone": doing so would preserve a stale amounts_match (or a
 * stale reviewed mismatch). The caller must replace or clear the claims.
 */
export async function assertExplicitSourceClaimsForAmountChange(
  tx: DrizzleTransaction,
  owner: ClaimOwnerReference,
  previousAmount: number | null,
  nextAmount: number | null,
  sourceClaims: readonly LedgerSourceClaimInput[] | null | undefined,
): Promise<void> {
  if (sourceClaims !== undefined || previousAmount === nextAmount) return;

  const [claim] = await tx
    .select({ id: ledgerSourceClaim.id })
    .from(ledgerSourceClaim)
    .where(and(ownerClaims(owner), notDeleted(ledgerSourceClaim)))
    .limit(1);
  if (!claim || sameAmount(previousAmount, nextAmount)) return;

  const target = isExpenseOwner(owner) ? "Expense cost" : "transfer amount";
  throw createAppError(
    "CONSTRAINT_VIOLATION",
    `Changing the ${target} while source claims exist requires sourceClaims to be replaced or cleared explicitly.`,
  );
}

const ownerClaims = (owner: ClaimOwnerReference) =>
  isExpenseOwner(owner)
    ? eq(ledgerSourceClaim.expenseId, owner.expenseId)
    : eq(ledgerSourceClaim.ledgerTransferId, owner.ledgerTransferId);

/**
 * A claim sent with a `sourceKey` is an edit of a claim this record already
 * holds. The key is a hash, so whether it came from a provider id or from the
 * evidence is recovered by re-hashing the stored evidence: if that reproduces
 * the stored key the claim is evidence-keyed, and an evidence edit re-hashes it
 * to its new key in this one replacement (the old row retires with it);
 * otherwise it is provider-keyed and keeps its key through an evidence edit, so
 * the provider id still resolves to this claim. A key the record does not hold
 * is refused (it could otherwise adopt another record's, or a retired,
 * identity). A kept key keeps the stored row's `sourceKeyVersion`.
 */
async function resolveClaimKeys(
  held: readonly ClaimRow[],
  claims: readonly LedgerSourceClaimInput[],
): Promise<ResolvedKey[]> {
  const heldByIdentity = new Map(held.map((row) => [identity(row), row]));
  const resolved = await Promise.all(
    claims.map(async (claim): Promise<ResolvedKey> => {
      if (claim.sourceKey === undefined) return newClaimKey(claim);
      const row = heldByIdentity.get(
        identity({ source: claim.source, sourceKey: claim.sourceKey }),
      );
      if (!row)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Source claim identity ${claim.source}/${claim.sourceKey} is not held by this record. Send a new claim without sourceKey instead.`,
        );
      const kept = { key: row.sourceKey, version: row.sourceKeyVersion };
      if (isEqual(row.normalizedEvidence, claim.normalizedEvidence))
        return kept;
      const evidenceKeyed =
        row.sourceKeyVersion === SOURCE_KEY_VERSION &&
        (await evidenceKey(row.source, row.normalizedEvidence)) ===
          row.sourceKey;
      return evidenceKeyed
        ? {
            key: await evidenceKey(claim.source, claim.normalizedEvidence),
            version: SOURCE_KEY_VERSION,
          }
        : kept;
    }),
  );
  const seen = new Set<string>();
  for (const [index, { key }] of resolved.entries()) {
    const id = identity({ source: claims[index]!.source, sourceKey: key });
    if (seen.has(id))
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Source claims must not repeat an identity: ${claims[index]!.source}/${key}.`,
      );
    seen.add(id);
  }
  return resolved;
}

export async function replaceLedgerSourceClaims(
  tx: DrizzleTransaction,
  owner: ClaimOwner,
  claims: readonly LedgerSourceClaimInput[],
): Promise<void> {
  return replaceLedgerSourceClaimSets(tx, [{ owner, claims }]);
}

type ClaimRow = typeof ledgerSourceClaim.$inferSelect;
type Replacement = {
  owner: ClaimOwner;
  claims: readonly LedgerSourceClaimInput[];
  shortcode?: string;
};
const ownerKey = (row: ClaimOwner | ClaimRow) =>
  row.expenseId
    ? "expense:" + row.expenseId
    : "transfer:" + row.ledgerTransferId;
const identity = (row: { source: string; sourceKey: string }) =>
  row.source + "\0" + row.sourceKey;

async function resolveReplacement(
  { owner, claims }: Replacement,
  held: ClaimRow[],
) {
  const { targetAmount } = owner;
  const keys = await resolveClaimKeys(held, claims);
  const targetAmountMinor = assertClaimAmounts(targetAmount, claims);
  return claims.map((claim, index) => {
    const { key, version } = keys[index]!;
    return {
      expenseId: isExpenseOwner(owner) ? owner.expenseId : null,
      ledgerTransferId: isExpenseOwner(owner) ? null : owner.ledgerTransferId,
      source: claim.source,
      sourceKey: key,
      sourceKeyVersion: version,
      normalizedEvidence: claim.normalizedEvidence,
      targetAmountMinor: targetAmountMinor!,
      reconciliationDecision: claim.reconciliation.decision,
      reconciliationNote:
        claim.reconciliation.decision === "accept_target_amount"
          ? claim.reconciliation.note
          : null,
      deletedAt: null,
    };
  });
}

async function refuseConflicts(
  tx: DrizzleTransaction,
  conflicting: ClaimRow[],
) {
  const owners = conflicting.map((row) =>
    row.expenseId
      ? { entity: "expense" as const, id: row.expenseId }
      : { entity: "ledgerTransfer" as const, id: row.ledgerTransferId! },
  );
  const shortcodes = await lookupShortcodes(tx, owners);
  const publicIdByOwnerId = new Map(
    owners.flatMap((owner) => {
      const shortcode = shortcodes.get(entityRefKey(owner.entity, owner.id));
      return shortcode ? [[owner.id, shortcode] as const] : [];
    }),
  );
  const byTargetId = countBy(owners, ({ id }) => id);
  const blocker = toPublicImpact(
    {
      code: "source-claim-already-owned",
      effect: "block",
      label: "source claim owner",
      description:
        "An active ledger record already owns one or more requested source claims.",
      total: conflicting.length,
      byTargetId,
    },
    publicIdByOwnerId,
    "throw",
  );
  throw createBlockedError(
    "LEDGER_SOURCE_CLAIM_CONFLICT",
    "A source claim is already attached to a different ledger record.",
    [blocker],
  );
}

async function forOwner<T>(item: Replacement, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    rethrowMoneyRefusal(item.shortcode, error);
  }
}

// Callers hold the money gate. Repeated owners need to re-read their own
// previous replacement, including any re-keyed evidence.
export async function replaceLedgerSourceClaimSets(
  tx: DrizzleTransaction,
  items: readonly Replacement[],
): Promise<void> {
  if (!items.length) return;
  if (
    new Set(items.map((item) => ownerKey(item.owner))).size !== items.length
  ) {
    for (const item of items) await replaceLedgerSourceClaimSets(tx, [item]);
    return;
  }
  const expenses = items.flatMap(({ owner }) =>
    owner.expenseId ? [owner.expenseId] : [],
  );
  const transfers = items.flatMap(({ owner }) =>
    owner.ledgerTransferId ? [owner.ledgerTransferId] : [],
  );
  const current = await tx
    .select()
    .from(ledgerSourceClaim)
    .where(
      and(
        notDeleted(ledgerSourceClaim),
        sql`(${ledgerSourceClaim.expenseId} = ANY(${textArrayParam(expenses)}::uuid[]) OR ${ledgerSourceClaim.ledgerTransferId} = ANY(${textArrayParam(transfers)}::uuid[]))`,
      ),
    );
  const held = groupBy(current, ownerKey);
  const sets = [];
  // A later invalid reconciliation must not mask an earlier ownership conflict.
  let invalid: AppError | undefined;
  for (const item of items) {
    const rows = held[ownerKey(item.owner)] ?? [];
    try {
      const wanted = await forOwner(item, () => resolveReplacement(item, rows));
      sets.push({ item, rows, wanted });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      invalid = error;
      break;
    }
  }
  // Reserve once per key, with the first claimant as the initial owner.
  // Lock existing rows including tombstones in the same order as insertion.
  const reservations = sets.flatMap((set) => set.wanted);
  const locked = new Map<string, ClaimRow>();
  if (reservations.length) {
    await ensureExternalSources(
      tx,
      reservations.map((row) => row.source).sort(),
    );
    const json = JSON.stringify(
      reservations.map((row) => ({
        ...row,
        targetAmountMinor: String(row.targetAmountMinor),
      })),
    );
    await tx.execute(sql`
      INSERT INTO "LedgerSourceClaim" (
        "expenseId", "ledgerTransferId", source, "sourceKey", "sourceKeyVersion",
        "normalizedEvidence", "targetAmountMinor", "reconciliationDecision", "reconciliationNote"
      )
      SELECT DISTINCT ON (source, "sourceKey")
        "expenseId", "ledgerTransferId", source, "sourceKey", "sourceKeyVersion",
        "normalizedEvidence", "targetAmountMinor", "reconciliationDecision", "reconciliationNote"
      FROM jsonb_populate_recordset(NULL::"LedgerSourceClaim", ${json}::jsonb) WITH ORDINALITY
      ORDER BY source, "sourceKey", ordinality
      ON CONFLICT (source, "sourceKey") DO NOTHING`);
    // includes-deleted: the unique key belongs to the tombstone until revival.
    const rows = await tx
      .select()
      .from(ledgerSourceClaim)
      .where(
        sql`(${ledgerSourceClaim.source},${ledgerSourceClaim.sourceKey}) IN (SELECT source,"sourceKey" FROM jsonb_to_recordset(${json}::jsonb) AS keys(source text,"sourceKey" text))`,
      )
      .orderBy(ledgerSourceClaim.source, ledgerSourceClaim.sourceKey)
      .for("update");
    for (const row of rows) locked.set(identity(row), row);
  }
  const patches = new Map<string, MoneyPatch>();
  for (const { item, rows, wanted } of sets) {
    const existing = wanted.map((values) => {
      const row = locked.get(identity(values));
      if (!row)
        throw new Error(
          "A reserved ledger source claim could not be read back.",
        );
      return row;
    });
    const conflicting = existing.filter(
      (row) => row.deletedAt === null && ownerKey(row) !== ownerKey(item.owner),
    );
    if (conflicting.length)
      await forOwner(item, () => refuseConflicts(tx, conflicting));
    const keep = new Set(wanted.map(identity));
    for (const row of rows) {
      if (keep.has(identity(row))) continue;
      const deletedAt = new Date();
      patches.set(row.id, {
        id: row.id,
        values: { deletedAt, updatedAt: deletedAt },
      });
      // A later owner may revive this key, never the reverse.
      locked.set(identity(row), { ...row, deletedAt });
    }
    for (const [index, values] of wanted.entries()) {
      const row = existing[index]!;
      if (
        row.deletedAt === null &&
        row.sourceKeyVersion === values.sourceKeyVersion &&
        isEqual(row.normalizedEvidence, values.normalizedEvidence) &&
        row.targetAmountMinor === values.targetAmountMinor &&
        row.reconciliationDecision === values.reconciliationDecision &&
        row.reconciliationNote === values.reconciliationNote
      )
        continue;
      patches.set(row.id, {
        id: row.id,
        values: { ...values, updatedAt: new Date() },
      });
      locked.set(identity(row), { ...row, ...values });
    }
  }
  if (invalid) throw invalid;
  if (patches.size)
    await tx.execute(moneyPatchSql(ledgerSourceClaim, [...patches.values()]));
}
