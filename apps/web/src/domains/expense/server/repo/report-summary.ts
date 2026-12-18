import type {
  EntityReportOut,
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { purchaseSettlementKinds } from "@cubby/schemas/financial-transaction";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, eq, inArray } from "drizzle-orm";

import { readExpense } from "~/domains/expense/server/repo/crud";
import {
  loadExpenseAllocations,
  type ExpenseAllocationRow,
} from "~/domains/household-contribution/server/repo/allocation";
import { formatCurrency } from "~/lib/number-format";
import { purchaseLabel } from "~/lib/purchase-label";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  purchase,
} from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const FUNDER_HIERARCHY_FOOTER =
  "Hierarchy: explicit funder override → Purchase payment account funding period → pre-household Purchase purchaser (verified uncharged $0-net orders show Not charged)";
const BENEFICIARY_HIERARCHY_FOOTER =
  "Hierarchy: explicit beneficiary override → payment account owner → Purchase purchaser → Household";

type PartyInfo = {
  shortcode: string;
  name: string;
};

type PurchaseSettlementEvidence = {
  purchaseShortcode: string;
  purchaseTitle: string;
  qualifyingPayments: Array<{
    txShortcode: string;
    accountShortcode: string;
    accountName: string;
    status: string;
  }>;
  nonQualifyingCount: number;
};

function formatMinor(cents: bigint): string {
  return formatCurrency(Number(cents) / 100);
}

function summarizeParties(
  rows: readonly ExpenseAllocationRow[],
  parties: ReadonlyMap<string, PartyInfo>,
): string | null {
  const names = [
    ...new Set(
      rows.flatMap((row) => {
        if (!row.ledgerPartyId) return [];
        const party = parties.get(row.ledgerPartyId);
        return party ? [party.name] : [];
      }),
    ),
  ];
  return names.length > 0 ? names.join(", ") : null;
}

async function loadPurchaseSettlementEvidence(
  db: Database,
  purchaseCode: string,
): Promise<PurchaseSettlementEvidence | null> {
  const client = unwrapDb(db);
  const purchaseUuid = parseEntityId(
    "purchase",
    await resolveOrThrow(db, "purchase", purchaseCode),
  );
  const [purchaseRow] = await client
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      displayLabel: purchase.displayLabel,
      orderId: purchase.orderId,
      date: purchase.date,
    })
    .from(purchase)
    .where(and(eq(purchase.id, purchaseUuid), notDeleted(purchase)))
    .limit(1);
  if (!purchaseRow) return null;

  const allocRows = await client
    .select({
      txShortcode: financialTransaction.shortcode,
      txKind: financialTransaction.kind,
      txStatus: financialTransaction.status,
      txDeletedAt: financialTransaction.deletedAt,
      accountShortcode: financialAccount.shortcode,
      accountName: financialAccount.name,
      accountDeletedAt: financialAccount.deletedAt,
      amountMinor: financialTransactionAllocation.amountMinor,
    })
    .from(financialTransactionAllocation)
    .leftJoin(
      financialTransaction,
      eq(financialTransaction.id, financialTransactionAllocation.transactionId),
    )
    .leftJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .where(
      and(
        eq(financialTransactionAllocation.purchaseId, purchaseRow.id),
        notDeleted(financialTransactionAllocation),
      ),
    );

  const settlementKindSet = new Set<string>(purchaseSettlementKinds);
  const qualifyingPayments: PurchaseSettlementEvidence["qualifyingPayments"] =
    [];
  let nonQualifyingCount = 0;

  for (const row of allocRows) {
    const qualifies =
      row.txShortcode !== null &&
      row.txDeletedAt === null &&
      row.txStatus !== financialTransactionStatus.enum.void &&
      row.txKind !== null &&
      settlementKindSet.has(row.txKind) &&
      row.accountShortcode !== null &&
      row.accountName !== null &&
      row.accountDeletedAt === null &&
      row.amountMinor !== 0n;
    if (qualifies) {
      qualifyingPayments.push({
        txShortcode: row.txShortcode!,
        accountShortcode: row.accountShortcode!,
        accountName: row.accountName!,
        status: row.txStatus!,
      });
    } else {
      nonQualifyingCount += 1;
    }
  }

  return {
    purchaseShortcode: parseShortcodeFor("purchase", purchaseRow.shortcode),
    purchaseTitle: purchaseLabel({
      displayLabel: purchaseRow.displayLabel,
      orderId: purchaseRow.orderId,
      date: purchaseRow.date,
    }),
    qualifyingPayments,
    nonQualifyingCount,
  };
}

function buildFunderRows(input: {
  rows: readonly ExpenseAllocationRow[];
  parties: ReadonlyMap<string, PartyInfo>;
  evidence: PurchaseSettlementEvidence | null;
  hasPurchase: boolean;
  isUnpriced: boolean;
  explicitFunders: readonly { partyId: string | null; weight: number }[];
  explicitParties: ReadonlyMap<string, PartyInfo>;
}): ReportRecordRow[] {
  const {
    rows,
    parties,
    evidence,
    hasPurchase,
    isUnpriced,
    explicitFunders,
    explicitParties,
  } = input;

  if (isUnpriced) {
    if (explicitFunders.length > 0) {
      return explicitFunders.map((row) => {
        const party = row.partyId ? explicitParties.get(row.partyId) : null;
        return {
          entity: party ? "ledgerParty" : null,
          id: party?.shortcode ?? null,
          title: row.partyId
            ? (party?.name ?? "Unresolved party")
            : "Unattributed (explicit)",
          trailing: countLabel(row.weight, "share"),
          badges: [{ label: "Explicit", tone: "positive" as const }],
          lines: [
            {
              text: "Expense is unpriced; dollar allocation waits for a cost.",
              tone: "muted" as const,
            },
          ],
        };
      });
    }
    return [
      {
        entity: null,
        id: null,
        title: "Not computed yet",
        trailing: null,
        state: { kind: "skipped", label: "Unpriced" },
        lines: [
          {
            text: "Add a cost to compute effective funding attribution.",
            tone: "muted",
          },
        ],
      },
    ];
  }

  const out: ReportRecordRow[] = [];
  const distinctAccounts = new Map<
    string,
    { accountShortcode: string; accountName: string }
  >();
  for (const payment of evidence?.qualifyingPayments ?? []) {
    distinctAccounts.set(payment.accountShortcode, {
      accountShortcode: payment.accountShortcode,
      accountName: payment.accountName,
    });
  }
  const solePaymentAccount =
    distinctAccounts.size === 1 ? [...distinctAccounts.values()][0]! : null;

  for (const row of rows) {
    const amount = formatMinor(row.cents);
    if (row.basis === "recorded") {
      if (row.partyDeleted) {
        out.push({
          entity: null,
          id: null,
          title: "Deleted party",
          trailing: amount,
          state: { kind: "warning", label: "Deleted party" },
          lines: [
            {
              text: "Explicit funder attribution points to a deleted LedgerParty.",
              tone: "warning",
            },
          ],
        });
      } else if (!row.ledgerPartyId) {
        out.push({
          entity: null,
          id: null,
          title: "Unattributed (explicit)",
          trailing: amount,
          state: { kind: "skipped", label: "Explicit null" },
          lines: [
            {
              text: "Explicitly left unattributed on this Expense.",
              tone: "muted",
            },
          ],
        });
      } else {
        const party = parties.get(row.ledgerPartyId);
        out.push({
          entity: party ? "ledgerParty" : null,
          id: party?.shortcode ?? null,
          title: party?.name ?? "Unresolved party",
          trailing: amount,
          badges: [{ label: "Explicit", tone: "positive" }],
          lines: [
            {
              text: "Manual funder attribution on this Expense.",
              tone: "muted",
            },
          ],
        });
      }
      continue;
    }

    if (row.basis === "derived_from_payment") {
      const party = row.ledgerPartyId ? parties.get(row.ledgerPartyId) : null;
      const lines: NonNullable<ReportRecordRow["lines"]> = solePaymentAccount
        ? [
            {
              text: `Derived from payment on ${solePaymentAccount.accountName}`,
              tone: "muted",
              ref: {
                entity: "financialAccount",
                id: solePaymentAccount.accountShortcode,
              },
            },
          ]
        : [
            {
              text: "Derived from Purchase payment account funding period.",
              tone: "muted",
            },
          ];
      out.push({
        entity: party ? "ledgerParty" : null,
        id: party?.shortcode ?? null,
        title: party?.name ?? "Unresolved party",
        trailing: amount,
        badges: [{ label: "From payment", tone: "muted" }],
        lines,
      });
      continue;
    }

    if (row.basis === "assumed_solo_purchaser") {
      const party = row.ledgerPartyId ? parties.get(row.ledgerPartyId) : null;
      const lines: NonNullable<ReportRecordRow["lines"]> = evidence
        ? [
            {
              text: `Inherited from Purchase ${evidence.purchaseTitle} purchaser before the household started.`,
              tone: "muted",
              ref: {
                entity: "purchase",
                id: evidence.purchaseShortcode,
              },
            },
          ]
        : [
            {
              text: "Inherited from Purchase purchaser before the household started.",
              tone: "muted",
            },
          ];
      out.push({
        entity: party ? "ledgerParty" : null,
        id: party?.shortcode ?? null,
        title: party?.name ?? "Unresolved party",
        trailing: amount,
        badges: [{ label: "Pre-household purchaser", tone: "muted" }],
        lines,
      });
      continue;
    }

    if (row.basis === "not_charged") {
      const lines: NonNullable<ReportRecordRow["lines"]> = evidence
        ? [
            {
              text: `Verified uncharged Purchase ${evidence.purchaseTitle} ($0 net) — no payment moved.`,
              tone: "muted",
              ref: {
                entity: "purchase",
                id: evidence.purchaseShortcode,
              },
            },
          ]
        : [
            {
              text: "Verified uncharged Purchase ($0 net) — no payment moved.",
              tone: "muted",
            },
          ];
      out.push({
        entity: null,
        id: null,
        title: "Not charged ($0 net)",
        trailing: amount,
        state: { kind: "skipped", label: "Not charged" },
        lines,
      });
      continue;
    }

    if (row.basis === "not_yet_paid") {
      out.push({
        entity: null,
        id: null,
        title: "Committed, not yet paid",
        trailing: amount,
        state: { kind: "skipped", label: "Planned" },
        lines: [
          {
            text: "Future expense — funding derives once a bank payment posts.",
            tone: "muted",
          },
        ],
      });
      continue;
    }

    if (row.basis === "unowned_account") {
      out.push({
        entity: null,
        id: null,
        title: "Paid from an unowned account",
        trailing: amount,
        state: { kind: "warning", label: "Account unowned" },
        lines: solePaymentAccount
          ? [
              {
                text: `${solePaymentAccount.accountName} has no funding owner recorded for this payment date.`,
                tone: "warning",
                ref: {
                  entity: "financialAccount",
                  id: solePaymentAccount.accountShortcode,
                },
              },
            ]
          : [
              {
                text: "Paying account has no funding owner recorded for this payment date.",
                tone: "warning",
              },
            ],
      });
      continue;
    }

    // `unknown`: mirror the seed predicate (no qualifying non-void settlement allocation on a live account).
    const lines: NonNullable<ReportRecordRow["lines"]> = !hasPurchase
      ? [
          {
            text: "Not linked to a Purchase — attach a settled Purchase or record an explicit funder.",
            tone: "warning",
          },
        ]
      : evidence && evidence.nonQualifyingCount > 0
        ? [
            {
              text: `${evidence.purchaseTitle} only has void, non-settlement, or deleted-account bank links.`,
              tone: "warning",
              ref: { entity: "purchase", id: evidence.purchaseShortcode },
            },
          ]
        : evidence
          ? [
              {
                text: `${evidence.purchaseTitle} has no linked bank settlement transaction.`,
                tone: "warning",
                ref: { entity: "purchase", id: evidence.purchaseShortcode },
              },
            ]
          : [
              {
                text: "No linked bank settlement transaction found for this Expense.",
                tone: "warning",
              },
            ];

    out.push({
      entity: null,
      id: null,
      title: "No original funder recorded",
      trailing: amount,
      state: { kind: "warning", label: "Missing" },
      lines,
    });
  }

  return out;
}

function buildBeneficiaryRows(input: {
  rows: readonly ExpenseAllocationRow[];
  parties: ReadonlyMap<string, PartyInfo>;
  evidence: PurchaseSettlementEvidence | null;
  isUnpriced: boolean;
  explicitBeneficiaries: readonly { partyId: string | null; weight: number }[];
  explicitParties: ReadonlyMap<string, PartyInfo>;
}): ReportRecordRow[] {
  const {
    rows,
    parties,
    evidence,
    isUnpriced,
    explicitBeneficiaries,
    explicitParties,
  } = input;

  if (isUnpriced) {
    if (explicitBeneficiaries.length > 0) {
      return explicitBeneficiaries.map((row) => {
        const party = row.partyId ? explicitParties.get(row.partyId) : null;
        return {
          entity: party ? "ledgerParty" : null,
          id: party?.shortcode ?? null,
          title: row.partyId
            ? (party?.name ?? "Unresolved party")
            : "Unattributed (explicit)",
          trailing: countLabel(row.weight, "share"),
          badges: [{ label: "Explicit", tone: "positive" as const }],
        };
      });
    }
    return [
      {
        entity: null,
        id: null,
        title: "Not computed yet",
        trailing: null,
        state: { kind: "skipped", label: "Unpriced" },
        lines: [
          {
            text: "Add a cost to compute effective beneficiary attribution.",
            tone: "muted",
          },
        ],
      },
    ];
  }

  const out: ReportRecordRow[] = [];
  const distinctAccounts = new Map<
    string,
    { accountShortcode: string; accountName: string }
  >();
  for (const payment of evidence?.qualifyingPayments ?? []) {
    distinctAccounts.set(payment.accountShortcode, {
      accountShortcode: payment.accountShortcode,
      accountName: payment.accountName,
    });
  }
  const solePaymentAccount =
    distinctAccounts.size === 1 ? [...distinctAccounts.values()][0]! : null;

  for (const row of rows) {
    const amount = formatMinor(row.cents);
    if (row.basis === "recorded") {
      if (row.partyDeleted) {
        out.push({
          entity: null,
          id: null,
          title: "Deleted party",
          trailing: amount,
          state: { kind: "warning", label: "Deleted party" },
          lines: [
            {
              text: "Explicit beneficiary attribution points to a deleted LedgerParty.",
              tone: "warning",
            },
          ],
        });
      } else if (!row.ledgerPartyId) {
        out.push({
          entity: null,
          id: null,
          title: "Unattributed (explicit)",
          trailing: amount,
          state: { kind: "skipped", label: "Explicit null" },
          lines: [
            {
              text: "Explicitly left unattributed on this Expense.",
              tone: "muted",
            },
          ],
        });
      } else {
        const party = parties.get(row.ledgerPartyId);
        out.push({
          entity: party ? "ledgerParty" : null,
          id: party?.shortcode ?? null,
          title: party?.name ?? "Unresolved party",
          trailing: amount,
          badges: [{ label: "Explicit", tone: "positive" }],
          lines: [
            {
              text: "Manual beneficiary attribution on this Expense.",
              tone: "muted",
            },
          ],
        });
      }
      continue;
    }

    const party = row.ledgerPartyId ? parties.get(row.ledgerPartyId) : null;
    if (row.basis === "derived_from_payment") {
      out.push({
        entity: party ? "ledgerParty" : null,
        id: party?.shortcode ?? null,
        title: party?.name ?? "Unresolved party",
        trailing: amount,
        badges: [{ label: "From payment", tone: "muted" }],
        lines: solePaymentAccount
          ? [
              {
                text: `Derived from owner of ${solePaymentAccount.accountName}`,
                tone: "muted",
                ref: {
                  entity: "financialAccount",
                  id: solePaymentAccount.accountShortcode,
                },
              },
            ]
          : [
              {
                text: "Derived from payment account owner.",
                tone: "muted",
              },
            ],
      });
      continue;
    }

    if (row.basis === "derived_from_purchaser") {
      out.push({
        entity: party ? "ledgerParty" : null,
        id: party?.shortcode ?? null,
        title: party?.name ?? "Unresolved party",
        trailing: amount,
        badges: [{ label: "From purchaser", tone: "muted" }],
        lines: evidence
          ? [
              {
                text: `Derived from purchaser of ${evidence.purchaseTitle}`,
                tone: "muted",
                ref: { entity: "purchase", id: evidence.purchaseShortcode },
              },
            ]
          : [
              {
                text: "Derived from Purchase purchaser.",
                tone: "muted",
              },
            ],
      });
      continue;
    }

    if (row.basis === "assumed_household") {
      out.push({
        entity: party ? "ledgerParty" : null,
        id: party?.shortcode ?? null,
        title: party?.name ?? "Household",
        trailing: amount,
        badges: [{ label: "Default", tone: "muted" }],
        lines: [
          {
            text: "Assumed household default (no explicit beneficiary, payment owner, or purchaser).",
            tone: "muted",
          },
        ],
      });
      continue;
    }

    out.push({
      entity: null,
      id: null,
      title: "No beneficiary recorded",
      trailing: amount,
      state: { kind: "warning", label: "Missing" },
      lines: [
        {
          text: "No beneficiary could be derived for this Expense.",
          tone: "warning",
        },
      ],
    });
  }

  return out;
}

export async function expenseAttributionSummary(
  db: Database,
  code: string,
): Promise<EntityReportOut> {
  const expenseUuid = parseEntityId(
    "expense",
    await resolveOrThrow(db, "expense", code),
  );
  const record = await readExpense(db, code);
  if (!record) throw new Error("Expense is unavailable.");

  const [allocations, evidence] = await Promise.all([
    loadExpenseAllocations(db, {
      expenseIds: [expenseUuid],
      includeFuture: true,
    }),
    record.purchaseId
      ? loadPurchaseSettlementEvidence(db, record.purchaseId)
      : Promise.resolve(null),
  ]);

  const partyUuids = [
    ...new Set(
      allocations.flatMap((row) =>
        row.ledgerPartyId ? [row.ledgerPartyId] : [],
      ),
    ),
  ];
  const explicitCodes = [
    ...new Set(
      [...record.beneficiaries, ...record.funders].flatMap((row) =>
        row.partyId ? [row.partyId] : [],
      ),
    ),
  ];

  const client = unwrapDb(db);
  const [partyRowsById, partyRowsByCode] = await Promise.all([
    partyUuids.length > 0
      ? client
          .select({
            id: ledgerParty.id,
            shortcode: ledgerParty.shortcode,
            name: ledgerParty.name,
          })
          .from(ledgerParty)
          .where(
            and(inArray(ledgerParty.id, partyUuids), notDeleted(ledgerParty)),
          )
      : Promise.resolve([]),
    explicitCodes.length > 0
      ? client
          .select({
            id: ledgerParty.id,
            shortcode: ledgerParty.shortcode,
            name: ledgerParty.name,
          })
          .from(ledgerParty)
          .where(
            and(
              inArray(ledgerParty.shortcode, explicitCodes),
              notDeleted(ledgerParty),
            ),
          )
      : Promise.resolve([]),
  ]);

  const partiesById = new Map<string, PartyInfo>();
  for (const row of partyRowsById) {
    partiesById.set(row.id, {
      shortcode: parseShortcodeFor("ledgerParty", row.shortcode),
      name: row.name,
    });
  }
  const partiesByCode = new Map<string, PartyInfo>();
  for (const row of partyRowsByCode) {
    const shortcode = parseShortcodeFor("ledgerParty", row.shortcode);
    partiesByCode.set(shortcode, { shortcode, name: row.name });
  }

  const funderRows = allocations.filter((row) => row.role === "funder");
  const beneficiaryRows = allocations.filter(
    (row) => row.role === "beneficiary",
  );
  const isUnpriced = record.cost === null;

  const blocks: ReportBlock[] = [
    {
      kind: "records",
      title: "Initial funder",
      totalCount: funderRows.length,
      rows: buildFunderRows({
        rows: funderRows,
        parties: partiesById,
        evidence,
        hasPurchase: record.purchaseId !== null,
        isUnpriced,
        explicitFunders: record.funders,
        explicitParties: partiesByCode,
      }),
      empty: "No original funder recorded.",
      footer: FUNDER_HIERARCHY_FOOTER,
    },
    {
      kind: "records",
      title: "Beneficiary",
      totalCount: beneficiaryRows.length,
      rows: buildBeneficiaryRows({
        rows: beneficiaryRows,
        parties: partiesById,
        evidence,
        isUnpriced,
        explicitBeneficiaries: record.beneficiaries,
        explicitParties: partiesByCode,
      }),
      empty: "No beneficiary recorded.",
      footer: BENEFICIARY_HIERARCHY_FOOTER,
    },
  ];

  let figure: string;
  let context: string | undefined;
  let digest: string;

  if (isUnpriced) {
    figure = "Unpriced";
    context = "Add cost to attribute";
    digest = "Unpriced — add a cost to compute funding and beneficiary";
  } else {
    const hasMissingFunder = funderRows.some((r) => r.basis === "unknown");
    const hasUnownedAccount = funderRows.some(
      (r) => r.basis === "unowned_account",
    );
    const hasNotYetPaid = funderRows.some((r) => r.basis === "not_yet_paid");
    const hasNotCharged = funderRows.some((r) => r.basis === "not_charged");
    const funderSummary = summarizeParties(funderRows, partiesById);
    const beneficiarySummary = summarizeParties(beneficiaryRows, partiesById);

    if (hasMissingFunder) {
      figure = "Funder missing";
    } else if (hasUnownedAccount) {
      figure = "Account unowned";
    } else if (hasNotYetPaid) {
      figure = "Not yet paid";
    } else if (hasNotCharged) {
      figure = "Not charged";
    } else if (funderSummary) {
      figure = funderSummary;
    } else {
      figure = "Unattributed";
    }

    context = beneficiarySummary
      ? `For ${beneficiarySummary}`
      : "Beneficiary unattributed";
    digest = `${figure} · ${context}`;
  }

  return {
    figure,
    context,
    digest,
    blocks,
  };
}
