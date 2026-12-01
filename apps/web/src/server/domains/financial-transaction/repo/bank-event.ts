import {
  financialTransactionCreateInput,
  financialTransactionKind,
  type FinancialTransactionCreateInput,
} from "@cubby/schemas/financial-transaction";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { STATEMENT_HISTORY_PASS } from "@cubby/schemas/statement-decision";
import { minorToMoney, moneyToMinor } from "@cubby/shared";
import { sql } from "drizzle-orm";
import { groupBy, uniq } from "es-toolkit";

import { shiftPlainDate } from "~/lib/household-date";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { decision, manualEntry, recordKey } from "~/server/db/kernel-schema";
import {
  financialAccount,
  financialTransaction,
  ledgerParty,
  sourceOccurrence,
  sourceTransactionRecord,
  transactionImport,
  vendor,
} from "~/server/db/schema";
import {
  POSTING_WINDOW_DAYS,
  withinPostingDateWindow,
} from "~/server/domains/financial-transaction/policy/settlement-window";
import {
  canonicalDescriptor,
  matchStatementAccount,
} from "~/server/domains/financial-transaction/policy/statement-account";
import { mergeBankEvents } from "~/server/domains/financial-transaction/repo/bank-merge";
import { isTransferPairKind } from "~/server/domains/ledger-transfer/policy/transfer-kind";
import { paymentAmountKey } from "~/server/domains/purchase-import/policy/payment-keys";
import {
  statementEffectiveMovement,
  statementLoanInput,
} from "~/server/domains/transaction-import/policy/statement-effective-movement";
import {
  statementTransactionKind,
  decideStatementKind,
  kindAgreed,
  ownAccountNamed,
  statementMayNameOwnAccount,
} from "~/server/domains/transaction-import/policy/statement-transaction-kind";
import {
  occurrenceEvidence,
  statementEvidence,
} from "~/server/domains/transaction-import/repo/statement-evidence";
import {
  defineReconciler,
  defineReadIndex,
  indexKey,
  policyRemoval,
  recordSubject,
  source,
  writes,
} from "~/server/kernel/api";
import type { Pure } from "~/server/kernel/api";
import { columnKey, recordIdentity, scopeOwnerKey } from "~/server/kernel/keys";

import { manualTransactionEvidence } from "./manual-evidence";
import {
  acceptedDescriptorObservations,
  amountDayValue,
  descriptorAcceptedTransactions,
  descriptorValue,
  transactionCandidates,
  acceptedOccurrences,
  merchantNameCandidatesSql,
} from "./money-read-indexes";

export const STALE_STATEMENT_ACCOUNT =
  "Waiting for fresh acceptance of the current statement account";

export const bankTransactionWrites = writes(
  financialTransaction,
  [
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
  ],
  {
    entity: "financialTransaction",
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
  },
);

import {
  STATEMENT_TRANSACTION_KIND_FEATURE,
  STATEMENT_COUNTERPARTY_FEATURE,
} from "~/server/ai/policy/features";

import type { statementAsks } from "../service/purchase-asks";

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
    sql`${manualEntry.entity} = ${"financialTransaction"}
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
const transferAliasKey = "transfer-roster";
const externalAlias = (source: string, id: string) =>
  JSON.stringify(["external", source, id]);
// The matcher compares descriptors with the same folding.
const descriptionAlias = (source: string, label: string) =>
  JSON.stringify(["descriptor", source, canonicalDescriptor(label)]);

const accountAliases = defineReadIndex(financialAccount, {
  name: "financialAccount.statementAlias",
  values: (account) =>
    account.deletedAt
      ? []
      : [
          ...(account.identity.kind === "bank_account" ||
          account.identity.kind === "stored_value"
            ? [transferAliasKey]
            : []),
          ...account.sourceAliases.flatMap((alias) => [
            descriptionAlias(alias.source, alias.alias),
            ...(alias.externalAccountId
              ? [externalAlias(alias.source, alias.externalAccountId)]
              : []),
          ]),
        ],
  // The live account roster is small. One coalesced read uses the same
  // normalization for membership at read time and write time.
  where: () => notDeleted(financialAccount),
});

const accountRosterColumns = [
  "name",
  "identity",
  "cardNumbers",
  "providerVendorId",
  "ledgerPartyId",
  "deletedAt",
] as const;

type Account = typeof financialAccount.$inferSelect & {
  ledgerParty: typeof ledgerParty.$inferSelect | null;
  vendorName: string | null;
  vendorAliases: string[] | null;
  /** The issuer a last-four match must see named in the descriptor. */
  institutions: string[];
};
type BankInput = {
  key: string;
  occurrence: typeof sourceOccurrence.$inferSelect | null;
  observations: (typeof sourceTransactionRecord.$inferSelect)[];
  manual: typeof manualEntry.$inferSelect | null;
  accounts: Account[];
  aliasAccounts: Account[];
  transferAliases: Map<string, string[]>;
  candidates: (typeof financialTransaction.$inferSelect)[];
  acceptedCandidates: Set<string>;
  sameSourceTargets: Set<string>;
  pendingAcceptances: ReadonlySet<string>;
  peers: {
    inBatch: boolean;
    owner: typeof sourceOccurrence.$inferSelect;
    observation: typeof sourceTransactionRecord.$inferSelect;
    transactionId: string | null;
  }[];
  history: { id: string; kind: string | null }[];
  accepted: typeof financialTransaction.$inferSelect | null;
  dateKind: (typeof transactionImport.$inferSelect)["dateKind"];
  /** Accounts of the descriptor's accepted transactions, read only while no other rule matches. */
  learned: readonly string[];
  /** Another bank event attaches, or another live occurrence accepts, this scope's transaction. */
  shared: boolean;
};

/** The descriptor's accepted accounts, filled after every scope's own reads. */
const unlearned: readonly string[] = [];

/**
 * The live roster with the source aliases the alias index read for this row:
 * the matcher applies its alias rules, provider-account conflicts included,
 * to exactly the aliases the scope depends on.
 */
const withReadAliases = (
  accounts: readonly Account[],
  aliasAccounts: readonly Account[],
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
    "source" | "accountDescriptor" | "providerAccountId" | "statementDate"
  >,
) => ({
  source: observation.source,
  descriptor: observation.accountDescriptor,
  providerAccountId: observation.providerAccountId,
  date: observation.statementDate,
});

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

export function createBankEvent({
  statementKindAsk,
  counterpartyAsk,
  historyAsk,
  historyInput,
  historyAnswer,
  choiceRequest,
  choiceAnswer,
}: typeof statementAsks) {
  // oxlint-disable-next-line complexity -- movement, kind voting and counterparty checks must agree before booking.
  function deriveBankValues({
    input,
    observation,
    manual,
    resolved,
    kindAssigned,
    dateAssigned,
    acceptedAccountOnly,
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
    acceptedAccountOnly: boolean;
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
              providerAccountId: observation.providerAccountId,
            },
            resolved,
            input.aliasAccounts,
            input.observations,
          ),
        })
      : null;
    if (movement?.reviewReason) {
      if (!acceptedAccountOnly) {
        if (bulk) c.gap.evidence(movement.reviewReason, "agent");
        else c.gap.agent(movement.reviewReason);
      }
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
    if (untypedDateRevision && !acceptedAccountOnly)
      c.gap.evidence(
        "Whether the revised statement day is a transaction or posting date",
        "agent",
      );
    const transactionDate =
      dateKind === "posted" || untypedWithRecordedDate
        ? retainedDates.transactionDate
        : (day ?? null);
    const postedDate =
      dateKind === "posted" ? (day ?? null) : retainedDates.postedDate;
    const values = {
      accountId: resolved.id,
      amount,
      kind: manual?.kind ?? "other",
      status: manual?.status ?? observation?.providerStatus ?? "observed",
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
    const accepted = input.accepted;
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
      accepted.status === (observation.providerStatus ?? "observed") &&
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
    if (acceptedAccountOnly) return null;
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
          );
        else
          c.gap.agent(
            `the statement transaction kind (${kind}); the votes and counterparty require review`,
          );
        return null;
      }
    }
    values.kind = kind;
    return values;
  }

  const bankEvent = defineReconciler<BankInput>({
    scope: "bankEvent",
    lane: "money",
    version: 11,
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
        ],
        [acceptedOccurrences],
      ),
      source.table(
        financialAccount,
        [...accountRosterColumns, "sourceAliases"],
        [accountAliases],
      ),
      source.table(
        sourceTransactionRecord,
        [],
        [acceptedDescriptorObservations, observationAmounts],
      ),
      source.table(ledgerParty, ["kind", "deletedAt"]),
      source.table(decision, ["subject", "channel", "kind", "value"]),
      source.table(vendor, ["name", "aliases", "deletedAt"]),
      source.table(recordKey, ["scopeKind", "scopeKey", "entity", "entityId"]),
    ],
    writes: [bankTransactionWrites],
    asks: [statementKindAsk, counterpartyAsk, historyAsk],
    async load(reads, keys) {
      const [accountRows, parties, owned, selections] = await Promise.all([
        reads.select(
          financialAccount,
          accountRosterColumns.map((column) =>
            columnKey("FinancialAccount", column),
          ),
          notDeleted(financialAccount),
        ),
        reads.select(ledgerParty, [], notDeleted(ledgerParty)),
        // A scope's own RecordKey changes only through its own apply.
        reads.select(
          recordKey,
          [],
          sql`${recordKey.scopeKind}='bankEvent' AND ${recordKey.entity}=${"financialTransaction"} AND ${recordKey.scopeKey}=ANY(${textArrayParam(keys)})`,
        ),
        // Each selection drives its active row explicitly. An ordinary replay
        // must also observe its pace when old Answers already exist.
        reads.select(
          decision,
          [],
          sql`${decision.subject}=ANY(${textArrayParam(keys.map((key) => `bank:${key}`))})
          AND ${decision.channel}=${"assignment"} AND ${decision.slot}=${"accept"} AND ${decision.value} ? 'selection'
          AND (EXISTS (SELECT 1 FROM "Pass" p WHERE p.name=${STATEMENT_HISTORY_PASS} AND p.key=${decision.value}->>'selection'
            AND ((p.cursor->'failed') ? substr(${decision.subject},6) OR
            ((p."doneAt" IS NULL OR p.cursor ? 'stoppedError') AND p.cursor->>'active' IS DISTINCT FROM substr(${decision.subject},6)
            AND substr(${decision.subject},6)>coalesce(p.cursor->>'drained',''))))
          OR EXISTS (SELECT 1 FROM "SourceOccurrence" o WHERE ${notDeleted("o")} AND 'bank:' || o.id=${decision.subject}
            AND (o.disposition<>${"open"} OR o."replacementObservationId" IS NOT NULL OR
              ${sourceOccurrenceHasUnresolvedHistory(sql`o.id`, sql`o."acceptedTransactionId"`)})))`,
        ),
      ]);
      const ownIds = [...new Set(owned.map((row) => row.entityId))];
      const [sharing, accepting] = ownIds.length
        ? await Promise.all([
            reads.select(
              recordKey,
              ownIds.map((id) => `record:financialTransaction:${id}`),
              sql`${recordKey.scopeKind}='bankEvent' AND ${recordKey.entity}=${"financialTransaction"} AND ${recordKey.entityId}=ANY(${textArrayParam(ownIds)}::uuid[])`,
            ),
            reads.lookup(sourceOccurrence, acceptedOccurrences, ownIds),
          ])
        : [[], []];
      const providers = await reads.rows(
        vendor,
        accountRows.flatMap((account) =>
          account.providerVendorId ? [account.providerVendorId] : [],
        ),
      );
      const accounts = accountRows.map((account): Account => {
        const provider = providers.get(account.providerVendorId ?? "");
        return {
          ...account,
          ledgerParty:
            parties.find((party) => party.id === account.ledgerPartyId) ?? null,
          vendorName:
            account.identity.kind === "loan" ? (provider?.name ?? null) : null,
          vendorAliases:
            account.identity.kind === "loan"
              ? (provider?.aliases ?? null)
              : null,
          institutions: provider ? [provider.name, ...provider.aliases] : [],
        };
      });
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
          const description = current
            ? `${current.rawDescription} ${current.merchant ?? ""}`
            : "";
          const aliases = current
            ? await scoped.lookup(financialAccount, accountAliases, [
                descriptionAlias(current.source, current.accountDescriptor),
                ...(current.providerAccountId
                  ? [externalAlias(current.source, current.providerAccountId)]
                  : []),
                ...(statementMayNameOwnAccount(description)
                  ? [transferAliasKey]
                  : []),
              ])
            : [];
          const aliasById = new Map(
            aliases.map((row) => [row.id, row.sourceAliases]),
          );
          const dates = current
            ? Array.from({ length: POSTING_WINDOW_DAYS * 2 + 1 }, (_, index) =>
                shiftPlainDate(
                  current.statementDate,
                  index - POSTING_WINDOW_DAYS,
                ),
              )
            : [];
          // The lookup spans accounts; later reads key only live-account rows.
          const candidates = current
            ? (
                await scoped.lookup(
                  financialTransaction,
                  transactionCandidates,
                  dates.map((date) =>
                    amountDayValue(current.providerAmount, date),
                  ),
                )
              ).filter((row) =>
                accounts.some((account) => account.id === row.accountId),
              )
            : [];
          const past = current?.merchant
            ? (
                await scoped.lookup(manualEntry, manualHistory, [
                  statementMerchantKey(current.merchant),
                ])
              ).filter((row) => {
                const saved = row.payload;
                return (
                  saved &&
                  typeof saved === "object" &&
                  !Array.isArray(saved) &&
                  accounts.some(
                    (account) =>
                      account.id === saved.accountId ||
                      account.shortcode === saved.accountId,
                  )
                );
              })
            : [];
          const history = past.flatMap((row) => {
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
          const own = owned.find((row) => row.scopeKey === key)?.entityId;
          const acceptedId = occurrence?.acceptedTransactionId;
          const acceptedTransaction =
            acceptedId && (!own || own === acceptedId)
              ? ((await scoped.rows(financialTransaction, [acceptedId])).get(
                  acceptedId,
                ) ?? null)
              : null;
          const batch = current
            ? (await scoped.rows(transactionImport, [current.batchId])).get(
                current.batchId,
              )
            : null;
          const aliasAccounts = accounts.flatMap((account) => {
            const sourceAliases = aliasById.get(account.id);
            return sourceAliases ? [{ ...account, sourceAliases }] : [];
          });
          // Only a row no alias or card rule resolves reads its descriptor's
          // acceptances, so resolved rows never depend on them. A row with no
          // provider account id names no account identity to learn within.
          const learnable =
            current?.providerAccountId &&
            occurrence?.reviewState === "ready" &&
            occurrence.disposition !== "ignored" &&
            !occurrence.deletedAt &&
            !occurrence.withdrawnAt &&
            !occurrence.supersededByOccurrenceId &&
            !occurrence.accountId &&
            !occurrence.acceptedTransactionId &&
            (() => {
              const match = matchStatementAccount(
                statementRow(current),
                withReadAliases(accounts, aliasAccounts),
              );
              return match.kind === "none" && match.learnable;
            })();
          const peers: BankInput["peers"] = [];
          return [
            key,
            {
              key,
              occurrence,
              observations: observations.get(`occurrence:${key}`) ?? [],
              manual: manuals.get(`manual:${manualId}`)?.[0] ?? null,
              accounts,
              aliasAccounts,
              transferAliases: new Map(
                aliases.map((account) => [
                  account.id,
                  account.sourceAliases.map((alias) => alias.alias),
                ]),
              ),
              history,
              accepted: acceptedTransaction,
              dateKind: batch?.dateKind ?? "unknown",
              learned: unlearned,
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
              candidates,
              pendingAcceptances: new Set(selections.map((d) => d.id)),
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
              acceptedCandidates: new Set(
                accepted
                  .filter((row) => !row.deletedAt)
                  .map((row) => String(row.acceptedTransactionId)),
              ),
              peers,
            },
            learnable
              ? {
                  source: current.source,
                  descriptor: current.accountDescriptor,
                  providerAccountId: current.providerAccountId!,
                }
              : null,
          ] as const;
        }),
      );
      // Also inspect unbooked siblings in a mixed-source publication. Two scopes
      // computed from the same snapshot must not both become the first booking.
      const sources = new Set(
        loaded.map(([, input]) => input.occurrence?.source),
      );
      const unbooked = loaded.flatMap(([key, input]) => {
        const head = input.observations.find(
          (row) => row.id === input.occurrence?.currentObservationId,
        );
        return head &&
          !owned.some((row) => row.scopeKey === key) &&
          !input.occurrence?.acceptedTransactionId &&
          (input.candidates.length || sources.size >= 2)
          ? [{ key, input, head }]
          : [];
      });
      const targetsByScope = new Map(
        unbooked.map(
          ({ key, input }) =>
            [key, input.candidates.map((row) => row.id)] as const,
        ),
      );
      const links = await reads.selectEach(
        recordKey,
        new Map(
          [...targetsByScope].map(([key, ids]) => [
            key,
            ids.map((id) => `record:financialTransaction:${id}`),
          ]),
        ),
        sql`${recordKey.scopeKind}='bankEvent' AND ${recordKey.entity}=${"financialTransaction"} AND ${recordKey.entityId}=ANY(${textArrayParam(uniq([...targetsByScope.values()].flat()))}::uuid[]) AND ${recordKey.mergedAt} IS NULL AND ${recordKey.rejectedAt} IS NULL`,
      );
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
          for (const link of occurrenceLinks) {
            const row = linked.get(link.scopeKey);
            if (
              row &&
              row.source === head.source &&
              !row.deletedAt &&
              !row.withdrawnAt &&
              !row.supersededByOccurrenceId
            )
              input.sameSourceTargets.add(link.entityId);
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
          const owners = await scoped.rows(
            sourceOccurrence,
            nearby.map((row) => row.occurrenceId),
          );
          const others = nearby.filter(
            (row) =>
              row.occurrenceId !== key &&
              owners.get(row.occurrenceId)?.currentObservationId === row.id &&
              !row.deletedAt,
          );
          return { key, input, owners, others };
        }),
      );
      const peersByScope = new Map(
        peerSets.map(
          ({ key, others }) =>
            [key, others.map((row) => row.occurrenceId)] as const,
        ),
      );
      const booked = await reads.selectEach(
        recordKey,
        new Map(
          [...peersByScope].map(([key, ids]) => [
            key,
            ids.map((id) => scopeOwnerKey({ kind: "bankEvent", key: id })),
          ]),
        ),
        sql`${recordKey.scopeKind}='bankEvent' AND ${recordKey.entity}=${"financialTransaction"} AND ${recordKey.scopeKey}=ANY(${textArrayParam(uniq([...peersByScope.values()].flat()))})`,
      );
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
            });
        }
      }
      // One read per descriptor, recorded only for the scopes that learn from
      // it. Learning stays within one provider account identity: another
      // member's account under the same descriptor teaches nothing.
      const learnerKey = (learn: {
        source: string;
        descriptor: string;
        providerAccountId: string;
      }) =>
        JSON.stringify([
          learn.source,
          learn.descriptor,
          learn.providerAccountId,
        ]);
      const learners = new Map<
        string,
        {
          source: string;
          descriptor: string;
          providerAccountId: string;
          keys: string[];
        }
      >();
      for (const [key, , learn] of loaded) {
        if (!learn) continue;
        const value = learnerKey(learn);
        const group = learners.get(value) ?? { ...learn, keys: [] };
        group.keys.push(key);
        learners.set(value, group);
      }
      const learned = new Map(
        await Promise.all(
          [...learners].map(async ([value, group]) => {
            const rows = await reads
              .for(group.keys)
              .select(
                financialTransaction,
                [
                  indexKey(
                    acceptedDescriptorObservations.name,
                    descriptorValue(group.source, group.descriptor),
                  ),
                ],
                descriptorAcceptedTransactions(
                  group.source,
                  group.descriptor,
                  group.providerAccountId,
                ),
              );
            return [
              value,
              [...new Set(rows.map((row) => row.accountId))],
            ] as const;
          }),
        ),
      );
      return new Map(
        loaded.map(([key, input, learn]) => [
          key,
          {
            ...input,
            learned: learn ? (learned.get(learnerKey(learn)) ?? []) : [],
          },
        ]),
      );
    },
    // oxlint-disable-next-line complexity -- bank identity, evidence and assignment refusals form one atomic money plan.
    reconcile(input, c) {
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
          c.gap.evidence(
            "Waiting for fresh acceptance of the current statement observation",
            "cubby",
          );
        return retained(c);
      }
      if (owner && owner.reviewState !== "ready") {
        c.gap.agent("the source occurrence identity and current observation");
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
        c.gap.evidence("a matching financial account", "cubby");
        return retained(c);
      }
      const decidedAccount =
        typeof accountDecision?.value === "string"
          ? c.reference("financialAccount", accountDecision.value)
          : null;
      if (accountDecision?.kind === "set" && !decidedAccount) {
        c.gap.evidence("a live financial account for the assignment", "cubby");
        return retained(c);
      }
      const account =
        input.accounts.find((candidate) => candidate.id === decidedAccount) ??
        input.accounts.find((candidate) => candidate.id === owner?.accountId) ??
        input.accounts.find(
          (candidate) =>
            candidate.id ===
            (manual ? c.reference("financialAccount", manual.accountId) : null),
        );
      if (!existing && bulk && input.pendingAcceptances.has(acceptance!.id)) {
        c.gap.evidence("Routine admission for accepted bank history", "cubby");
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
      const derive = (resolved: Account, acceptedAccountOnly: boolean) =>
        deriveBankValues({
          input,
          observation,
          manual,
          resolved,
          kindAssigned: assigned("kind") !== null,
          dateAssigned,
          bulk,
          acceptedAccountOnly,
          fill: !existing,
          retainedDates,
          c,
        });
      // Exact replay of the owned accepted transaction comes before any
      // matcher result: its own account replays its unchanged values. It
      // does not establish an alias or authorize deriving changed values.
      const replayAccount =
        !account && !accountDecision && observation && existing
          ? existing === input.accepted?.id
            ? input.accounts.find(({ id }) => id === input.accepted?.accountId)
            : undefined
          : undefined;
      const replayed = replayAccount ? derive(replayAccount, true) : null;
      // Otherwise the statement account rules name the account: a provider
      // account alias, a descriptor alias no other provider account claims,
      // a card in force with its issuer and network named, or the
      // descriptor's accepted transactions under the same provider account.
      const evidenced =
        account || replayed || !observation
          ? null
          : matchStatementAccount(
              statementRow(observation),
              withReadAliases(input.accounts, input.aliasAccounts),
              input.learned,
            );
      const offered =
        evidenced?.kind === "ambiguous" ? evidenced.candidates : [];
      const resolved = replayed
        ? replayAccount
        : (account ??
          (evidenced?.kind === "matched" ? evidenced.account : undefined));
      const accountGap = (inputName = "the financial account") => {
        c.gap.choose(inputName, {
          holdKind: "identity_ambiguity",
          actions: [
            ...offered,
            ...input.accounts.filter((account) => !offered.includes(account)),
          ].map((account) => ({
            channel: "assignment",
            kind: "set",
            subject,
            field: "accountId",
            value: account.shortcode,
            label: `Use ${account.name}`,
          })),
        });
        return retained(c);
      };
      if (bulk && resolved?.id !== history.accountId) {
        if (existing)
          c.disagree(
            "The account of the accepted statement observation changed.",
          );
        else c.gap.evidence(STALE_STATEMENT_ACCOUNT, "cubby");
        return retained(c);
      }
      if (!resolved) return accountGap();
      if (!observation && !manual)
        return accountGap("the current source observation");
      const values = replayed ?? derive(resolved, false);
      if (!values) return retained(c);
      if (manual && naturalKey === legacyManualKey) {
        Object.assign(values, {
          spendingCategoryId: stored?.spendingCategoryId ?? null,
        });
      }
      const provenance: Record<string, string> = {};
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
        const peers = input.peers.filter(
          ({ owner: peer, observation: row, transactionId }) => {
            if (
              transactionId &&
              candidates.some((candidate) => candidate.id === transactionId)
            )
              return true;
            if (row.providerAmount !== observation?.providerAmount)
              return false;
            const assigned = c.decision(
              "assignment",
              `bank:${peer.id}`,
              "accountId",
            );
            if (assigned)
              return (
                typeof assigned.value !== "string" ||
                c.reference("financialAccount", assigned.value) === resolved.id
              );
            if (peer.accountId) return peer.accountId === resolved.id;
            const match = matchStatementAccount(
              statementRow(row),
              input.accounts,
            );
            return match.kind !== "matched" || match.account.id === resolved.id;
          },
        );
        const same = candidates.filter(
          (row) =>
            c.decision(
              "identity",
              subject,
              recordSubject("financialTransaction", row.id),
            )?.kind === "same",
        );
        const unresolved = candidates.filter(
          (row) =>
            c.decision(
              "identity",
              subject,
              recordSubject("financialTransaction", row.id),
            )?.kind !== "distinct" &&
            (bulk ||
              !input.acceptedCandidates.has(row.id) ||
              peers.some(
                (p) =>
                  p.transactionId === row.id && p.owner.source !== owner.source,
              )),
        );
        // A unique occurrence per source on this account and one accepted
        // transaction prove the documented one-to-one copy. Equal money alone does not.
        const copy =
          bulk &&
          unresolved.length === 1 &&
          !input.sameSourceTargets.has(unresolved[0]!.id) &&
          !!observation &&
          (observation.statementDate === unresolved[0]!.postedDate ||
            observation.statementDate === unresolved[0]!.transactionDate ||
            ([unresolved[0]!.postedDate, unresolved[0]!.transactionDate].some(
              (date) =>
                date &&
                withinPostingDateWindow(observation.statementDate, date, 1),
            ) &&
              [observation.rawDescription, observation.merchant].some(
                (label) => {
                  const normalized = canonicalDescriptor(label ?? "");
                  return (
                    normalized.length > 0 &&
                    [
                      unresolved[0]!.rawDescription,
                      unresolved[0]!.merchant,
                    ].some(
                      (other) =>
                        canonicalDescriptor(other ?? "") === normalized,
                    )
                  );
                },
              ))) &&
          peers.some((p) => p.transactionId === unresolved[0]!.id) &&
          peers.every(
            (p) =>
              p.owner.reviewState === "ready" &&
              p.observation.providerAmount === observation?.providerAmount &&
              (p.transactionId === null ||
                p.transactionId === unresolved[0]!.id) &&
              p.owner.source !== owner.source,
          ) &&
          new Set(peers.map((p) => p.owner.source)).size === peers.length
            ? unresolved[0]
            : undefined;
        const target = same.length === 1 ? same[0] : copy;
        if (target) {
          c.attach(
            bankTransactionWrites,
            `accepted:${target.id}`,
            target.id,
            bulk ? { decision: acceptance!.id } : undefined,
          );
          c.emit({ kind: "purchaseEvent", key: target.id });
          return c.done();
        }
        if (
          !candidates.length &&
          peers.some((p) => !p.transactionId && p.owner.source !== owner.source)
        ) {
          const participating = peers.filter(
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
            );
            return retained(c);
          }
          for (const p of participating)
            c.emit({ kind: "bankEvent", key: p.owner.id }, { when: "changed" });
        }
        if (unresolved.length) {
          c.gap.choose(
            "whether this statement charge and the existing transaction are the same or distinct",
            {
              holdKind: "duplicate",
              actions: unresolved.flatMap((row) => [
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
        }
      }
      c.record(bankTransactionWrites, naturalKey, values, { provenance });
      return c.done();
    },
  });

  return bankEvent;
}
