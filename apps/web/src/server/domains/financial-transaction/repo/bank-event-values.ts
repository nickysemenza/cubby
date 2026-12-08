import {
  financialTransactionKind,
  financialTransactionSettlementViolation,
  type FinancialTransactionCreateInput,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction";
import type { KernelGapAction } from "@cubby/schemas/kernel/stage";
import { minorToMoney, moneyToMinor } from "@cubby/shared";
import { uniq } from "es-toolkit";

import {
  STATEMENT_COUNTERPARTY_FEATURE,
  STATEMENT_TRANSACTION_KIND_FEATURE,
} from "~/server/ai/policy/features";
import {
  financialTransaction,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { paymentAmountKey } from "~/server/domains/financial-transaction/policy/payment-amount-key";
import { mergeBankEvents } from "~/server/domains/financial-transaction/repo/bank-merge";
import { isTransferPairKind } from "~/server/domains/ledger-transfer/policy/transfer-kind";
import { resolveRawDescription } from "~/server/domains/transaction-import/policy/source-intake-plan";
import { statementProviderAccountId } from "~/server/domains/transaction-import/policy/source-transaction-record-identity";
import {
  statementEffectiveMovement,
  statementLoanInput,
} from "~/server/domains/transaction-import/policy/statement-effective-movement";
import {
  decideStatementKind,
  kindAgreed,
  ownAccountNamed,
  statementTransactionKind,
} from "~/server/domains/transaction-import/policy/statement-transaction-kind";
import {
  policyRemoval,
  recordSubject,
  writes,
  type Pure,
} from "~/server/kernel/declare";
import { recordIdentity } from "~/server/kernel/keys";

import type { statementAsks } from "../service/statement-asks";
import type { Account } from "./bank-event-accounts";
import type { BankInput } from "./bank-event-transfers";

export const bankColumns = [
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

/** A member's decisions on the record's own fields still apply during a gap. */
export const retained = (c: Pure) => {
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

export function createDeriveBankValues({
  statementKindAsk,
  counterpartyAsk,
  historyAsk,
  historyInput,
  historyAnswer,
  choiceRequest,
  choiceAnswer,
}: typeof statementAsks) {
  // oxlint-disable-next-line complexity -- movement, kind voting and counterparty checks must agree before booking.
  return function deriveBankValues({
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
    const observationDescription = observation
      ? resolveRawDescription(observation)
      : "";
    const effectiveRawDescription = observationDescription || null;
    const movement = observation
      ? statementEffectiveMovement({
          providerAmountMinor: observation.providerAmount,
          description: observationDescription,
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
      rawDescription: manual?.rawDescription ?? effectiveRawDescription ?? null,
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
      accepted.rawDescription === values.rawDescription &&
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
          rawDescription: observationDescription,
          accountKind: resolved.identity.kind,
        })
      : null;
    let kind = manual?.kind ?? rule?.kind ?? "other";
    if (observation && !kindAssigned) {
      const question = {
        descriptor: observationDescription,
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
      // A merchant's purchases and refunds are opposite signs of one trade,
      // so only same-direction history votes on this row's kind; a row
      // without a recorded direction still votes. Counterparty history below
      // reads both directions: a retailer is a business either way.
      const direction = amount > 0n ? "outflow" : amount < 0n ? "inflow" : null;
      const history = resolvedHistory
        .filter((row) => row.id !== input.occurrence?.acceptedTransactionId)
        .filter(
          (row) =>
            direction === null ||
            row.direction === null ||
            row.direction === direction,
        )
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
        `${observationDescription} ${observation.merchant ?? ""}`,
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
        descriptor: {
          rawDescription: observationDescription,
          merchant: observation.merchant,
        },
      });
      kind = decision.kind;
      if (
        !label ||
        !kindAgreed(
          {
            ...decision,
            rawDescription: observationDescription,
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
  };
}
