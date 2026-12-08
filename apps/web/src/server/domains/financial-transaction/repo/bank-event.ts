import { financialTransactionCreateInput } from "@cubby/schemas/financial-transaction";
import {
  STALE_STATEMENT_ACCEPTANCE,
  STALE_STATEMENT_ACCOUNT,
  STALE_STATEMENT_OBSERVATION,
} from "@cubby/schemas/kernel/background-work";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { sql } from "drizzle-orm";
import { groupBy, pick, uniq } from "es-toolkit";

import { shiftPlainDate } from "~/lib/household-date";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { activeRecordKeySql } from "~/server/db/helpers/record-key";
import { decision, manualEntry, recordKey } from "~/server/db/kernel-schema";
import { email } from "~/server/db/retained-tables";
import {
  financialAccount,
  financialEvidenceAlias,
  financialTransaction,
  ledgerParty,
  ledgerTransfer,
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
import { sourceOccurrenceReview } from "~/server/domains/transaction-import/policy/source-occurrence-review";
import { ownAccountNameCandidates } from "~/server/domains/transaction-import/policy/statement-transaction-kind";
import {
  independentBankEvents,
  statementEvidence,
} from "~/server/domains/transaction-import/repo/statement-evidence";
import {
  offerStandingFact,
  standingFactRef,
} from "~/server/domains/work/repo/standing-facts";
import {
  defineReconciler,
  recordSubject,
  source,
} from "~/server/kernel/declare";
import { decisionKey, rowKey, scopeOwnerKey } from "~/server/kernel/keys";

import type { statementAsks } from "../service/statement-asks";
import {
  accountInputs,
  manualHistory,
  matchingAccounts,
  observationAliasKey,
  observationAmounts,
  statementCards,
  statementRow,
  transferNames,
  withReadAliases,
} from "./bank-event-accounts";
import { bankEventDependents } from "./bank-event-dependents";
import {
  declareBankProblem,
  discoverBankProblems,
  isBankProblemScope,
  loadBankProblemScopes,
  type BankPaymentNotices,
  type BankProblem,
} from "./bank-event-problems";
import {
  loadBankPeersAndTargets,
  type BankInput,
} from "./bank-event-transfers";
import {
  bankColumns,
  bankTransactionWrites,
  createDeriveBankValues,
  retained,
} from "./bank-event-values";
import { manualTransactionEvidence } from "./manual-evidence";
import {
  acceptedOccurrences,
  accountAliases,
  accountCore,
  accountCoreColumns,
  amountDayValue,
  transactionCandidates,
} from "./money-read-indexes";

export type { BankPaymentNotices } from "./bank-event-problems";
export { bankTransactionWrites } from "./bank-event-values";

export function createBankEvent(
  asks: typeof statementAsks,
  notices: BankPaymentNotices,
) {
  const { statementKindAsk, counterpartyAsk, historyAsk } = asks;
  const deriveBankValues = createDeriveBankValues(asks);

  const bankEvent = defineReconciler<BankInput | BankProblem>({
    scope: "bankEvent",
    lane: "money",
    version: 17,
    causes: {
      "kernel.held-baseline": 3,
      "bankEvent.whether-statement-charge-existing-transaction-same-dis": 4,
      "bankEvent.statement-transaction-kind-votes-counterparty-require": 3,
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
      source.table(
        sourceTransactionRecord,
        [
          "currentObservationId",
          "accountId",
          "reviewState",
          "disposition",
          "withdrawnAt",
          "acceptedTransactionId",
          "supersededByEventId",
          "identityKind",
          "identityScope",
          "providerIdentity",
          "physicalImportId",
          "physicalPosition",
          "replacementObservationId",
          "retiredAt",
        ],
        [acceptedOccurrences, observationAmounts],
      ),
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
          -- includes-deleted: anchor event lifecycle uses retiredAt
          OR EXISTS (
            SELECT 1 FROM "SourceTransactionRecord" o WHERE o.id=o."eventId" AND o."retiredAt" IS NULL AND 'bank:' || o.id=${decision.subject}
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
                ? [recordSubject("sourceTransactionRecord", key)]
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
            reads.lookup(sourceTransactionRecord, acceptedOccurrences, ownIds),
          ])
        : [[], []];
      const loaded = await Promise.all(
        keys.map(async (key) => {
          const scoped = reads.for(key);
          const occurrence = key.startsWith("manual:")
            ? null
            : ((await scoped.rows(sourceTransactionRecord, [key])).get(key) ??
              null);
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
                  occurrence.supersededByEventId,
                  occurrence.identityKind,
                  occurrence.identityScope,
                  occurrence.providerIdentity,
                  occurrence.physicalImportId,
                  occurrence.physicalPosition,
                  occurrence.replacementObservationId,
                  occurrence.retiredAt?.toISOString() ?? null,
                  current ? statementEvidence.content!(current) : null,
                  batch?.dateKind ?? "unknown",
                ]
              : null;
            scoped.acceptedContent(
              rowKey("SourceTransactionRecord", key),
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
                ? [
                    {
                      id: row.id,
                      kind: saved.kind,
                      direction:
                        typeof saved.amount !== "number" || saved.amount === 0
                          ? null
                          : saved.amount > 0
                            ? ("outflow" as const)
                            : ("inflow" as const),
                    },
                  ]
                : [];
            });
          const accepted = await scoped.lookup(
            sourceTransactionRecord,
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
                const aliasRow =
                  aliases.find((row) => row.id === account.id) ??
                  cards.find((row) => row.id === account.id);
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
                      !row.retiredAt &&
                      !row.withdrawnAt &&
                      !row.supersededByEventId,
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
                      !row.retiredAt &&
                      !row.withdrawnAt &&
                      !row.supersededByEventId,
                  )
                  .map((row) => String(row.acceptedTransactionId)),
              ),
              independentSourceTargets: new Set<string>(
                accepted.flatMap((row) =>
                  occurrence &&
                  row.acceptedTransactionId &&
                  !row.retiredAt &&
                  !row.withdrawnAt &&
                  !row.supersededByEventId &&
                  !row.replacementObservationId &&
                  row.disposition === "open" &&
                  row.reviewState === "ready" &&
                  independentBankEvents(
                    { event: occurrence, head: current },
                    {
                      event: row,
                      head: row.currentObservationId
                        ? postedHeads.get(row.currentObservationId)
                        : undefined,
                    },
                  )
                    ? [row.acceptedTransactionId]
                    : [],
                ),
              ),
              acceptedCandidates: new Set(
                accepted
                  .filter((row) => !row.retiredAt)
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
      await loadBankPeersAndTargets(reads, keys, loaded, owned);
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
        (owner.retiredAt ||
          owner.withdrawnAt ||
          owner.supersededByEventId ||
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
          !owner.retiredAt &&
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
          ...(owner
            ? [recordSubject("sourceTransactionRecord", owner.id)]
            : []),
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
          occurrence: typeof sourceTransactionRecord.$inferSelect,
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
