/** The Expense provenance adapter and the attributions other adapters read. */
import type { EntityRef } from "@cubby/schemas/entity";
import {
  type ProvenanceFactRow,
  type ProvenanceLayerKey,
  type ProvenanceLayerTier,
  type ProvenancePartyShare,
} from "@cubby/schemas/field-explanation";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";

import {
  loadExpenseAllocations,
  type ExpenseAllocationRow,
} from "~/domains/household-contribution/server/repo/allocation";
import { loadStoredInventoryOwnershipTraces } from "~/domains/inventory/server/repo/ownership";
import {
  loadAuthorizedObservationsForPurchases,
  loadPurchasersForPurchaseIds,
  loadSettlementsForPurchases,
} from "~/domains/purchase/server/repo/provenance-evidence";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  expenseAttribution,
  inventoryEntry,
  ledgerParty,
  location,
  product,
  purchase,
  spendingCategory,
} from "~/server/db/schema";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import {
  type DecisionRow,
  type EntityProvenanceContribution,
  type SettlementSummary,
  buildBeneficiaryRole,
  buildFunderRole,
  buildPartyShares,
  buildPurchaserRole,
  formatMinorDollars,
  makeCandidate,
  makeFactRow,
  summarizeShares,
} from "~/server/generic/field-explanation/repo/provenance-kit";

function buildAllocationPartyShares(
  rows: readonly ExpenseAllocationRow[],
  parties: ReadonlyMap<string, { shortcode: string; name: string }>,
): ProvenancePartyShare[] {
  if (rows.length === 0) return [];
  const totalAbs = rows.reduce(
    (sum, row) => sum + (row.cents < 0n ? -row.cents : row.cents),
    0n,
  );
  const out: ProvenancePartyShare[] = [];
  for (const row of rows) {
    const absCents = row.cents < 0n ? -row.cents : row.cents;
    const sharePercent =
      totalAbs > 0n
        ? Math.round((Number(absCents) / Number(totalAbs)) * 1000) / 10
        : Math.round((100 / rows.length) * 10) / 10;
    if (row.partyDeleted) {
      out.push({
        partyRef: null,
        partyName: "Deleted party",
        sharePercent,
        amountMinor: Number(row.cents),
      });
      continue;
    }
    if (row.ledgerPartyId) {
      const party = parties.get(row.ledgerPartyId);
      if (party) {
        out.push({
          partyRef: {
            entityKind: "ledgerParty",
            entityId: party.shortcode,
          },
          partyName: party.name,
          sharePercent,
          amountMinor: Number(row.cents),
        });
      }
      continue;
    }
    if (row.basis === "recorded") {
      out.push({
        partyRef: null,
        partyName: "Unattributed",
        sharePercent,
        amountMinor: Number(row.cents),
      });
    } else if (row.basis === "unowned_account") {
      out.push({
        partyRef: null,
        partyName: "Unowned account",
        sharePercent,
        amountMinor: Number(row.cents),
      });
    }
  }
  return out;
}

export async function loadAttributionsForExpenses(
  db: EntityKernelContext["db"],
  expenseIds: readonly ReturnType<typeof parseEntityId<"expense">>[],
) {
  if (expenseIds.length === 0) return [];
  return unwrapDb(db)
    .select({
      expenseId: expenseAttribution.expenseId,
      role: expenseAttribution.role,
      weight: expenseAttribution.weight,
      partyShortcode: ledgerParty.shortcode,
      partyName: ledgerParty.name,
      costMinor: expense.cost,
    })
    .from(expenseAttribution)
    .innerJoin(expense, eq(expense.id, expenseAttribution.expenseId))
    .leftJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, expenseAttribution.ledgerPartyId),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(
        inArray(expenseAttribution.expenseId, [...expenseIds]),
        notDeleted(expenseAttribution),
      ),
    );
}

function buildExpenseCoreFacts(input: {
  code: string;
  subject: EntityRef;
  expenseRow: {
    cost: bigint | null;
    date: string | null;
    lineKind: string;
    productShortcode: string | null;
    productName: string | null;
    purchaseShortcode: string | null;
    spendingCategoryShortcode: string | null;
    spendingCategoryName: string | null;
  };
  settlement: SettlementSummary | undefined;
  linkedCopies: ReadonlyArray<{ shortcode: string; locationName: string }>;
  latestDecisionByField: ReadonlyMap<string, DecisionRow>;
}): ProvenanceFactRow[] {
  const {
    code,
    subject,
    expenseRow,
    settlement,
    linkedCopies,
    latestDecisionByField,
  } = input;
  const bankFallback = settlement?.transactions[0]
    ? [
        makeCandidate({
          idSeed: `${code}:bank`,
          layerKey: "bank",
          sourceLabel: `Bank ${settlement.transactions[0].txShortcode}`,
          value: `${formatMinorDollars(settlement.totalAllocatedMinor)} order settlement`,
          status: "overridden",
          entityRef: {
            entityKind: "financialTransaction",
            entityId: settlement.transactions[0].txShortcode,
          },
        }),
      ]
    : [];
  const productLayer: ProvenanceLayerKey =
    latestDecisionByField.get("productId")?.actorKind === "member"
      ? "manual"
      : "order";
  const categoryLayer: ProvenanceLayerKey =
    latestDecisionByField.get("spendingCategoryId")?.actorKind === "member"
      ? "manual"
      : "policy";
  return [
    makeFactRow({
      id: "cost-role",
      label: "Booked cost & role",
      effectiveValue: `${formatMinorDollars(expenseRow.cost)} (${expenseRow.lineKind})`,
      whyField: "lineKind",
      candidates: [
        makeCandidate({
          idSeed: `${code}:cost`,
          layerKey: "order",
          sourceLabel: expenseRow.purchaseShortcode
            ? `Purchase ${expenseRow.purchaseShortcode}`
            : "Expense ledger line",
          value: `${formatMinorDollars(expenseRow.cost)} · ${expenseRow.lineKind}`,
          status: "won",
          entityRef: expenseRow.purchaseShortcode
            ? {
                entityKind: "purchase",
                entityId: expenseRow.purchaseShortcode,
              }
            : subject,
          observedAt: expenseRow.date ?? null,
        }),
        ...bankFallback,
      ],
    }),
    makeFactRow({
      id: "product",
      label: "Linked product",
      effectiveValue: expenseRow.productName ?? null,
      whyField: "productId",
      candidates:
        expenseRow.productShortcode && expenseRow.productName
          ? [
              makeCandidate({
                idSeed: `${code}:product`,
                layerKey: productLayer,
                sourceLabel: `Product ${expenseRow.productShortcode}`,
                value: expenseRow.productName,
                status: "won",
                entityRef: {
                  entityKind: "product",
                  entityId: expenseRow.productShortcode,
                },
              }),
            ]
          : [
              makeCandidate({
                idSeed: `${code}:product:unset`,
                layerKey: "order",
                sourceLabel: "Product binding",
                value: "Unbound expense line",
                status: "unset",
              }),
            ],
    }),
    makeFactRow({
      id: "spending-category",
      label: "Spending category",
      effectiveValue: expenseRow.spendingCategoryName ?? null,
      whyField: "spendingCategoryId",
      candidates: expenseRow.spendingCategoryName
        ? [
            makeCandidate({
              idSeed: `${code}:spendingCat`,
              layerKey: categoryLayer,
              sourceLabel: expenseRow.spendingCategoryShortcode
                ? `Category ${expenseRow.spendingCategoryShortcode}`
                : "Spending category",
              value: expenseRow.spendingCategoryName,
              status: "won",
              entityRef: expenseRow.spendingCategoryShortcode
                ? {
                    entityKind: "spendingCategory",
                    entityId: expenseRow.spendingCategoryShortcode,
                  }
                : null,
            }),
          ]
        : [
            makeCandidate({
              idSeed: `${code}:spendingCat:unset`,
              layerKey: "policy",
              sourceLabel: "Spending classification",
              value: "Uncategorized",
              status: "unset",
            }),
          ],
    }),
    makeFactRow({
      id: "physical-copy",
      label: "Physical copy link",
      effectiveValue:
        linkedCopies.length > 0
          ? linkedCopies
              .map((copy) => `${copy.shortcode} (${copy.locationName})`)
              .join(", ")
          : null,
      whyField: null,
      candidates:
        linkedCopies.length > 0
          ? linkedCopies.map((copy, idx) =>
              makeCandidate({
                idSeed: `${code}:copy:${copy.shortcode}`,
                layerKey: "photo",
                sourceLabel: `Inventory ${copy.shortcode}`,
                value: copy.locationName,
                status: idx === 0 ? "won" : "fallback",
                entityRef: {
                  entityKind: "inventory",
                  entityId: copy.shortcode,
                },
              }),
            )
          : [
              makeCandidate({
                idSeed: `${code}:copy:unset`,
                layerKey: "photo",
                sourceLabel: "Inventory correspondence",
                value: "No physical copy linked yet",
                status: "unset",
              }),
            ],
    }),
  ];
}

export async function loadExpenseProvenance(
  context: Pick<EntityKernelContext, "db" | "actorContext">,
  internalId: string,
  subject: EntityRef,
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): Promise<EntityProvenanceContribution> {
  const client = unwrapDb(context.db);
  const expenseUuid = parseEntityId("expense", internalId);
  const code = subject.entityId;

  const [expenseRow] = await client
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      cost: expense.cost,
      date: expense.date,
      lineKind: expense.lineKind,
      productShortcode: product.shortcode,
      productName: product.name,
      purchaseId: expense.purchaseId,
      purchaseShortcode: purchase.shortcode,
      spendingCategoryShortcode: spendingCategory.shortcode,
      spendingCategoryName: spendingCategory.name,
    })
    .from(expense)
    .leftJoin(
      product,
      and(eq(product.id, expense.productId), notDeleted(product)),
    )
    .leftJoin(
      purchase,
      and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
    )
    .leftJoin(
      spendingCategory,
      and(
        eq(spendingCategory.id, expense.spendingCategoryId),
        notDeleted(spendingCategory),
      ),
    )
    .where(and(eq(expense.id, expenseUuid), notDeleted(expense)))
    .limit(1);

  const purchaseIds = expenseRow?.purchaseId ? [expenseRow.purchaseId] : [];
  const [
    attributions,
    effectiveAllocations,
    purchasers,
    settlements,
    observations,
    linkedCopies,
  ] = await Promise.all([
    loadAttributionsForExpenses(context.db, [expenseUuid]),
    loadExpenseAllocations(context.db, {
      expenseIds: [expenseUuid],
      includeFuture: true,
    }),
    loadPurchasersForPurchaseIds(context.db, purchaseIds),
    loadSettlementsForPurchases(context.db, purchaseIds),
    loadAuthorizedObservationsForPurchases(
      context.db,
      context.actorContext.userId,
      purchaseIds,
    ),
    client
      .select({
        id: inventoryEntry.id,
        shortcode: inventoryEntry.shortcode,
        productId: inventoryEntry.productId,
        ownershipMode: inventoryEntry.ownershipMode,
        ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
        locationName: location.name,
      })
      .from(inventoryEntry)
      .innerJoin(
        location,
        and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
      )
      .where(
        and(
          eq(inventoryEntry.sourceExpenseId, expenseUuid),
          notDeleted(inventoryEntry),
        ),
      )
      .limit(10),
  ]);

  const effectivePartyIds = [
    ...new Set(
      effectiveAllocations.flatMap((row) =>
        row.ledgerPartyId ? [row.ledgerPartyId] : [],
      ),
    ),
  ];
  const effectivePartyRows =
    effectivePartyIds.length > 0
      ? await client
          .select({
            id: ledgerParty.id,
            shortcode: ledgerParty.shortcode,
            name: ledgerParty.name,
          })
          .from(ledgerParty)
          .where(
            and(
              inArray(ledgerParty.id, effectivePartyIds),
              notDeleted(ledgerParty),
            ),
          )
      : [];
  const effectiveParties = new Map(
    effectivePartyRows.map((row) => [
      row.id,
      {
        shortcode: parseShortcodeFor("ledgerParty", row.shortcode),
        name: row.name,
      },
    ]),
  );

  const ownershipTraces =
    linkedCopies.length > 0
      ? await loadStoredInventoryOwnershipTraces(context.db, linkedCopies)
      : new Map();
  const settlement = expenseRow?.purchaseId
    ? settlements.get(expenseRow.purchaseId)
    : undefined;
  const purchaserInfo = expenseRow?.purchaseId
    ? purchasers.get(expenseRow.purchaseId)
    : undefined;

  const facts: ProvenanceFactRow[] = expenseRow
    ? buildExpenseCoreFacts({
        code,
        subject,
        expenseRow,
        settlement,
        linkedCopies,
        latestDecisionByField,
      })
    : [];

  const effectiveFunderRows = effectiveAllocations.filter(
    (row) => row.role === "funder",
  );
  const recordedFunderRows = effectiveFunderRows.filter(
    (row) => row.basis === "recorded",
  );
  const funderShares =
    recordedFunderRows.length > 0
      ? buildAllocationPartyShares(recordedFunderRows, effectiveParties)
      : buildPartyShares(attributions.filter((row) => row.role === "funder"));
  const paymentFunderRows = effectiveFunderRows.filter(
    (row) =>
      row.basis === "derived_from_payment" || row.basis === "unowned_account",
  );
  const derivedFunderShares = paymentFunderRows.some(
    (row) => row.basis === "derived_from_payment",
  )
    ? buildAllocationPartyShares(paymentFunderRows, effectiveParties)
    : [];

  const effectiveBeneficiaryRows = effectiveAllocations.filter(
    (row) => row.role === "beneficiary",
  );
  const recordedBeneficiaryRows = effectiveBeneficiaryRows.filter(
    (row) => row.basis === "recorded",
  );
  const explicitBeneficiaryShares =
    recordedBeneficiaryRows.length > 0
      ? buildAllocationPartyShares(recordedBeneficiaryRows, effectiveParties)
      : buildPartyShares(
          attributions.filter((row) => row.role === "beneficiary"),
        );
  const derivedBeneficiaryShares = buildAllocationPartyShares(
    effectiveBeneficiaryRows.filter((row) => row.basis !== "recorded"),
    effectiveParties,
  );
  const beneficiaryShares =
    explicitBeneficiaryShares.length > 0
      ? explicitBeneficiaryShares
      : derivedBeneficiaryShares;
  const derivedBeneficiaryBasis =
    effectiveBeneficiaryRows.find((row) => row.basis !== "recorded")?.basis ??
    null;

  const distinctSettlementAccounts = new Map<
    string,
    { accountShortcode: string; accountName: string }
  >();
  for (const txRow of settlement?.transactions ?? []) {
    distinctSettlementAccounts.set(txRow.accountShortcode, {
      accountShortcode: txRow.accountShortcode,
      accountName: txRow.accountName,
    });
  }
  const soleSettlementAccount =
    distinctSettlementAccounts.size === 1
      ? [...distinctSettlementAccounts.values()][0]!
      : null;

  const beneficiarySource: {
    tier: ProvenanceLayerTier;
    layerKey: ProvenanceLayerKey;
    sourceLabel: string;
    sourceRef: EntityRef | null;
  } =
    explicitBeneficiaryShares.length > 0
      ? {
          tier: "member_override",
          layerKey: "manual",
          sourceLabel: "ExpenseAttribution (beneficiary)",
          sourceRef: subject,
        }
      : derivedBeneficiaryBasis === "derived_from_payment"
        ? {
            tier: "bank_settlement",
            layerKey: "bank",
            sourceLabel: soleSettlementAccount
              ? `Account ${soleSettlementAccount.accountName}`
              : "Payment account owner",
            sourceRef: soleSettlementAccount
              ? {
                  entityKind: "financialAccount",
                  entityId: soleSettlementAccount.accountShortcode,
                }
              : null,
          }
        : derivedBeneficiaryBasis === "derived_from_purchaser"
          ? {
              tier: "primary_evidence",
              layerKey: "order",
              sourceLabel: expenseRow?.purchaseShortcode
                ? `Purchase ${expenseRow.purchaseShortcode} purchaser`
                : "Order purchaser",
              sourceRef: expenseRow?.purchaseShortcode
                ? {
                    entityKind: "purchase",
                    entityId: expenseRow.purchaseShortcode,
                  }
                : null,
            }
          : {
              tier: "derived_rule",
              layerKey: "policy",
              sourceLabel: "Household default",
              sourceRef: null,
            };

  const funderRole = buildFunderRole({
    funderShares,
    cardShares: derivedFunderShares,
    fallbackAccount: soleSettlementAccount,
    explicitSourceRef: subject,
    whyField: "funders",
  });

  const hasUnownedFunder = effectiveFunderRows.some(
    (row) => row.basis === "unowned_account",
  );
  const funderUnsetCandidate = (() => {
    if (funderRole.shares.length > 0 && !hasUnownedFunder) return [];
    const hasNotYetPaid = effectiveFunderRows.some(
      (row) => row.basis === "not_yet_paid",
    );
    const isUnpriced = expenseRow?.cost === null;
    return [
      makeCandidate({
        idSeed: `${code}:funder:unset`,
        layerKey: "bank",
        sourceLabel: hasUnownedFunder
          ? soleSettlementAccount
            ? `Account ${soleSettlementAccount.accountName}`
            : "Payment account"
          : expenseRow?.purchaseShortcode
            ? `Purchase ${expenseRow.purchaseShortcode}`
            : "Funder attribution",
        value: isUnpriced
          ? "Unpriced — add cost to attribute"
          : hasNotYetPaid
            ? "Committed, not yet paid"
            : hasUnownedFunder
              ? "Paid from an account with no funding owner recorded for this date"
              : expenseRow?.purchaseShortcode
                ? "No qualifying bank settlement linked to Purchase"
                : "Not linked to a Purchase",
        status: "unset",
        entityRef: hasUnownedFunder
          ? soleSettlementAccount
            ? {
                entityKind: "financialAccount",
                entityId: soleSettlementAccount.accountShortcode,
              }
            : null
          : expenseRow?.purchaseShortcode
            ? {
                entityKind: "purchase",
                entityId: expenseRow.purchaseShortcode,
              }
            : null,
      }),
    ];
  })();

  facts.push(
    makeFactRow({
      id: "funder",
      label: "Funder split",
      effectiveValue: funderRole.shares.length > 0 ? funderRole.summary : null,
      whyField: "funders",
      candidates: [
        ...(funderShares.length > 0
          ? [
              makeCandidate({
                idSeed: `${code}:funder:explicit`,
                layerKey: "manual",
                sourceLabel: "ExpenseAttribution (funder)",
                value: summarizeShares(funderShares),
                status: "won",
                entityRef: subject,
              }),
            ]
          : []),
        ...(derivedFunderShares.length > 0
          ? [
              makeCandidate({
                idSeed: `${code}:funder:card`,
                layerKey: "bank",
                sourceLabel: soleSettlementAccount
                  ? `Account ${soleSettlementAccount.accountName}`
                  : "Payment accounts",
                value: summarizeShares(derivedFunderShares),
                status: funderShares.length === 0 ? "won" : "overridden",
                entityRef: soleSettlementAccount
                  ? {
                      entityKind: "financialAccount",
                      entityId: soleSettlementAccount.accountShortcode,
                    }
                  : null,
              }),
            ]
          : []),
        ...funderUnsetCandidate,
      ],
    }),
    makeFactRow({
      id: "beneficiary",
      label: "Beneficiary split",
      effectiveValue:
        beneficiaryShares.length > 0
          ? summarizeShares(beneficiaryShares)
          : null,
      whyField: "beneficiaries",
      candidates:
        beneficiaryShares.length > 0
          ? [
              makeCandidate({
                idSeed: `${code}:beneficiary`,
                layerKey: beneficiarySource.layerKey,
                sourceLabel: beneficiarySource.sourceLabel,
                value: summarizeShares(beneficiaryShares),
                status: "won",
                entityRef: beneficiarySource.sourceRef,
              }),
            ]
          : [
              makeCandidate({
                idSeed: `${code}:beneficiary:unset`,
                layerKey: "policy",
                sourceLabel: "Beneficiary allocation",
                value: "Unassigned",
                status: "unset",
              }),
            ],
    }),
  );

  const firstCopy = linkedCopies[0];
  const firstCopyOwner = firstCopy
    ? (ownershipTraces.get(firstCopy.id)?.ownership.effectiveOwner ?? null)
    : null;

  return {
    facts,
    roles: [
      buildPurchaserRole(purchaserInfo, null),
      funderRole,
      buildBeneficiaryRole({
        shares: beneficiaryShares,
        sourceLabel: beneficiarySource.sourceLabel,
        sourceRef: beneficiarySource.sourceRef,
        whyField: "beneficiaries",
        tier: beneficiarySource.tier,
        layerKey: beneficiarySource.layerKey,
      }),
      {
        role: "physical_owner",
        label: "Physical Owner",
        summary: firstCopy
          ? (firstCopyOwner?.name ??
            (firstCopy.ownershipMode === "explicit" ? "Household" : "Unknown"))
          : "No linked physical copy",
        state: firstCopy ? "resolved" : "unset",
        tier: "primary_evidence",
        layerKey: "photo",
        sourceLabel: firstCopy ? `Inventory ${firstCopy.shortcode}` : null,
        sourceRef: firstCopy
          ? { entityKind: "inventory", entityId: firstCopy.shortcode }
          : null,
        whyField: null,
        shares: firstCopyOwner
          ? [
              {
                partyRef: {
                  entityKind: "ledgerParty",
                  entityId: firstCopyOwner.id,
                },
                partyName: firstCopyOwner.name,
                sharePercent: 100,
                amountMinor: null,
              },
            ]
          : [],
      },
    ],
    redactedSources: observations.redactedCount,
  };
}
