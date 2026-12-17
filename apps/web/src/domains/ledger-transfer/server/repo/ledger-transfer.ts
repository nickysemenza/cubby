import type { ActorContext } from "@cubby/schemas/context";
import {
  type LedgerTransferCreateInput,
  type LedgerTransferUpdateData,
} from "@cubby/schemas/entities/ledgerTransfer";
import { ledgerTransferRawOut as rawLedgerTransferOut } from "@cubby/schemas/entity-contracts/ledgerTransfer";
import type { LedgerTransferShortcode } from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { LedgerSourceClaimOut } from "@cubby/schemas/ledger-transfer-fields";
import { minorToMoney } from "@cubby/schemas/values/money";
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import { financialEvidenceAmountMinor } from "~/domains/financial-transaction/server/repo/financial-evidence";
import { rethrowMoneyRefusal } from "~/domains/financial-transaction/server/repo/money-patches";
import { lockLedgerPartiesForReference } from "~/domains/ledger-party/server/repo/ledger-party-reference";
import {
  assertExplicitSourceClaimsForAmountChange,
  replaceLedgerSourceClaims,
  replaceLedgerSourceClaimSets,
} from "~/domains/ledger-party/server/repo/ledger-source-claim";
import {
  ledgerTransferRepositoryReadSchema,
  ledgerTransferSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.ledgerTransfer.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer, related } from "~/server/db/helpers/related";
import { acquireMoneyLock } from "~/server/db/money-lock";
import {
  financialAccount,
  financialTransaction,
  ledgerParty,
  ledgerTransfer,
} from "~/server/db/schema";
import {
  type MutationReceipt,
  readMutationById,
} from "~/server/entity-kernel/repo/mutation-writer";
import {
  asActor,
  createEntityCrud,
  defineMutationWriter,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";
import { AppError, createAppError } from "~/server/errors/app-error";
import {
  computeChanges,
  logAuditEntries,
} from "~/server/generic/audit-log/repo/audit-log";
import { listScaffold } from "~/server/generic/list/repo/list";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  assertTransferLegs,
  createTransferEvent,
  loadTransferLegs,
  writeTransferEvents,
} from "./transfer-mutations";

const transferSourceClaimsSql = sql<LedgerSourceClaimRow[]>`COALESCE((
  SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'source', c.source,
    'sourceKey', c."sourceKey", 'sourceKeyVersion', c."sourceKeyVersion",
    'normalizedEvidence', c."normalizedEvidence", 'reconciliation',
    CASE WHEN c."reconciliationDecision" = 'amounts_match'
      THEN jsonb_build_object('decision', c."reconciliationDecision")
      ELSE jsonb_build_object('decision', c."reconciliationDecision", 'note', c."reconciliationNote") END,
    'targetAmountAtClaim', ${minorToDollarsSql(sql`c."targetAmountMinor"`, "numeric")}, 'createdAt', c."createdAt", 'updatedAt', c."updatedAt")) ORDER BY c."createdAt", c.id)
  FROM "LedgerSourceClaim" c
  WHERE c."ledgerTransferId" = "LedgerTransfer".id AND ${notDeleted("c")}
), '[]'::jsonb)`;
const transferEvidenceIdsSql = sql<string[]>`COALESCE((
  SELECT jsonb_agg(ft.shortcode ORDER BY (${minorToDollarsSql(sql`ft."amountMinor"`, "numeric")}) DESC, ft.shortcode)
  FROM "FinancialTransaction" ft
  WHERE ft."ledgerTransferId" = "LedgerTransfer".id AND ${notDeleted("ft")}
), '[]'::jsonb)`;

type LedgerSourceClaimRow = Omit<
  LedgerSourceClaimOut,
  "createdAt" | "updatedAt"
> & {
  createdAt: string;
  updatedAt: string;
};

// includes-deleted: transfer titles and party references resolve across a
// soft-deleted party (see the read columns below).
const transferParty = (column: typeof ledgerTransfer.fromPartyId) =>
  related(ledgerParty, (party) => eq(party.id, outer(column)), {
    includeDeleted: true,
  });
const fromParty = transferParty(ledgerTransfer.fromPartyId);
const toParty = transferParty(ledgerTransfer.toPartyId);
/** The transfer's title names both ends: "From → To". */
const transferTitleSql = sql<string>`(${fromParty.value<string>((party) => party.name)} || ' → ' || ${toParty.value<string>((party) => party.name)})`;

function parseTransferClaims(value: unknown) {
  return rawLedgerTransferOut.shape.sourceClaims.parse(
    z
      .array(z.looseObject({ createdAt: z.string(), updatedAt: z.string() }))
      .parse(value)
      .map((claim) => ({
        ...claim,
        createdAt: new Date(claim.createdAt),
        updatedAt: new Date(claim.updatedAt),
      })),
  );
}

function parseTransferEvidence(value: unknown) {
  return z
    .array(z.string())
    .parse(value)
    .map((id) => parseShortcodeFor("financialTransaction", id));
}

const nestedTransferColumns = {
  sourceClaims: transferSourceClaimsSql,
  evidenceTransactionIds: transferEvidenceIdsSql,
};

const partyKind = z.enum(["member", "guest", "household"]);

const ledgerTransferScaffold = listScaffold("ledgerTransfer", ledgerTransfer, {
  readSchema: ledgerTransferRepositoryReadSchema,
  read: {
    title: transferTitleSql,
    // Keys outside the read schema are helper columns the bindings read.
    columns: {
      // includes-deleted: `displayName` is the entity's non-null titleField
      // over both party names; a soft-deleted party's name must not
      // read as SQL NULL into a `z.string()` read schema. The party
      // shortcodes resolve across a soft-deleted party for the same reason.
      displayName: transferTitleSql,
      fromPartyName: fromParty.value<string>((party) => party.name),
      toPartyName: toParty.value<string>((party) => party.name),
      ...nestedTransferColumns,
      fromPartyShortcode: fromParty.value<string>((party) => party.shortcode),
      toPartyShortcode: toParty.value<string>((party) => party.shortcode),
      fromPartyKind: fromParty.value<string>((party) => party.kind),
      toPartyKind: toParty.value<string>((party) => party.kind),
    },
    bindings: (bind) => [
      bind(
        rawLedgerTransferOut.pick({ fromPartyId: true, toPartyId: true }),
        (row) => ({
          fromPartyId: parseShortcodeFor(
            "ledgerParty",
            z.string().parse(row.fromPartyShortcode),
          ),
          toPartyId: parseShortcodeFor(
            "ledgerParty",
            z.string().parse(row.toPartyShortcode),
          ),
        }),
      ),
      // The aggregate carries claim timestamps as JSON strings.
      bind(rawLedgerTransferOut.pick({ sourceClaims: true }), (row) => ({
        sourceClaims: parseTransferClaims(row.sourceClaims),
      })),
      bind(
        rawLedgerTransferOut.pick({ evidenceTransactionIds: true }),
        (row) => ({
          evidenceTransactionIds: parseTransferEvidence(
            row.evidenceTransactionIds,
          ),
        }),
      ),
      bind(rawLedgerTransferOut.pick({ classification: true }), (row) => {
        const toKind = partyKind.parse(row.toPartyKind);
        const fromKind = partyKind.parse(row.fromPartyKind);
        return {
          classification: rawLedgerTransferOut.shape.classification.parse(
            row.fromPartyId === row.toPartyId
              ? "internal_move"
              : toKind === "household"
                ? "contribution"
                : fromKind === "household"
                  ? "household_distribution"
                  : "reimbursement",
          ),
        };
      }),
    ],
  },
});

const crud = createEntityCrud({
  table: ledgerTransfer,
  entity: "ledgerTransfer",
  scaffold: ledgerTransferScaffold,
  output: rawLedgerTransferOut,
  toUpdate: (data: Partial<typeof ledgerTransfer.$inferInsert>) => data,
  auditUpdateFields: [],
});
/** One live Ledger Transfer by public code, or null. */
export const readLedgerTransfer = crud.getByShortcode;

async function resolvePartyIds(
  tx: DrizzleTransaction,
  input: Pick<LedgerTransferCreateInput, "fromPartyId" | "toPartyId">,
) {
  const [fromParty, toParty] = await lockLedgerPartiesForReference(tx, [
    input.fromPartyId,
    input.toPartyId,
  ]);
  return { fromPartyId: fromParty!.id, toPartyId: toParty!.id };
}

/**
 * Per-leg facts that decide whether a financial transaction may evidence a
 * Ledger Transfer. Select them from `financialTransaction` joined to its
 * `financialAccount`; `transferEvidenceLegProblem` reads them.
 */
export const transferEvidenceLegFields = {
  status: financialTransaction.status,
  accountShortcode: financialAccount.shortcode,
  accountDeletedAt: financialAccount.deletedAt,
  bookingLineCount: sql<number>`(SELECT count(*)::int FROM "Expense" booked_expense WHERE booked_expense."bookingTransactionCode" = "FinancialTransaction".shortcode AND ${notDeleted("booked_expense")})`,
  allocationCount: sql<number>`(
        SELECT count(*)::int FROM "FinancialTransactionAllocation" allocation
        WHERE allocation."transactionId" = "FinancialTransaction".id
          AND ${notDeleted("allocation")}
      )`,
};

type TransferEvidenceLeg = Pick<
  typeof financialTransaction.$inferSelect,
  "status"
> & {
  accountShortcode: string;
  accountDeletedAt: Date | null;
  bookingLineCount: number;
  allocationCount: number;
};

export const transferEvidenceStatuses: readonly TransferEvidenceLeg["status"][] =
  ["observed", "pending", "posted"];

/** Why a leg cannot evidence a transfer, as a clause after its shortcode. */
export const transferEvidenceLegProblem = (
  leg: TransferEvidenceLeg,
): string | null =>
  leg.accountDeletedAt !== null
    ? `is on deleted account ${leg.accountShortcode}`
    : !transferEvidenceStatuses.includes(leg.status)
      ? `is ${leg.status}; only observed, pending, or posted transactions can evidence a transfer`
      : leg.allocationCount > 0
        ? `has ${leg.allocationCount} live allocation(s) to a Purchase; remove them before using it as transfer evidence`
        : leg.bookingLineCount > 0
          ? `has ${leg.bookingLineCount} live booked Expense(s); review the booked spending conversion before using it as transfer evidence`
          : null;

export const createLedgerTransfer = defineMutationWriter({
  entity: "ledgerTransfer",
  read: async (
    receipt: MutationReceipt<"ledgerTransfer">,
    db: Database,
    _data: LedgerTransferCreateInput,
    _actor: ActorContext,
  ) => readMutationById(crud.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    data: LedgerTransferCreateInput,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      await acquireMoneyLock(tx);
      const parties = await resolvePartyIds(tx, data);
      const evidence = await resolveAllOrThrow(
        tx,
        "financialTransaction",
        data.evidenceTransactionIds ?? [],
      );
      const id = await createTransferEvent(
        databaseForTransaction(tx),
        {
          ...parties,
          amount: financialEvidenceAmountMinor(data.amount),
          date: data.date,
          notes: data.notes,
        },
        evidence,
        actor,
      );
      await replaceLedgerSourceClaims(
        tx,
        {
          ledgerTransferId: parseEntityId("ledgerTransfer", id),
          targetAmount: data.amount,
        },
        data.sourceClaims ?? [],
      );
      return parseEntityId("ledgerTransfer", id);
    });
    return readOutput({ entityId: id });
  },
});

type TransferEdit = {
  id: LedgerTransferShortcode;
  data: LedgerTransferUpdateData;
};

class DependentTransferEdits extends Error {}

async function writeLedgerTransferSet(
  tx: DrizzleTransaction,
  updates: readonly TransferEdit[],
  actor: ActorContext,
  nameRefusals = updates.length > 1,
) {
  const db = databaseForTransaction(tx);
  const codes = updates.map(({ id }) =>
    parseShortcodeFor("ledgerTransfer", id),
  );
  if (new Set(codes).size !== updates.length)
    throw new DependentTransferEdits();

  const rows = await tx
    .select({
      ...getTableColumns(ledgerTransfer),
      ...nestedTransferColumns,
      fromCode: fromParty.value<string>((party) => party.shortcode),
      toCode: toParty.value<string>((party) => party.shortcode),
    })
    .from(ledgerTransfer)
    .where(
      and(
        sql`${ledgerTransfer.shortcode} = ANY(${columnArrayParam(codes)})`,
        notDeleted(ledgerTransfer),
      ),
    )
    .orderBy(ledgerTransfer.id)
    .for("update");
  const byCode = new Map(rows.map((row) => [row.shortcode, row]));
  const inputs = [];
  for (const [index, { id, data }] of updates.entries()) {
    const shortcode = codes[index]!;
    const current = byCode.get(shortcode);
    if (!current) {
      try {
        await resolveOrThrow(tx, "ledgerTransfer", id);
        throw createAppError(
          "LEDGER_TRANSFER_NOT_FOUND",
          `Ledger transfer not found: ${id}`,
        );
      } catch (error) {
        rethrowMoneyRefusal(nameRefusals ? id : undefined, error);
      }
    }
    const parties =
      data.fromPartyId !== undefined || data.toPartyId !== undefined
        ? ([
            parseShortcodeFor(
              "ledgerParty",
              data.fromPartyId ?? current.fromCode,
            ),
            parseShortcodeFor("ledgerParty", data.toPartyId ?? current.toCode),
          ] as const)
        : undefined;
    const evidence =
      data.evidenceTransactionIds === undefined
        ? undefined
        : (data.evidenceTransactionIds ?? []).map((code) =>
            parseShortcodeFor("financialTransaction", code),
          );
    inputs.push({ shortcode, current, data, parties, evidence });
  }

  const partyCodes = inputs.flatMap(({ parties }) => parties ?? []);
  const partyByCode = new Map(
    partyCodes.length
      ? (
          await tx
            .select({ id: ledgerParty.id, shortcode: ledgerParty.shortcode })
            .from(ledgerParty)
            .where(
              and(
                sql`${ledgerParty.shortcode} = ANY(${columnArrayParam(partyCodes)})`,
                notDeleted(ledgerParty),
              ),
            )
            .orderBy(ledgerParty.id)
            .for("key share")
        ).map((row) => [row.shortcode, row.id])
      : [],
  );

  const evidenceOwners = inputs.flatMap(({ current, evidence }) =>
    evidence === undefined ? [] : [current.id],
  );
  const ownerSet = new Set(evidenceOwners);
  const legs = await loadTransferLegs(
    db,
    inputs.flatMap(({ evidence }) => evidence ?? []),
    evidenceOwners,
    "shortcode",
  );
  const legByCode = new Map(legs.map((leg) => [leg.shortcode, leg]));
  const legsByOwner = groupBy(legs, (leg) => leg.ledgerTransferId ?? "");
  const usedLegs = new Set<string>();
  const edits = [];
  const claims = [];
  for (const { shortcode, current, data, parties, evidence } of inputs) {
    try {
      const {
        sourceClaims,
        evidenceTransactionIds: _evidence,
        fromPartyId: _from,
        toPartyId: _to,
        amount,
        ...columns
      } = data;
      const previousAmount = minorToMoney(current.amount);
      if (
        sourceClaims === undefined &&
        amount !== undefined &&
        amount !== previousAmount &&
        current.sourceClaims.length
      )
        await assertExplicitSourceClaimsForAmountChange(
          tx,
          { ledgerTransferId: current.id },
          previousAmount,
          amount,
          sourceClaims,
        );

      const values = {
        ...columns,
        ...(parties
          ? {
              fromPartyId: partyByCode.get(parties[0]),
              toPartyId: partyByCode.get(parties[1]),
            }
          : {}),
        ...(amount === undefined
          ? {}
          : { amount: financialEvidenceAmountMinor(amount) }),
      };
      if (parties && (!values.fromPartyId || !values.toPartyId))
        Object.assign(
          values,
          await resolvePartyIds(tx, {
            fromPartyId: parties[0],
            toPartyId: parties[1],
          }),
        );

      let evidenceEdit;
      if (evidence !== undefined) {
        const distinct = [...new Set(evidence)];
        const admitted = distinct.flatMap((code) => {
          const leg = legByCode.get(code);
          return leg ? [leg] : [];
        });
        if (admitted.length !== distinct.length)
          await resolveAllOrThrow(tx, "financialTransaction", evidence);

        for (const leg of admitted) {
          if (
            usedLegs.has(leg.id) ||
            (leg.ledgerTransferId !== null &&
              leg.ledgerTransferId !== current.id &&
              ownerSet.has(leg.ledgerTransferId))
          )
            throw new DependentTransferEdits();
          usedLegs.add(leg.id);
        }
        assertTransferLegs(
          admitted,
          distinct.length,
          {
            fromPartyId: values.fromPartyId ?? current.fromPartyId,
            toPartyId: values.toPartyId ?? current.toPartyId,
            amount: values.amount ?? current.amount,
          },
          current.id,
        );
        evidenceEdit = {
          admitted,
          existing: legsByOwner[current.id] ?? [],
        };
      }

      edits.push({ current, values, legs: evidenceEdit });
      if (sourceClaims !== undefined)
        claims.push({
          owner: {
            ledgerTransferId: current.id,
            targetAmount: amount ?? previousAmount,
          },
          claims: sourceClaims ?? [],
          shortcode: nameRefusals ? shortcode : undefined,
        });
    } catch (error) {
      rethrowMoneyRefusal(nameRefusals ? shortcode : undefined, error);
    }
  }

  await writeTransferEvents(db, edits, actor);
  await replaceLedgerSourceClaimSets(tx, claims);
  const nestedInputs = inputs.filter(
    ({ data, evidence }) =>
      data.sourceClaims !== undefined || evidence !== undefined,
  );
  if (nestedInputs.length) {
    const after = await tx
      .select({ id: ledgerTransfer.id, ...nestedTransferColumns })
      .from(ledgerTransfer)
      .where(
        sql`${ledgerTransfer.id} = ANY(${columnArrayParam(nestedInputs.map(({ current }) => current.id))})`,
      );
    const afterById = new Map(after.map((row) => [row.id, row]));
    await logAuditEntries(
      tx,
      actor,
      nestedInputs.flatMap(({ current }) => {
        const saved = afterById.get(current.id)!;
        const changes = computeChanges(
          {
            evidenceTransactionIds: parseTransferEvidence(
              current.evidenceTransactionIds,
            ),
            sourceClaims: parseTransferClaims(current.sourceClaims),
          },
          {
            evidenceTransactionIds: parseTransferEvidence(
              saved.evidenceTransactionIds,
            ),
            sourceClaims: parseTransferClaims(saved.sourceClaims),
          },
          ["sourceClaims", "evidenceTransactionIds"],
        );
        return changes
          ? [
              {
                entityKind: "ledgerTransfer",
                entityId: current.id,
                action: "update",
                changes,
              },
            ]
          : [];
      }),
    );
  }

  return inputs.map(({ current, shortcode }) => ({
    entityId: current.id,
    shortcode,
  }));
}

async function updateLedgerTransfers(
  db: Database,
  updates: readonly TransferEdit[],
  actor: ActorContext,
) {
  if (!updates.length) return [];
  return withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    if (updates.length === 1) return writeLedgerTransferSet(tx, updates, actor);
    try {
      return await withTransaction(databaseForTransaction(tx), (savepoint) =>
        writeLedgerTransferSet(savepoint, updates, actor),
      );
    } catch (error) {
      // Replay dependencies and refusals in request order. In particular, an
      // earlier claim refusal must win over a later evidence or reference error.
      if (!(
        error instanceof DependentTransferEdits || error instanceof AppError
      ))
        throw error;
      const receipts = [];
      for (const update of updates)
        receipts.push(
          ...(await writeLedgerTransferSet(tx, [update], actor, true)),
        );
      return receipts;
    }
  });
}

export const updateLedgerTransfer = defineMutationWriter({
  entity: "ledgerTransfer",
  read: async (
    receipt: MutationReceipt<"ledgerTransfer">,
    db: Database,
    _shortcode: LedgerTransferShortcode,
    _data: LedgerTransferUpdateData,
    _actor: ActorContext,
  ) => readMutationById(crud.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    shortcode: LedgerTransferShortcode,
    data: LedgerTransferUpdateData,
    actor: ActorContext,
  ) => {
    const [receipt] = await updateLedgerTransfers(
      db,
      [{ id: shortcode, data }],
      actor,
    );
    return readOutput(receipt!);
  },
});

export const ledgerTransferRepository = defineRepository("ledgerTransfer", {
  schemas: ledgerTransferSchemaBindings,
  scaffold: ledgerTransferScaffold,
  create: asActor(createLedgerTransfer.read),
  update: asActor(updateLedgerTransfer.read),
  updateMany: (ctx, updates) =>
    updateLedgerTransfers(ctx.db, updates, ctx.actorContext),
});
