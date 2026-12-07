import { decisionChannel } from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { canonicalUuids, uuidArrayParam } from "~/server/db/helpers/query";
import { decision, manualEntry, recordKey } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  ledgerTransfer,
  financialTransaction,
  financialAccount,
  ledgerParty,
  expense,
  financialTransactionAllocation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { manualTransactionEvidence } from "~/server/domains/financial-transaction/repo/manual-evidence";
import {
  accountCore,
  amountDayValue,
  bookingExpenses,
  transactionAllocations,
  transactionCandidates,
  transferLegs as linkedLegs,
} from "~/server/domains/financial-transaction/repo/money-read-indexes";
import { isTransferPairKind } from "~/server/domains/ledger-transfer/policy/transfer-kind";
import {
  decisionKey,
  defineModule,
  defineReconciler,
  everyScopeRule,
  isKnownScope,
  noScopes,
  recordOwners,
  rowRule,
  source,
  valuesAsScopeKeys,
  writes,
  recordSubject,
  type Pure,
  type DriftPolicy,
} from "~/server/kernel/declare";
import { entityShortcodes } from "~/server/kernel/identity-keys";

const transferRecords = writes(
  ledgerTransfer,
  ["fromPartyId", "toPartyId", "amount", "date", "notes"],
  { entity: "ledgerTransfer", review: { money: ["amount"], ownership: [] } },
);
const transferLegs = writes(financialTransaction, ["ledgerTransferId"], {
  review: { money: [], ownership: [], moneyRecord: true },
});
const targets = [transferRecords, transferLegs];
type Input = {
  key: string;
  transactions: (typeof financialTransaction.$inferSelect)[];
  accounts: (typeof financialAccount.$inferSelect)[];
  parties: (typeof ledgerParty.$inferSelect)[];
  expenses: (typeof expense.$inferSelect)[];
  allocations: (typeof financialTransactionAllocation.$inferSelect)[];
  transfers: (typeof ledgerTransfer.$inferSelect)[];
  manuals: (typeof manualEntry.$inferSelect)[];
};
const seed = z.object({
  transferPair: z.string(),
  values: z.object({
    fromPartyId: z.string(),
    toPartyId: z.string(),
    amount: z.string().regex(/^\d+$/u).transform(BigInt),
    date: z.string(),
    notes: z.string().nullable(),
  }),
  transactionIds: z.array(z.string()),
});
const live = (row: { deletedAt: Date | null }) => !row.deletedAt;
const keep = (c: Pure) => {
  for (const target of targets)
    for (const key of c.existing(target)) c.retire(target, key, "keep");
  return c.done();
};

const transferRule = "unique-own-account-transfer";

/** Equal minor units and a bounded date window retrieve possible legs. */
function transferPairCandidates(
  rows: Input["transactions"],
  anchor: Input["transactions"][number],
) {
  const date = anchor.transactionDate ?? anchor.postedDate;
  return rows.filter((row) => {
    const otherDate = row.transactionDate ?? row.postedDate;
    return (
      live(row) &&
      row.accountId !== anchor.accountId &&
      row.amount === -anchor.amount &&
      date &&
      otherDate &&
      Math.abs(plainDateDaysBetween(date, otherDate)) <= 5 &&
      ["observed", "pending", "posted"].includes(row.status)
    );
  });
}

const keyedTransfer: NonNullable<DriftPolicy["keyedMatch"]> = async (
  tx,
  computed,
  diff,
) => {
  const [insert] = diff.inserts;
  if (
    !insert ||
    !computed.desired?.records.some(
      (row) => row.id === insert.id && row.provenance.amount === transferRule,
    )
  )
    return null;
  if (
    diff.inserts.length !== 1 ||
    insert.target !== transferRecords ||
    diff.removals.length ||
    diff.merges.length ||
    diff.rejections.length ||
    diff.bindingsAdd.length ||
    diff.bindingsRemove.length ||
    computed.missing.length ||
    diff.updates.length !== 2 ||
    diff.updates.some(
      ({ target, seen, set }) =>
        target !== transferLegs ||
        Object.keys(set).length !== 1 ||
        seen.ledgerTransferId !== null ||
        set.ledgerTransferId !== insert.id,
    )
  )
    throw new Error(
      "The transfer rule can only add the transfer and link its two legs",
    );
  const ids = diff.updates.map((row) => row.id);
  const movements = (transferId: string | null) =>
    repositoryQueries(tx).execute<{ amount: string; charge: string }>(sql`
      SELECT charge."amountMinor"::text AS amount,
        (to_jsonb(charge) - 'ledgerTransferId' - 'updatedAt')::text AS charge
      FROM "FinancialTransaction" charge
      WHERE charge.id = ANY(${textArrayParam(ids)}::uuid[])
        AND charge."ledgerTransferId" IS NOT DISTINCT FROM ${transferId}::uuid
        AND ${notDeleted("charge")}
        AND NOT EXISTS (
          SELECT FROM "Expense" line WHERE line."bookingTransactionCode" = charge.shortcode
            AND ${notDeleted("line")}
        ) AND NOT EXISTS (
          SELECT FROM "FinancialTransactionAllocation" allocation
          WHERE allocation."transactionId" = charge.id AND ${notDeleted("allocation")}
        )
      ORDER BY charge.id`);
  const before = (await movements(null)).rows;
  if (
    before.length !== 2 ||
    BigInt(before[0]!.amount) + BigInt(before[1]!.amount) !== 0n ||
    !before.some((row) => BigInt(row.amount) === insert.values.amount)
  )
    throw new Error("The transfer legs do not conserve an unused movement");
  return {
    rule: transferRule,
    async verify() {
      const after = (await movements(insert.id)).rows;
      if (JSON.stringify(before) !== JSON.stringify(after))
        throw new Error(
          "Pairing the transfer changed the bank movements or spending",
        );
    },
  };
};

function automaticLegs(
  input: Input,
  c: Pure,
  anchor: Input["transactions"][number],
) {
  const account = (id: string) =>
    input.accounts.find((row) => row.id === id && live(row));
  const available = (row: Input["transactions"][number]) =>
    !row.ledgerTransferId &&
    !input.allocations.some(
      (allocation) => live(allocation) && allocation.transactionId === row.id,
    ) &&
    !input.expenses.some(
      (line) => live(line) && line.bookingTransactionCode === row.shortcode,
    );
  const candidates = (leg: Input["transactions"][number]) =>
    transferPairCandidates(input.transactions, leg).filter((other) => {
      const from = account(leg.accountId);
      const to = account(other.accountId);
      const outflow = leg.amount > 0n ? leg : other;
      const inflow = leg.amount < 0n ? leg : other;
      return (
        from &&
        to &&
        from.ledgerPartyId === to.ledgerPartyId &&
        input.parties.some(
          (party) =>
            party.id === from.ledgerPartyId &&
            live(party) &&
            party.kind === "member" &&
            party.userId,
        ) &&
        other.kind === leg.kind &&
        available(other) &&
        c.decision(
          "identity",
          `transferPair:${outflow.id}`,
          recordSubject("financialTransaction", inflow.id),
        )?.kind !== "distinct" &&
        (leg.kind === "account_transfer"
          ? [from, to].every((row) =>
              ["bank_account", "stored_value"].includes(row.identity.kind),
            )
          : leg.kind === "credit_card_payment" &&
            ["bank_account", "stored_value"].includes(
              account(outflow.accountId)?.identity.kind ?? "",
            ) &&
            account(inflow.accountId)?.identity.kind === "credit_card")
      );
    });
  if (!available(anchor) || anchor.status !== "posted") return null;
  const [other, ...rest] = candidates(anchor);
  if (!other || rest.length || other.status !== "posted") return null;
  const [reverse, ...others] = candidates(other);
  return reverse?.id === anchor.id && !others.length ? [anchor, other] : null;
}

/** `abs(amount):YYYY-MM-DD`, the spelling of a `transaction.amountDay` value. */
const AMOUNT_DAY = /^\d+:\d{4}-\d{2}-\d{2}$/u;

const LEG_COLUMNS = sql.raw(
  `leg.id, leg."ledgerTransferId", leg.shortcode, leg."amountMinor", leg."transactionDate", leg."postedDate"`,
);

/**
 * The pairs that can read one of the `seeds` legs (`SELECT` of
 * {@link LEG_COLUMNS}) or one of the transactions `named` by id or shortcode.
 * A pair reads its anchor, the legs it links or a member names, every row of
 * the same absolute amount within five days of the anchor, and every row
 * within five days of one of those legs. So a leg is read only by a pair
 * whose anchor, linked leg or named leg has the leg's absolute amount within
 * ten days of it.
 */
function scopesOfLegs(seeds: SQL, named: readonly string[] = []): SQL {
  const amountDay = (row: string) =>
    sql.raw(
      `(abs(${row}."amountMinor")::text || ':' || (coalesce(${row}."transactionDate", ${row}."postedDate") - DATE '1970-01-01')::text)`,
    );
  return sql`
    WITH seed AS (${seeds}),
    near AS (
      SELECT seed.id, seed."ledgerTransferId", seed.shortcode FROM seed WHERE seed.id IS NOT NULL
      UNION
      SELECT leg.id, leg."ledgerTransferId", leg.shortcode FROM seed
      CROSS JOIN generate_series(-10, 10) AS shift(days)
      JOIN "FinancialTransaction" leg ON ${amountDay("leg")} =
        abs(seed."amountMinor")::text || ':' || (coalesce(seed."transactionDate", seed."postedDate") - DATE '1970-01-01' + shift.days)::text
    ),
    names AS (
      SELECT near.id::text AS name FROM near
      UNION SELECT near.shortcode FROM near WHERE near.shortcode IS NOT NULL
      UNION SELECT unnest(${textArrayParam(named)})
    )
    SELECT name AS key FROM names WHERE ${isKnownScope("transferPair", sql`name`)}
    UNION
    SELECT owner."scopeKey" FROM near
    JOIN "RecordKey" owner ON owner."scopeKind" = 'transferPair'
      AND owner.entity = 'ledgerTransfer' AND owner."entityId" = near."ledgerTransferId"
      AND owner."mergedAt" IS NULL
    UNION
    SELECT substr(chosen.subject, length('transferPair:') + 1) FROM "Decision" chosen
    WHERE starts_with(chosen.subject, 'transferPair:') AND chosen.field = 'transactions'
      AND chosen.value ?| ARRAY(SELECT name FROM names)
    UNION
    SELECT entry.payload->>'transferPair' FROM "ManualEntry" entry
    WHERE entry.payload->>'transferPair' IS NOT NULL
      AND entry.payload->'transactionIds' ?| ARRAY(SELECT name FROM names)`;
}

const transferPair = defineReconciler<Input>({
  scope: "transferPair",
  identityKinds: ["financialTransaction"],
  lane: "money",
  version: 1,
  after: ["purchaseEvent"],
  reads: [
    source.evidence(manualTransactionEvidence),
    source.table(ledgerTransfer, [
      "fromPartyId",
      "toPartyId",
      "amount",
      "date",
      "notes",
      "deletedAt",
    ]),
    source.table(
      financialTransaction,
      [
        "accountId",
        "amount",
        "kind",
        "status",
        "transactionDate",
        "postedDate",
        "ledgerTransferId",
        "deletedAt",
      ],
      [transactionCandidates, linkedLegs],
    ),
    source.table(
      financialAccount,
      ["ledgerPartyId", "identity", "deletedAt"],
      [accountCore],
    ),
    source.table(ledgerParty, ["kind", "userId", "deletedAt"]),
    source.table(
      expense,
      ["bookingTransactionCode", "deletedAt"],
      [bookingExpenses],
    ),
    source.table(
      financialTransactionAllocation,
      ["transactionId", "deletedAt"],
      [transactionAllocations],
    ),
    source.table(decision, ["channel", "subject", "field", "value"]),
    source.table(entityIdentity, ["shortcode"], [entityShortcodes]),
  ],
  writes: targets,
  drift: { keyedMatch: keyedTransfer },
  dependents: {
    rules: [
      // The scope's manual entries and decisions are keyed by its subject.
      { family: "transferPair:", scopes: valuesAsScopeKeys },
      rowRule(
        "row:ManualEntry:",
        (ids) => sql`
          SELECT entry.payload->>'transferPair' AS key FROM "ManualEntry" entry
          WHERE entry.id = ANY(${uuidArrayParam(ids)})
            AND entry.payload->>'transferPair' IS NOT NULL`,
      ),
      // A leg row, its identity, booking Expenses and allocations.
      {
        ...rowRule("row:FinancialTransaction:", (ids) =>
          scopesOfLegs(
            sql`SELECT ${LEG_COLUMNS} FROM "FinancialTransaction" leg WHERE leg.id = ANY(${uuidArrayParam(ids)})`,
            ids,
          ),
        ),
        alsoFamilies: ["row:Entity:", `index:${transactionAllocations.name}:`],
      },
      {
        family: `index:${entityShortcodes.name}:`,
        alsoFamilies: [`index:${bookingExpenses.name}:`],
        scopes: (codes: readonly string[]) =>
          scopesOfLegs(
            sql`SELECT ${LEG_COLUMNS} FROM "FinancialTransaction" leg WHERE leg.shortcode = ANY(${textArrayParam(codes)})`,
            codes,
          ),
      },
      // A transfer and the legs it links.
      {
        ...rowRule(
          "row:LedgerTransfer:",
          (ids) => sql`
            ${recordOwners("transferPair", "ledgerTransfer", ids)}
            UNION
            (${scopesOfLegs(sql`SELECT ${LEG_COLUMNS} FROM "FinancialTransaction" leg WHERE leg."ledgerTransferId" = ANY(${uuidArrayParam(ids)})`)})`,
        ),
        alsoFamilies: [`index:${linkedLegs.name}:`],
      },
      // A row entering or leaving an amount-and-day window.
      {
        family: `index:${transactionCandidates.name}:`,
        scopes: (values) => {
          const windows = values.filter((value) => AMOUNT_DAY.test(value));
          return windows.length
            ? scopesOfLegs(sql`
                SELECT NULL::uuid AS id, NULL::uuid AS "ledgerTransferId", NULL::text AS shortcode,
                  split_part(value, ':', 1)::bigint AS "amountMinor",
                  split_part(value, ':', 2)::date AS "transactionDate", NULL::date AS "postedDate"
                FROM unnest(${textArrayParam(windows)}) AS value`)
            : noScopes;
        },
      },
      // Accounts and parties are reference data read across every pair.
      everyScopeRule("transferPair", `index:${accountCore.name}:`),
      everyScopeRule("transferPair", "row:LedgerParty:"),
    ],
    unread: [
      "table:",
      "column:",
      "row:Decision:",
      "row:Expense:",
      "row:FinancialAccount:",
      "row:FinancialTransactionAllocation:",
    ],
  },
  async load(reads, keys) {
    // Every scope reads its own anchor, manual entry, decided legs, candidates
    // and their rows through its own scope, so a batchmate's charge never
    // wakes it. Each phase issues every scope's reads in one tick: they
    // coalesce into one statement per source.
    const subjectOf = (key: string) => `transferPair:${key}`;
    const scopes = keys.map((key) => ({ key, scoped: reads.for(key) }));
    const [manuals, anchors, choices, owned] = await Promise.all([
      Promise.all(
        scopes.map(({ key, scoped }) =>
          scoped.facts(manualTransactionEvidence, [subjectOf(key)]),
        ),
      ),
      Promise.all(
        scopes.map(({ key, scoped }) =>
          scoped.rows(financialTransaction, canonicalUuids([key])),
        ),
      ),
      // Every recorded pair decision names legs, not only the one in force.
      reads.selectEach(
        decision,
        new Map(keys.map((key) => [key, [decisionKey(subjectOf(key))]])),
        sql`${decision.channel} = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}
          AND ${decision.field} = 'transactions'
          AND ${decision.subject} = ANY(${textArrayParam(keys.map(subjectOf))})`,
      ),
      // A scope's own RecordKey rows change only through its own publication
      // or a kernel merge, which dirties it.
      reads.prepare([], async (database) =>
        repositoryQueries(database)
          .select({ key: recordKey.scopeKey, id: recordKey.entityId })
          .from(recordKey)
          .where(
            sql`${recordKey.scopeKind} = 'transferPair' AND ${recordKey.scopeKey} = ANY(${textArrayParam(keys)}) AND ${recordKey.mergedAt} IS NULL`,
          ),
      ),
    ]);
    const chosen = keys.map((key) =>
      choices.flatMap((row) =>
        row.subject === subjectOf(key) && Array.isArray(row.value)
          ? row.value.filter(
              (value): value is string => typeof value === "string",
            )
          : [],
      ),
    );
    // A decided leg named by shortcode resolves through its Entity row.
    const codes = chosen.map((values) =>
      values.filter((value) => !canonicalUuids([value]).length),
    );
    const named = await Promise.all(
      scopes.map(({ scoped }, index) =>
        scoped.lookup(entityIdentity, entityShortcodes, codes[index]!),
      ),
    );
    const ownIds = keys.map((key) =>
      owned.filter((row) => row.key === key).map((row) => row.id),
    );
    const legs = await Promise.all(
      scopes.map(({ key, scoped }, index) => {
        const manualIds = (manuals[index]!.get(subjectOf(key)) ?? []).flatMap(
          (row) => {
            const parsed = seed.safeParse(row.payload);
            return parsed.success ? parsed.data.transactionIds : [];
          },
        );
        const anchor = anchors[index]!.get(key);
        const date = anchor && (anchor.transactionDate ?? anchor.postedDate);
        // Equal minor units within five days of a live anchor, either way.
        const window =
          anchor && !anchor.deletedAt && date
            ? Array.from({ length: 11 }, (_, offset) =>
                amountDayValue(anchor.amount, shiftPlainDate(date, offset - 5)),
              )
            : [];
        return Promise.all([
          scoped.lookup(financialTransaction, transactionCandidates, window),
          scoped.lookup(financialTransaction, linkedLegs, ownIds[index]!),
          scoped.rows(
            financialTransaction,
            canonicalUuids([
              ...manualIds,
              ...chosen[index]!,
              ...named[index]!.map((row) => row.id),
            ]),
          ),
        ]).then(([candidates, linked, decided]) => {
          const transactions = [
            ...(anchor ? [anchor] : []),
            ...candidates.filter((row) => row.amount === -anchor!.amount),
            ...linked,
            ...decided.values(),
          ];
          return [
            ...new Map(transactions.map((row) => [row.id, row])).values(),
          ];
        });
      }),
    );
    const reverse = await Promise.all(
      scopes.map(({ key, scoped }, index) => {
        const anchor = anchors[index]!.get(key);
        const windows = anchor
          ? transferPairCandidates(legs[index]!, anchor).flatMap((row) => {
              const date = row.transactionDate ?? row.postedDate;
              return date
                ? Array.from({ length: 11 }, (_, offset) =>
                    amountDayValue(
                      row.amount,
                      shiftPlainDate(date, offset - 5),
                    ),
                  )
                : [];
            })
          : [];
        return scoped.lookup(financialTransaction, transactionCandidates, [
          ...new Set(windows),
        ]);
      }),
    );
    for (const [index, rows] of reverse.entries())
      legs[index] = [
        ...new Map(
          [...legs[index]!, ...rows].map((row) => [row.id, row]),
        ).values(),
      ];
    const related = await Promise.all(
      scopes.map(({ scoped }, index) => {
        const transactions = legs[index]!;
        return Promise.all([
          scoped.lookup(
            financialAccount,
            accountCore,
            transactions.map((row) => row.accountId),
          ),
          scoped.lookup(
            expense,
            bookingExpenses,
            transactions.map((row) => row.shortcode),
          ),
          scoped.lookup(
            financialTransactionAllocation,
            transactionAllocations,
            transactions.map((row) => row.id),
          ),
          scoped.rows(ledgerTransfer, [
            ...transactions.flatMap((row) =>
              row.ledgerTransferId ? [row.ledgerTransferId] : [],
            ),
            ...ownIds[index]!,
          ]),
        ]);
      }),
    );
    const parties = await Promise.all(
      scopes.map(async ({ key, scoped }, index) => {
        const [accounts, , , transfers] = related[index]!;
        const manualEndpoints = (
          manuals[index]!.get(subjectOf(key)) ?? []
        ).flatMap((entry) => {
          const parsed = seed.safeParse(entry.payload);
          return parsed.success
            ? [parsed.data.values.fromPartyId, parsed.data.values.toPartyId]
            : [];
        });
        const subjects = [...transfers.keys(), ...ownIds[index]!].map((id) =>
          recordSubject("ledgerTransfer", id),
        );
        const endpoints = subjects.length
          ? await scoped.select(
              decision,
              subjects.map(decisionKey),
              sql`${decision.subject} = ANY(${textArrayParam(subjects)})
          AND ${decision.channel} = ${decisionChannel.enum.assignment}
          AND ${decision.slot} IN ('fromPartyId', 'toPartyId')`,
            )
          : [];
        const ids = [
          ...manualEndpoints,
          ...endpoints.flatMap((row) =>
            typeof row.value === "string" ? [row.value] : [],
          ),
          ...[...accounts.values()].map((row) => row.ledgerPartyId),
          ...[...transfers.values()].flatMap((row) => [
            row.fromPartyId,
            row.toPartyId,
          ]),
        ].filter((id) => id !== null);
        return [
          ...(await scoped.rows(ledgerParty, canonicalUuids(ids))).values(),
        ];
      }),
    );
    return new Map(
      keys.map((key, index) => {
        const [accounts, expenses, allocations, transfers] = related[index]!;
        return [
          key,
          {
            key,
            transactions: legs[index]!,
            accounts: [...accounts.values()],
            parties: parties[index]!,
            expenses,
            allocations,
            transfers: [...transfers.values()],
            manuals: manuals[index]!.get(subjectOf(key)) ?? [],
          },
        ];
      }),
    );
  },
  // oxlint-disable-next-line complexity -- the leg, movement and endpoint checks protect one transfer publication.
  reconcile(input, c) {
    const subject = `transferPair:${input.key}`;
    if (c.decision("rejection", subject)?.kind === "reject") return keep(c);
    const manual = input.manuals.flatMap((row) => {
      const parsed = seed.safeParse(row.payload);
      return parsed.success ? [parsed.data] : [];
    })[0];
    const naturalKey = c.existing(transferRecords)[0] ?? "transfer";
    const id = c.identity(transferRecords, naturalKey).id;
    const existing = input.transfers.find((row) => row.id === id && live(row));
    const pairDecision = c.decision("assignment", subject, "transactions");
    const chosenIds =
      pairDecision?.kind === "set" && Array.isArray(pairDecision.value)
        ? pairDecision.value.filter(
            (value): value is string => typeof value === "string",
          )
        : manual?.transactionIds;
    let legs =
      chosenIds
        ?.map((key) =>
          input.transactions.find(
            (row) =>
              row.id === c.reference("financialTransaction", key) && live(row),
          ),
        )
        .filter((row) => row !== undefined) ?? [];
    let automatic = false;
    if (!manual && !chosenIds) {
      const anchor = input.transactions.find(
        (row) => row.id === input.key && live(row),
      );
      if (!anchor || !isTransferPairKind(anchor.kind)) return keep(c);
      if (anchor.amount < 0n) {
        if (!anchor.ledgerTransferId)
          for (const row of transferPairCandidates(input.transactions, anchor))
            c.emit({ kind: "transferPair", key: row.id }, { when: "changed" });
        return keep(c);
      }
      if (anchor.ledgerTransferId && !existing) return keep(c);
      if (existing && anchor.ledgerTransferId === id) {
        legs = input.transactions.filter(
          (row) => row.ledgerTransferId === id && live(row),
        );
      } else {
        const pairs = c.resolvePairs(
          subject,
          transferPairCandidates(input.transactions, anchor),
          {
            other: (row) => recordSubject("financialTransaction", row.id),
            classify: () => ({ state: "open" }),
            // Each leg's only candidate is the other: the pair proves itself.
            prove: (open) => {
              const proven = automaticLegs(input, c, anchor)?.[1];
              const row = proven && open.find((row) => row.id === proven.id);
              return row ? { row, proof: "mutual-unique-pair" } : null;
            },
          },
        );
        switch (pairs.kind) {
          case "same":
            legs = [anchor, pairs.row];
            break;
          case "proven":
            legs = [anchor, pairs.row];
            automatic = true;
            break;
          case "none":
            c.gap.evidence("the opposite transfer leg", "cubby", {
              cause: "transferPair.opposite-transfer-leg",
            });
            return keep(c);
          case "open":
            c.gap.choose("which opposite bank event is the same transfer", {
              cause: "transferPair.which-opposite-bank-event-same-transfer",
              holdKind: "identity_ambiguity",
              actions: pairs.rows.flatMap((row) => [
                {
                  channel: "identity" as const,
                  kind: "same" as const,
                  subject,
                  field: recordSubject("financialTransaction", row.id),
                  label: "Same transfer",
                },
                {
                  channel: "identity" as const,
                  kind: "distinct" as const,
                  subject,
                  field: recordSubject("financialTransaction", row.id),
                  label: "Different transfer",
                },
              ]),
            });
            return keep(c);
          case "conflict": {
            const [first, ...rest] = pairs.rows.map((row) => ({
              channel: "identity" as const,
              kind: "distinct" as const,
              subject,
              field: recordSubject("financialTransaction", row.id),
              label: `Different transfer: ${row.shortcode ?? row.id}`,
            }));
            c.gap.hold("which opposite bank event is the same transfer", {
              cause: "transferPair.which-opposite-bank-event-same-transfer",
              holdKind: "identity_ambiguity",
              actions: [first!, ...rest],
            });
            return keep(c);
          }
          default: {
            const unreachable: never = pairs;
            return unreachable;
          }
        }
      }
    }
    if ((chosenIds && legs.length !== chosenIds.length) || legs.length > 2) {
      c.disagree("transfer evidence must name live bank events");
      return keep(c);
    }
    const amounts = legs.map((row) =>
      row.amount < 0n ? -row.amount : row.amount,
    );
    const outflow = legs.find((row) => row.amount > 0n);
    const inflow = legs.find((row) => row.amount < 0n);
    const account = (row: Input["transactions"][number] | undefined) =>
      input.accounts.find(
        (account) => account.id === row?.accountId && live(account),
      );
    const date = legs
      .map((row) => row.transactionDate ?? row.postedDate)
      .filter((row) => row !== null)
      .sort()[0];
    const values =
      manual?.values ??
      (existing
        ? {
            fromPartyId: existing.fromPartyId,
            toPartyId: existing.toPartyId,
            amount: existing.amount,
            date: existing.date,
            notes: existing.notes,
          }
        : {
            fromPartyId: account(outflow)?.ledgerPartyId,
            toPartyId: account(inflow)?.ledgerPartyId,
            amount: amounts[0],
            date,
            notes: null,
          });
    const overrides = c.assignments(recordSubject("ledgerTransfer", id));
    for (const [field, value] of overrides)
      if (transferRecords.columns.includes(field))
        Object.assign(values, {
          [field]:
            field === "amount"
              ? BigInt(String(value.value))
              : value.kind === "none"
                ? null
                : value.value,
        });
    if (
      !values.fromPartyId ||
      !values.toPartyId ||
      !values.date ||
      !values.amount ||
      !input.parties.some(
        (row) => row.id === values.fromPartyId && live(row),
      ) ||
      !input.parties.some((row) => row.id === values.toPartyId && live(row))
    ) {
      c.gap.agent(
        "the transfer date, positive amount and live endpoint parties",
        {
          cause:
            "transferPair.transfer-date-positive-amount-live-endpoint-parties",
        },
      );
      return keep(c);
    }
    const badLeg = legs.some(
      (row) =>
        !account(row) ||
        !["observed", "pending", "posted"].includes(row.status) ||
        (row.ledgerTransferId && row.ledgerTransferId !== id) ||
        input.allocations.some(
          (allocation) =>
            live(allocation) && allocation.transactionId === row.id,
        ) ||
        input.expenses.some(
          (expense) =>
            live(expense) && expense.bookingTransactionCode === row.shortcode,
        ) ||
        (row.amount > 0n
          ? account(row)?.ledgerPartyId !== values.fromPartyId
          : account(row)?.ledgerPartyId !== values.toPartyId),
    );
    if (
      badLeg ||
      amounts.some((amount) => amount !== values.amount) ||
      (legs.length === 2 &&
        (!outflow || !inflow || outflow.accountId === inflow.accountId))
    ) {
      c.disagree(
        "transfer evidence must conserve the movement, be unused by spending, and agree with its endpoint parties",
      );
      return keep(c);
    }
    c.record(transferRecords, naturalKey, values, {
      authored: !!manual,
      provenance: {
        ...(automatic && { amount: transferRule }),
        ...Object.fromEntries(
          [...overrides].map(([field, choice]) => [field, choice.id]),
        ),
      },
    });
    for (const row of input.transactions.filter(
      (row) =>
        row.ledgerTransferId === id || legs.some((leg) => leg.id === row.id),
    ))
      c.patch(transferLegs, row.id, {
        ledgerTransferId: legs.some((leg) => leg.id === row.id) ? id : null,
      });
    return c.done();
  },
});

export const ledgerTransferKernelModule = defineModule({
  name: "ledgerTransfer",
  entities: ["ledgerTransfer"],
  reconcilers: [transferPair],
  machinery: [
    {
      entity: "ledgerTransfer",
      owning: "transferPair",
      fields: false,
      quality: false,
    },
  ],
});
