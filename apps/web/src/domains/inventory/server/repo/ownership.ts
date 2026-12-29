import { fieldProvenance } from "@cubby/schemas/field-envelope";
import type { FieldDecisionStep } from "@cubby/schemas/field-explanation";
import type {
  FieldResolution,
  ResolvedListItem,
} from "@cubby/schemas/field-resolution";
import type {
  ExpenseId,
  InventoryId,
  LedgerPartyId,
  ProductId,
  PurchaseId,
  PurchaseShortcode,
  VendorAccountId,
} from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  inventoryOwnershipMode,
  storedInventoryOwnership,
  type EffectiveInventoryOwnership,
} from "@cubby/schemas/inventory-ownership";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { OWNER_FILTER_HOUSEHOLD } from "@cubby/schemas/values/filter";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { soleCardAccessSql } from "~/domains/financial-account/server/repo/purchaser";
import { settlementTransactionSql } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import {
  resolveBeneficiaryEvidence,
  resolvePaymentEvidence,
} from "~/domains/inventory/server/repo/ownership-evidence";
import { householdLocalDate } from "~/lib/household-date";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import {
  expenseAcquisitionSql,
  actualExpense,
} from "~/server/db/computed/expense-aggregate-sql";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { declaredStoredSourceSql } from "~/server/db/derived-source-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { quotedTable } from "~/server/db/helpers/related";
import {
  entityLink,
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  inventoryEntry,
  ledgerParty,
  product,
  purchase,
  vendorAccount,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";

type OwnershipEntry = Pick<
  typeof inventoryEntry.$inferSelect,
  "id" | "productId" | "ownershipMode" | "ownerLedgerPartyId"
>;

type IndividualParty = {
  id: LedgerPartyId;
  shortcode: string;
  name: string;
  kind: "member" | "guest";
};

type Acquisition = {
  key: string;
  purchaseId: PurchaseId | null;
  purchaseShortcode: string | null;
  expenseIds: string[];
  expenseInternalIds: ExpenseId[];
  vendorAccountId: VendorAccountId | null;
};

type InheritedSource =
  | "inherited_beneficiary"
  | "inherited_vendor_account"
  | "inherited_payment_account";

/** One rung of the inheritance ladder, kept even when an earlier rung wins so
 * an explanation can show what it overrode. */
export type InventoryOwnershipStep = {
  source: InheritedSource | "acquisition";
  reason: FieldDecisionStep["reason"];
  effect: FieldDecisionStep["effect"];
  observed: FieldDecisionStep["observed"];
  owner: IndividualParty | null;
  /** This rung's evidence settles the inherited owner, even as ambiguous. */
  decides: boolean;
  ref: {
    entityKind: "purchase" | "expense" | "vendorAccount" | "financialAccount";
    entityId: string;
  } | null;
};

type InheritedCandidate = {
  owner: IndividualParty | null;
  source: InheritedSource | "unresolved";
  acquisition: Acquisition | null;
  fingerprintEvidence: unknown;
  steps: InventoryOwnershipStep[];
};

const isIndividual = <Party extends { kind: string }>(
  party: Party | undefined,
): party is Party & { kind: "member" | "guest" } =>
  party?.kind === "member" || party?.kind === "guest";

const today = (): string => householdLocalDate();

const acquisitionStep = (
  acquisitions: Acquisition[],
): InventoryOwnershipStep => ({
  source: "acquisition",
  reason:
    acquisitions.length === 0
      ? "acquisition_absent"
      : acquisitions.length === 1
        ? "acquisition_single"
        : "acquisition_multiple",
  effect: acquisitions.length === 1 ? "context" : "blocked",
  owner: null,
  decides: acquisitions.length !== 1,
  ref: null,
  observed: [
    {
      label: "Applicable acquisitions",
      entity: null,
      value: { count: acquisitions.length },
    },
    ...acquisitions.map((acquisition) => ({
      label: "Acquisition",
      entity: acquisition.purchaseShortcode
        ? {
            entityKind: "purchase" as const,
            entityId: acquisition.purchaseShortcode,
          }
        : acquisition.expenseIds[0]
          ? {
              entityKind: "expense" as const,
              entityId: acquisition.expenseIds[0],
            }
          : null,
      value: { expenses: acquisition.expenseIds },
    })),
  ],
});

const unresolvedCandidate = (
  acquisitions: Acquisition[] = [],
): InheritedCandidate => ({
  owner: null,
  source: "unresolved",
  acquisition: null,
  fingerprintEvidence: null,
  steps: [acquisitionStep(acquisitions)],
});

const loadAcquisitionExpenseRows = async (
  client: DrizzleClient | DrizzleTransaction,
  productIds: ProductId[],
) =>
  await client
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      productId: expense.productId,
      purchaseId: expense.purchaseId,
    })
    .from(expense)
    .where(
      and(
        inArray(expense.productId, productIds),
        notDeleted(expense),
        actualExpense(),
        lte(expense.date, today()),
        sql.raw(expenseAcquisitionSql(quotedTable(expense))),
      ),
    );

type AcquisitionExpenseRow = Awaited<
  ReturnType<typeof loadAcquisitionExpenseRows>
>[number];

const loadSparsePurchaseRows = async (
  client: DrizzleClient | DrizzleTransaction,
  productIds: ProductId[],
) =>
  await client
    .select({
      productId: entityLink.toEntityId,
      purchaseId: purchase.id,
      purchaseShortcode: purchase.shortcode,
      vendorAccountId: purchase.vendorAccountId,
    })
    .from(entityLink)
    .innerJoin(
      purchase,
      and(
        eq(entityLink.fromEntityId, purchase.id),
        notDeleted(purchase),
        lte(purchase.date, today()),
      ),
    )
    .where(
      and(
        inArray(entityLink.toEntityId, productIds),
        liveLinks("purchaseProduct"),
      ),
    )
    .then((rows) =>
      rows.map((row) => ({
        ...row,
        productId: parseEntityId("product", row.productId),
      })),
    );

type SparsePurchaseRow = Awaited<
  ReturnType<typeof loadSparsePurchaseRows>
>[number];

const loadPurchaseRows = async (
  client: DrizzleClient | DrizzleTransaction,
  purchaseIds: PurchaseId[],
) => {
  if (purchaseIds.length === 0) return [];
  return await client
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      vendorAccountId: purchase.vendorAccountId,
      date: purchase.date,
    })
    .from(purchase)
    .where(and(inArray(purchase.id, purchaseIds), notDeleted(purchase)));
};

type PurchaseRow = Awaited<ReturnType<typeof loadPurchaseRows>>[number];

const loadPurchaseExpenseRows = async (
  client: DrizzleClient | DrizzleTransaction,
  purchaseIds: PurchaseId[],
) => {
  if (purchaseIds.length === 0) return [];
  return await client
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      purchaseId: expense.purchaseId,
      productId: expense.productId,
      isAcquisition: sql<boolean>`${sql.raw(
        expenseAcquisitionSql(quotedTable(expense)),
      )}`,
    })
    .from(expense)
    .where(
      and(
        inArray(expense.purchaseId, purchaseIds),
        notDeleted(expense),
        actualExpense(),
        lte(expense.date, today()),
      ),
    );
};

type PurchaseExpenseRow = Awaited<
  ReturnType<typeof loadPurchaseExpenseRows>
>[number];

export function applicablePurchaseProductLines<
  T extends { productId: ProductId | null },
>(lines: readonly T[], productId: ProductId): T[] {
  const productLines = lines.filter((line) => line.productId === productId);
  return productLines.length > 0
    ? productLines
    : lines.filter((line) => line.productId === null);
}

type SingleAcquisition = { productId: ProductId; acquisition: Acquisition };

const groupPurchaseExpenses = (rows: PurchaseExpenseRow[]) => {
  const grouped = new Map<PurchaseId, PurchaseExpenseRow[]>();
  for (const row of rows) {
    if (!row.purchaseId) continue;
    const purchaseRows = grouped.get(row.purchaseId) ?? [];
    purchaseRows.push(row);
    grouped.set(row.purchaseId, purchaseRows);
  }
  return grouped;
};

const addAcquisition = (
  acquisitionsByProduct: Map<ProductId, Map<string, Acquisition>>,
  productId: ProductId,
  acquisition: Acquisition,
) => {
  const acquisitions = acquisitionsByProduct.get(productId) ?? new Map();
  const existing = acquisitions.get(acquisition.key);
  const merged = existing
    ? {
        ...existing,
        expenseIds: [
          ...new Set([...existing.expenseIds, ...acquisition.expenseIds]),
        ].sort((a, b) => a.localeCompare(b)),
        expenseInternalIds: [
          ...new Set([
            ...existing.expenseInternalIds,
            ...acquisition.expenseInternalIds,
          ]),
        ].sort((a, b) => a.localeCompare(b)),
      }
    : acquisition;
  acquisitions.set(acquisition.key, merged);
  acquisitionsByProduct.set(productId, acquisitions);
};

const collectAcquisitions = (args: {
  acquisitionExpenseRows: AcquisitionExpenseRow[];
  sparseRows: SparsePurchaseRow[];
  purchaseById: Map<PurchaseId, PurchaseRow>;
  expensesByPurchase: Map<PurchaseId, PurchaseExpenseRow[]>;
}): Map<ProductId, Map<string, Acquisition>> => {
  const acquisitionsByProduct = new Map<ProductId, Map<string, Acquisition>>();
  for (const row of args.acquisitionExpenseRows) {
    if (!row.productId) continue;
    const purchaseRow = row.purchaseId
      ? args.purchaseById.get(row.purchaseId)
      : undefined;
    if (purchaseRow && purchaseRow.date !== null && purchaseRow.date > today())
      continue;
    addAcquisition(acquisitionsByProduct, row.productId, {
      // A removed Purchase no longer supplies a live Product-Purchase
      // relationship, while the Product-linked Expense remains canonical.
      key: purchaseRow ? `purchase:${purchaseRow.id}` : `expense:${row.id}`,
      purchaseId: purchaseRow?.id ?? null,
      purchaseShortcode: purchaseRow?.shortcode ?? null,
      expenseIds: [row.shortcode],
      expenseInternalIds: [row.id],
      vendorAccountId: purchaseRow?.vendorAccountId ?? null,
    });
  }

  for (const row of args.sparseRows) {
    const lines = args.expensesByPurchase.get(row.purchaseId) ?? [];
    const applicableLines = applicablePurchaseProductLines(
      lines,
      row.productId,
    );
    // Unrelated product lines never become evidence for this product. A sparse
    // link with no applicable lines remains valid lump-sum provenance.
    if (
      applicableLines.length > 0 &&
      applicableLines.every((line) => !line.isAcquisition)
    ) {
      continue;
    }
    addAcquisition(acquisitionsByProduct, row.productId, {
      key: `purchase:${row.purchaseId}`,
      purchaseId: row.purchaseId,
      purchaseShortcode: row.purchaseShortcode,
      expenseIds: applicableLines
        .filter((line) => line.isAcquisition)
        .map((line) => line.shortcode)
        .sort(),
      expenseInternalIds: applicableLines
        .filter((line) => line.isAcquisition)
        .map((line) => line.id)
        .sort(),
      vendorAccountId: row.vendorAccountId,
    });
  }

  return acquisitionsByProduct;
};

const loadBeneficiaryRows = async (
  client: DrizzleClient | DrizzleTransaction,
  expenseCodes: string[],
) => {
  if (expenseCodes.length === 0) return [];
  return await client
    .select({
      expenseShortcode: expense.shortcode,
      ledgerPartyId: expenseAttribution.ledgerPartyId,
      weight: expenseAttribution.weight,
    })
    .from(expenseAttribution)
    .innerJoin(
      expense,
      and(
        eq(expenseAttribution.expenseId, expense.id),
        inArray(expense.shortcode, expenseCodes),
        notDeleted(expense),
      ),
    )
    .where(
      and(
        eq(expenseAttribution.role, "beneficiary"),
        notDeleted(expenseAttribution),
      ),
    );
};

type BeneficiaryRow = Awaited<ReturnType<typeof loadBeneficiaryRows>>[number];

const loadVendorDefaults = async (
  client: DrizzleClient | DrizzleTransaction,
  ids: VendorAccountId[],
) => {
  if (ids.length === 0) return [];
  return await client
    .select({
      id: vendorAccount.id,
      shortcode: vendorAccount.shortcode,
      ledgerPartyId: vendorAccount.ledgerPartyId,
      enabled: vendorAccount.inventoryOwnerDefaultEnabled,
    })
    .from(vendorAccount)
    .where(and(inArray(vendorAccount.id, ids), notDeleted(vendorAccount)));
};

type VendorDefault = Awaited<ReturnType<typeof loadVendorDefaults>>[number];

const loadPaymentDefaults = async (
  client: DrizzleClient | DrizzleTransaction,
  purchaseIds: PurchaseId[],
) => {
  if (purchaseIds.length === 0) return [];
  const primaryCardholder = effectiveFieldSql(
    "financialAccount",
    "primaryCardholderId",
    quotedTable(financialAccount),
  );
  const chargeDate = sql`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})`;
  const noAuthorizedUsers = sql`jsonb_array_length(${financialAccount.authorizedUsers}) = 0`;
  const soleAccess = sql<boolean>`(
    (${primaryCardholder} IS NULL OR ${primaryCardholder} = ${financialAccount.ledgerPartyId})
    AND (
      ${noAuthorizedUsers}
      OR (
        ${soleCardAccessSql(sql`${financialAccount.authorizedUsers}`, chargeDate)}
        AND ${soleCardAccessSql(sql`${financialAccount.authorizedUsers}`, sql`${purchase.date}`)}
      )
    )
  )`;
  return await client
    .select({
      purchaseId: financialTransactionAllocation.purchaseId,
      ledgerPartyId: financialAccount.ledgerPartyId,
      soleAccess,
      accountId: financialAccount.id,
      accountShortcode: financialAccount.shortcode,
      transactionId: financialTransaction.id,
      transactionShortcode: financialTransaction.shortcode,
      allocationAmount: minorToDollarsSql(
        financialTransactionAllocation.amountMinor,
        "numeric",
      ).mapWith(Number),
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      purchase,
      and(
        eq(financialTransactionAllocation.purchaseId, purchase.id),
        notDeleted(purchase),
      ),
    )
    .innerJoin(
      financialTransaction,
      and(
        eq(
          financialTransactionAllocation.transactionId,
          financialTransaction.id,
        ),
        settlementTransactionSql(sql.raw(quotedTable(financialTransaction))),
      ),
    )
    .innerJoin(
      financialAccount,
      and(
        eq(financialTransaction.accountId, financialAccount.id),
        notDeleted(financialAccount),
      ),
    )
    .where(
      and(
        inArray(financialTransactionAllocation.purchaseId, purchaseIds),
        notDeleted(financialTransactionAllocation),
        sql`${financialTransaction.amount} > 0`,
        sql`${financialTransactionAllocation.amountMinor} > 0`,
      ),
    );
};

type PaymentDefault = Awaited<ReturnType<typeof loadPaymentDefaults>>[number];

const loadIndividualParties = async (
  client: DrizzleClient | DrizzleTransaction,
  ids: LedgerPartyId[],
) => {
  if (ids.length === 0) return [];
  return await client
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
      kind: ledgerParty.kind,
    })
    .from(ledgerParty)
    .where(and(inArray(ledgerParty.id, ids), notDeleted(ledgerParty)));
};

const indexBeneficiaries = (rows: BeneficiaryRow[]) => {
  const grouped = new Map<string, BeneficiaryRow[]>();
  for (const row of rows) {
    const values = grouped.get(row.expenseShortcode) ?? [];
    values.push(row);
    grouped.set(row.expenseShortcode, values);
  }
  return grouped;
};

const indexPayments = (rows: PaymentDefault[]) => {
  const grouped = new Map<PurchaseId, PaymentDefault[]>();
  for (const row of rows) {
    const values = grouped.get(row.purchaseId) ?? [];
    values.push(row);
    grouped.set(row.purchaseId, values);
  }
  return grouped;
};

const resolveInheritedCandidate = (args: {
  acquisition: Acquisition;
  parties: Map<LedgerPartyId, IndividualParty>;
  partyDetails: Map<
    LedgerPartyId,
    Awaited<ReturnType<typeof loadIndividualParties>>[number]
  >;
  beneficiariesByExpense: Map<string, BeneficiaryRow[]>;
  vendorDefaultById: Map<VendorAccountId, VendorDefault>;
  paymentByPurchase: Map<PurchaseId, PaymentDefault[]>;
}): InheritedCandidate => {
  const { acquisition } = args;
  const partyEvidence = (id: LedgerPartyId | null) => {
    const party = id ? args.partyDetails.get(id) : undefined;
    return party
      ? { id: party.shortcode, name: party.name, kind: party.kind }
      : null;
  };
  const beneficiary = acquisition.expenseIds.flatMap(
    (id) => args.beneficiariesByExpense.get(id) ?? [],
  );
  const beneficiaryResolution = resolveBeneficiaryEvidence({
    applicableExpenseIds: acquisition.expenseIds,
    rows: beneficiary,
    isIndividual: (id) => args.parties.has(id),
  });
  const beneficiaryOwnerId =
    beneficiaryResolution.status === "owner"
      ? beneficiaryResolution.ownerId
      : null;
  const firstExpense = acquisition.expenseIds[0];
  const beneficiaryStep: InventoryOwnershipStep = {
    source: "inherited_beneficiary",
    reason: beneficiaryResolution.reason,
    effect:
      beneficiaryResolution.status === "none"
        ? "fallback"
        : beneficiaryResolution.status === "owner"
          ? "used"
          : "blocked",
    observed: acquisition.expenseIds.map((id) => ({
      label: "Expense beneficiaries",
      fields: ["beneficiaries"],
      entity: { entityKind: "expense", entityId: id },
      value: {
        beneficiaries: (args.beneficiariesByExpense.get(id) ?? []).map(
          (row) => ({
            party: partyEvidence(row.ledgerPartyId),
            partyPresent: row.ledgerPartyId !== null,
            weight: row.weight,
          }),
        ),
      },
    })),
    owner: beneficiaryOwnerId
      ? (args.parties.get(beneficiaryOwnerId) ?? null)
      : null,
    decides: beneficiaryResolution.status !== "none",
    ref: acquisition.purchaseShortcode
      ? { entityKind: "purchase", entityId: acquisition.purchaseShortcode }
      : firstExpense
        ? { entityKind: "expense", entityId: firstExpense }
        : null,
  };

  const vendorDefault = acquisition.vendorAccountId
    ? args.vendorDefaultById.get(acquisition.vendorAccountId)
    : undefined;
  const vendorStep: InventoryOwnershipStep = {
    source: "inherited_vendor_account",
    reason: !vendorDefault
      ? "vendor_absent"
      : !vendorDefault.enabled
        ? "vendor_disabled"
        : !args.parties.has(vendorDefault.ledgerPartyId)
          ? "vendor_unusable"
          : "vendor_enabled",
    effect: vendorDefault?.enabled
      ? args.parties.has(vendorDefault.ledgerPartyId)
        ? "used"
        : "blocked"
      : "fallback",
    observed: vendorDefault
      ? [
          {
            label: "Vendor account policy",
            fields: ["inventoryOwnerDefaultEnabled", "ledgerPartyId"],
            entity: {
              entityKind: "vendorAccount",
              entityId: vendorDefault.shortcode,
            },
            value: {
              inventoryOwnerDefaultEnabled: vendorDefault.enabled,
              party: partyEvidence(vendorDefault.ledgerPartyId),
              partyPresent: true,
            },
          },
        ]
      : [],
    owner: vendorDefault?.enabled
      ? (args.parties.get(vendorDefault.ledgerPartyId) ?? null)
      : null,
    decides: vendorDefault?.enabled ?? false,
    ref: vendorDefault
      ? { entityKind: "vendorAccount", entityId: vendorDefault.shortcode }
      : null,
  };

  const payments = acquisition.purchaseId
    ? (args.paymentByPurchase.get(acquisition.purchaseId) ?? [])
    : [];
  const paymentResolution = resolvePaymentEvidence({
    rows: payments,
    isIndividual: (id) => args.parties.has(id),
  });
  const paymentOwnerId = paymentResolution.ownerId;
  const paymentAccounts = [
    ...new Set(payments.map((row) => row.accountShortcode)),
  ];
  const paymentStep: InventoryOwnershipStep = {
    source: "inherited_payment_account",
    reason: paymentResolution.reason,
    effect: paymentOwnerId ? "used" : "blocked",
    observed: payments.map((row) => ({
      label: "Payment account",
      fields: ["ledgerPartyId"],
      entity: {
        entityKind: "financialAccount",
        entityId: row.accountShortcode,
      },
      value: {
        soleAccess: row.soleAccess,
        party: partyEvidence(row.ledgerPartyId),
        partyPresent: row.ledgerPartyId !== null,
        transaction: row.transactionShortcode,
        allocationAmount: row.allocationAmount,
      },
    })),
    owner: paymentOwnerId ? (args.parties.get(paymentOwnerId) ?? null) : null,
    // The last rung always settles: no payment evidence is itself unresolved.
    decides: true,
    ref:
      paymentAccounts.length === 1 && paymentAccounts[0]
        ? { entityKind: "financialAccount", entityId: paymentAccounts[0] }
        : null,
  };

  const steps = [beneficiaryStep, vendorStep, paymentStep];
  const winner = steps.find((step) => step.decides) ?? paymentStep;
  for (const step of steps.slice(steps.indexOf(winner) + 1))
    step.effect = "overridden";
  const fingerprintEvidence =
    winner === beneficiaryStep
      ? {
          beneficiary: beneficiary
            .map((row) => ({
              expenseShortcode: row.expenseShortcode,
              ledgerPartyId: row.ledgerPartyId,
              weight: row.weight,
            }))
            .sort((a, b) =>
              `${a.expenseShortcode}:${a.ledgerPartyId ?? ""}`.localeCompare(
                `${b.expenseShortcode}:${b.ledgerPartyId ?? ""}`,
              ),
            ),
        }
      : winner === vendorStep
        ? { vendorDefault }
        : {
            payments: payments
              .map((row) => ({
                transactionId: row.transactionId,
                accountId: row.accountId,
                allocationAmount: row.allocationAmount,
                soleAccess: row.soleAccess,
                ledgerPartyId: row.ledgerPartyId,
              }))
              .sort((a, b) => a.transactionId.localeCompare(b.transactionId)),
            vendorDefault: vendorDefault ?? null,
          };
  return {
    owner: winner.owner,
    source:
      winner.owner && winner.source !== "acquisition"
        ? winner.source
        : "unresolved",
    acquisition,
    fingerprintEvidence,
    steps: [acquisitionStep([acquisition]), ...steps],
  };
};

/** Every recorded acquisition of each product, keyed as the inheritance ladder keys them. */
export async function loadProductAcquisitions(
  db: Database | DrizzleTransaction,
  productIds: ProductId[],
) {
  const client = unwrapDb(db);
  const [acquisitionExpenseRows, sparseRows] = await Promise.all([
    loadAcquisitionExpenseRows(client, productIds),
    loadSparsePurchaseRows(client, productIds),
  ]);
  const purchaseIds = [
    ...new Set([
      ...acquisitionExpenseRows.flatMap((row) =>
        row.purchaseId ? [row.purchaseId] : [],
      ),
      ...sparseRows.map((row) => row.purchaseId),
    ] satisfies PurchaseId[]),
  ];
  const [purchaseRows, purchaseExpenses] = await Promise.all([
    loadPurchaseRows(client, purchaseIds),
    loadPurchaseExpenseRows(client, purchaseIds),
  ]);
  const acquisitionsByProduct = collectAcquisitions({
    acquisitionExpenseRows,
    sparseRows,
    purchaseById: new Map(purchaseRows.map((row) => [row.id, row])),
    expensesByPurchase: groupPurchaseExpenses(purchaseExpenses),
  });
  return { acquisitionsByProduct, purchaseIds };
}

/**
 * Resolve inheritance for every requested product in one bounded set of
 * queries. Acquisition identity is a Purchase where one exists, otherwise the
 * acquisition Expense itself. The map therefore deduplicates repeated lines
 * and an overlapping sparse `purchaseProduct` link by construction.
 */
async function loadInheritedCandidates(
  db: Database | DrizzleTransaction,
  productIds: ProductId[],
): Promise<Map<ProductId, InheritedCandidate>> {
  const unresolved = new Map(
    productIds.map((id) => [id, unresolvedCandidate()] as const),
  );
  if (productIds.length === 0) return unresolved;
  const client = unwrapDb(db);
  const { acquisitionsByProduct, purchaseIds } = await loadProductAcquisitions(
    db,
    productIds,
  );
  const singleAcquisitions: SingleAcquisition[] = [];
  for (const id of productIds) {
    const acquisitions = [...(acquisitionsByProduct.get(id)?.values() ?? [])];
    unresolved.set(id, unresolvedCandidate(acquisitions));
    if (acquisitions.length === 1)
      singleAcquisitions.push({ productId: id, acquisition: acquisitions[0]! });
  }
  if (singleAcquisitions.length === 0) return unresolved;

  const applicableExpenseCodes = [
    ...new Set(
      singleAcquisitions.flatMap(({ acquisition }) => acquisition.expenseIds),
    ),
  ];
  const vendorAccountIds = singleAcquisitions.flatMap(({ acquisition }) =>
    acquisition.vendorAccountId ? [acquisition.vendorAccountId] : [],
  );
  const [beneficiaryRows, vendorDefaults, paymentDefaults] = await Promise.all([
    loadBeneficiaryRows(client, applicableExpenseCodes),
    loadVendorDefaults(client, vendorAccountIds),
    loadPaymentDefaults(client, purchaseIds),
  ]);
  const candidatePartyIds = [
    ...new Set([
      ...beneficiaryRows.flatMap((row) =>
        row.ledgerPartyId ? [row.ledgerPartyId] : [],
      ),
      ...vendorDefaults.map((row) => row.ledgerPartyId),
      ...paymentDefaults.flatMap((row) =>
        row.ledgerPartyId ? [row.ledgerPartyId] : [],
      ),
    ] satisfies LedgerPartyId[]),
  ];
  const partyRows = await loadIndividualParties(client, candidatePartyIds);
  const parties = new Map(
    partyRows.filter(isIndividual).map((party) => [party.id, party]),
  );
  const partyDetails = new Map(partyRows.map((row) => [row.id, row]));
  const beneficiariesByExpense = indexBeneficiaries(beneficiaryRows);
  const vendorDefaultById = new Map(vendorDefaults.map((row) => [row.id, row]));
  const paymentByPurchase = indexPayments(paymentDefaults);

  for (const { productId, acquisition } of singleAcquisitions) {
    unresolved.set(
      productId,
      resolveInheritedCandidate({
        acquisition,
        parties,
        partyDetails,
        beneficiariesByExpense,
        vendorDefaultById,
        paymentByPurchase,
      }),
    );
  }
  return unresolved;
}

/** Each product's inheritance ladder, for explaining an unstocked product. */
export async function loadInheritedProductSteps(
  db: Database | DrizzleTransaction,
  productIds: ProductId[],
): Promise<Map<ProductId, InventoryOwnershipStep[]>> {
  const candidates = await loadInheritedCandidates(db, productIds);
  return new Map(
    [...candidates].map(([id, candidate]) => [id, candidate.steps] as const),
  );
}

/** The live person each product's stock inherits, before publication catches up. */
export async function loadInheritedProductOwners(
  db: Database | DrizzleTransaction,
  productIds: ProductId[],
): Promise<Map<ProductId, IndividualParty | null>> {
  const candidates = await loadInheritedCandidates(db, productIds);
  return new Map(
    [...candidates].map(([id, candidate]) => [id, candidate.owner] as const),
  );
}

const publicOwner = (party: IndividualParty | null) =>
  party
    ? {
        id: parseShortcodeFor("ledgerParty", party.shortcode),
        name: party.name,
        kind: party.kind,
      }
    : null;

const publicAcquisitionEvidence = (acquisition: Acquisition | null) =>
  acquisition
    ? {
        purchaseId: acquisition.purchaseShortcode
          ? parseShortcodeFor("purchase", acquisition.purchaseShortcode)
          : null,
        expenseIds: acquisition.expenseIds.map((id) =>
          parseShortcodeFor("expense", id),
        ),
        acquisitionKey: acquisition.key,
      }
    : null;

const resolveEntryOwnership = async (
  entry: OwnershipEntry,
  inherited: InheritedCandidate,
  explicit: IndividualParty | null,
): Promise<EffectiveInventoryOwnership> => {
  const effective =
    entry.ownershipMode === "explicit" ? explicit : inherited.owner;
  const fingerprintAcquisition = inherited.acquisition
    ? {
        key: inherited.acquisition.key,
        purchaseId: inherited.acquisition.purchaseId,
        purchaseShortcode: inherited.acquisition.purchaseShortcode,
        expenseIds: inherited.acquisition.expenseIds,
        vendorAccountId: inherited.acquisition.vendorAccountId,
      }
    : null;
  const evidenceFingerprint = await sha256Hex(
    JSON.stringify({
      ownershipMode: entry.ownershipMode,
      explicitOwnerId: explicit?.id ?? null,
      productId: entry.productId,
      acquisition: fingerprintAcquisition,
      inheritedOwnerId: inherited.owner?.id ?? null,
      inheritedSource: inherited.source,
      evidence: inherited.fingerprintEvidence,
    }),
  );
  return {
    mode: entry.ownershipMode,
    explicitOwner: publicOwner(explicit),
    effectiveOwner: publicOwner(effective),
    inheritedOwner: publicOwner(inherited.owner),
    source:
      entry.ownershipMode === "inherit"
        ? inherited.source
        : explicit
          ? "explicit"
          : "household",
    evidence: publicAcquisitionEvidence(inherited.acquisition),
    evidenceFingerprint,
    matchesInheritedOwner:
      entry.ownershipMode === "explicit" &&
      explicit !== null &&
      inherited.owner?.id === explicit.id,
  };
};

const INHERITED_SOURCE_PHRASES = {
  acquisition: "Acquisition context",
  inherited_beneficiary: "Purchase beneficiary",
  inherited_vendor_account: "Vendor account default",
  inherited_payment_account: "Payment account",
} satisfies Record<InventoryOwnershipStep["source"], string>;

const OWNERSHIP_SOURCE_ENTITY = {
  purchase: "purchase",
  expense: "expense",
  vendorAccount: "vendorAccount",
  financialAccount: "financialAccount",
} as const;

/**
 * The shared field resolution for an entry's Owner (`ownerLedgerPartyId`),
 * the same contract Project/Task assignees carry: explicit owner wins, an
 * explicit null is household stock (`none`), otherwise the acquisition
 * evidence supplies the inherited owner.
 */
export const inventoryOwnerResolution = (
  ownership: EffectiveInventoryOwnership,
  steps: readonly InventoryOwnershipStep[],
): FieldResolution => {
  // The first deciding rung settles it, even when it settles on nobody (two
  // beneficiaries); a lower rung naming someone does not win past it.
  const decider = steps.find((step) => step.decides);
  const winner = decider?.owner ? decider : undefined;
  const mode =
    ownership.mode === "inherit"
      ? "inherit"
      : ownership.explicitOwner
        ? "explicit"
        : "none";
  return {
    mode,
    storedValue: ownership.explicitOwner?.id ?? null,
    value: ownership.effectiveOwner?.id ?? null,
    fallbackValue: ownership.inheritedOwner?.id ?? null,
    source:
      mode === "inherit"
        ? winner
          ? INHERITED_SOURCE_PHRASES[winner.source]
          : "No unambiguous acquisition evidence"
        : mode === "none"
          ? "Household stock"
          : "Set on this entry",
    sourceEntity:
      mode === "inherit" && winner?.ref
        ? {
            entityKind: OWNERSHIP_SOURCE_ENTITY[winner.ref.entityKind],
            entityId: winner.ref.entityId,
            name: null,
          }
        : null,
    matchesFallback:
      ownership.inheritedOwner !== null &&
      ownership.explicitOwner?.id === ownership.inheritedOwner.id,
    canReset: mode !== "inherit",
  };
};

/**
 * The shared field resolution for an entry's Acquisition purchase
 * (`sourcePurchaseId`): an explicitly linked Purchase wins; otherwise the
 * product's single applicable acquisition supplies its Purchase.
 */
export const inventoryAcquisitionPurchaseResolution = (args: {
  explicitPurchaseShortcode: PurchaseShortcode | null;
  inferredPurchaseShortcode: PurchaseShortcode | null;
}): FieldResolution => {
  const explicit = args.explicitPurchaseShortcode;
  const inferred = args.inferredPurchaseShortcode;
  const mode = explicit !== null ? "explicit" : "inherit";
  return {
    mode,
    storedValue: explicit,
    value: explicit ?? inferred,
    fallbackValue: inferred,
    source:
      mode === "explicit"
        ? "Linked on this entry"
        : inferred !== null
          ? "Inferred from the only recorded acquisition"
          : "No single recorded acquisition purchase",
    sourceEntity:
      mode === "inherit" && inferred !== null
        ? { entityKind: "purchase", entityId: inferred, name: null }
        : null,
    matchesFallback:
      explicit !== null && inferred !== null && explicit === inferred,
    canReset: mode === "explicit",
  };
};

type InventoryOwnershipTrace = {
  intent: Pick<FieldDecisionStep, "source" | "reason" | "effect" | "observed">;
  ownership: EffectiveInventoryOwnership;
  acquisition: Acquisition | null;
  steps: InventoryOwnershipStep[];
  fallbackSource: FieldResolution["sourceEntity"];
};

/** Each entry's effective ownership plus the inheritance ladder behind it. */
export async function loadInventoryOwnershipTraces(
  db: Database | DrizzleTransaction,
  entries: OwnershipEntry[],
): Promise<Map<InventoryId, InventoryOwnershipTrace>> {
  const productIds = [...new Set(entries.map((entry) => entry.productId))];
  // The explicit owners need no candidate, so the two reads run together.
  const [inheritedByProduct, explicitById] = await Promise.all([
    loadInheritedCandidates(db, productIds),
    loadExplicitOwners(db, entries),
  ]);
  return traceInventoryOwnership(entries, inheritedByProduct, explicitById);
}

/** The individual parties `entries` name as their explicit owners. */
async function loadExplicitOwners(
  db: Database | DrizzleTransaction,
  entries: readonly OwnershipEntry[],
): Promise<Map<LedgerPartyId, IndividualParty>> {
  const explicitIds = [
    ...new Set(
      entries.flatMap((entry) =>
        entry.ownerLedgerPartyId ? [entry.ownerLedgerPartyId] : [],
      ),
    ),
  ];
  const explicitRows = await loadIndividualParties(unwrapDb(db), explicitIds);
  return new Map(explicitRows.filter(isIndividual).map((row) => [row.id, row]));
}

/** Traces `entries` against loaded inherited candidates and explicit owners. */
async function traceInventoryOwnership(
  entries: readonly OwnershipEntry[],
  inheritedByProduct: ReadonlyMap<ProductId, InheritedCandidate>,
  explicitById: ReadonlyMap<LedgerPartyId, IndividualParty>,
): Promise<Map<InventoryId, InventoryOwnershipTrace>> {
  const resolved = new Map<InventoryId, InventoryOwnershipTrace>();
  for (const entry of entries) {
    const inherited =
      inheritedByProduct.get(entry.productId) ?? unresolvedCandidate();
    const explicit = entry.ownerLedgerPartyId
      ? (explicitById.get(entry.ownerLedgerPartyId) ?? null)
      : null;
    const decider = inherited.steps.find((step) => step.decides);
    resolved.set(entry.id, {
      intent: {
        source: "inventory",
        reason:
          entry.ownershipMode === "inherit"
            ? "inherit"
            : explicit
              ? "explicit"
              : "household",
        effect: entry.ownershipMode === "inherit" ? "fallback" : "used",
        observed: [
          {
            label: "Stored ownership intent",
            entity: null,
            value: {
              mode: entry.ownershipMode,
              owner: explicit?.shortcode ?? null,
              ownerPresent: entry.ownerLedgerPartyId !== null,
            },
          },
        ],
      },
      ownership: await resolveEntryOwnership(entry, inherited, explicit),
      acquisition: inherited.acquisition,
      steps:
        entry.ownershipMode === "explicit"
          ? inherited.steps.map((step) =>
              step.effect === "context"
                ? step
                : { ...step, effect: "overridden" },
            )
          : inherited.steps,
      fallbackSource:
        decider?.owner && decider.ref ? { ...decider.ref, name: null } : null,
    });
  }
  return resolved;
}

export async function loadEffectiveInventoryOwnership(
  db: Database | DrizzleTransaction,
  entries: OwnershipEntry[],
): Promise<Map<InventoryId, EffectiveInventoryOwnership>> {
  const traces = await loadInventoryOwnershipTraces(db, entries);
  return new Map(
    [...traces].map(([id, trace]) => [id, trace.ownership] as const),
  );
}

export async function loadEffectiveInventoryOwnershipById(
  db: Database | DrizzleTransaction,
  id: InventoryId,
): Promise<EffectiveInventoryOwnership | null> {
  const [row] = await unwrapDb(db)
    .select({
      id: inventoryEntry.id,
      productId: inventoryEntry.productId,
      ownershipMode: inventoryEntry.ownershipMode,
      ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
    })
    .from(inventoryEntry)
    .where(and(eq(inventoryEntry.id, id), notDeleted(inventoryEntry)))
    .limit(1);
  if (!row) return null;
  return (await loadEffectiveInventoryOwnership(db, [row])).get(id) ?? null;
}

/** The Owner resolution an entry reads with `patch` (its declared reset) applied. */
export async function inventoryOwnerResetResolution(
  db: Database | DrizzleTransaction,
  id: InventoryId,
  patch: Pick<OwnershipEntry, "ownershipMode" | "ownerLedgerPartyId">,
): Promise<FieldResolution> {
  const [row] = await unwrapDb(db)
    .select({ id: inventoryEntry.id, productId: inventoryEntry.productId })
    .from(inventoryEntry)
    .where(and(eq(inventoryEntry.id, id), notDeleted(inventoryEntry)))
    .limit(1);
  if (!row) throw new Error("Reset preview record was not found");
  const trace = (
    await loadInventoryOwnershipTraces(db, [{ ...row, ...patch }])
  ).get(id);
  if (!trace) throw new Error("Inventory ownership trace was not found");
  return inventoryOwnerResolution(trace.ownership, trace.steps);
}

/** The Acquisition purchase resolution an entry reads after clearing its explicit link. */
export async function inventoryAcquisitionPurchaseResetResolution(
  db: Database | DrizzleTransaction,
  id: InventoryId,
): Promise<FieldResolution> {
  const [row] = await unwrapDb(db)
    .select({
      id: inventoryEntry.id,
      productId: inventoryEntry.productId,
      ownershipMode: inventoryEntry.ownershipMode,
      ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
    })
    .from(inventoryEntry)
    .where(and(eq(inventoryEntry.id, id), notDeleted(inventoryEntry)))
    .limit(1);
  if (!row) throw new Error("Reset preview record was not found");
  const trace = (await loadInventoryOwnershipTraces(db, [row])).get(id);
  if (!trace) throw new Error("Inventory ownership trace was not found");
  return inventoryAcquisitionPurchaseResolution({
    explicitPurchaseShortcode: null,
    inferredPurchaseShortcode: trace.ownership.evidence?.purchaseId ?? null,
  });
}

export async function assertIndividualOwner(
  db: DrizzleClient | DrizzleTransaction,
  ownerId: LedgerPartyId,
): Promise<void> {
  const [row] = await db
    .select({ kind: ledgerParty.kind })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.id, ownerId), notDeleted(ledgerParty)))
    .limit(1);
  if (!row || !isIndividual(row)) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Inventory can only be assigned to a live member or guest.",
    );
  }
}

/** An entry's Owner as the shared filter and rollup see it. */
type OwnerState =
  | {
      kind: "person";
      owner: NonNullable<EffectiveInventoryOwnership["effectiveOwner"]>;
    }
  | { kind: "household" }
  | { kind: "unknown" };

const ownerState = (ownership: EffectiveInventoryOwnership): OwnerState =>
  ownership.effectiveOwner
    ? { kind: "person", owner: ownership.effectiveOwner }
    : ownership.mode === "explicit"
      ? { kind: "household" }
      : { kind: "unknown" };

const liveOwnershipEntries = (
  db: Database | DrizzleTransaction,
  productIds?: readonly ProductId[],
) =>
  unwrapDb(db)
    .select({
      id: inventoryEntry.id,
      productId: inventoryEntry.productId,
      ownershipMode: inventoryEntry.ownershipMode,
      ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
    })
    .from(inventoryEntry)
    .where(
      and(
        notDeleted(inventoryEntry),
        productIds
          ? inArray(inventoryEntry.productId, [...productIds])
          : undefined,
      ),
    );

const withOwnerStates = <Entry extends { id: InventoryId }>(
  entries: readonly Entry[],
  ownership: ReadonlyMap<InventoryId, EffectiveInventoryOwnership>,
) =>
  entries.flatMap((entry) => {
    const resolved = ownership.get(entry.id);
    return resolved
      ? [{ ...entry, ownership: resolved, state: ownerState(resolved) }]
      : [];
  });

/**
 * Each Product's Owner rollup: the distinct effective owners of its live
 * entries (a person marked inherited when any of their entries only inherits
 * them), Household, Unknown; a Product with no live entry shows the owner its
 * single acquisition would hand an `inherit` row, or nothing.
 */
export async function computeProductOwners(
  db: Database | DrizzleTransaction,
  productIds: readonly ProductId[],
): Promise<Map<ProductId, ResolvedListItem[]>> {
  if (productIds.length === 0) return new Map();
  // One inherited-candidate pass serves both stocked products (each entry
  // traces against its product's candidate) and unstocked ones (the
  // candidate's owner is the rollup); it needs no entry, so it runs beside
  // the entry read rather than once after it for each population.
  const [{ liveEntries, explicitById }, candidates] = await Promise.all([
    liveOwnershipEntries(db, productIds).then(async (liveEntries) => ({
      liveEntries,
      explicitById: await loadExplicitOwners(db, liveEntries),
    })),
    loadInheritedCandidates(db, [...productIds]),
  ]);
  const traces = await traceInventoryOwnership(
    liveEntries,
    candidates,
    explicitById,
  );
  const states = withOwnerStates(
    liveEntries,
    new Map([...traces].map(([id, trace]) => [id, trace.ownership] as const)),
  );
  const result = new Map<ProductId, ResolvedListItem[]>();
  for (const id of productIds) {
    const entries = states.filter((entry) => entry.productId === id);
    if (entries.length === 0) {
      const owner = candidates.get(id)?.owner;
      result.set(
        id,
        owner
          ? [
              {
                label: `${owner.name} · from purchase`,
                ref: { entityKind: "ledgerParty", entityId: owner.shortcode },
                inherited: true,
              },
            ]
          : [],
      );
      continue;
    }
    const people = new Map<string, ResolvedListItem>();
    let household = false;
    let unknown = false;
    for (const { state, ownership } of entries) {
      if (state.kind === "household") household = true;
      else if (state.kind === "unknown") unknown = true;
      else {
        const isInherited = ownership.mode === "inherit";
        const existing = people.get(state.owner.id);
        people.set(state.owner.id, {
          label: state.owner.name,
          ref: { entityKind: "ledgerParty", entityId: state.owner.id },
          inherited: (existing?.inherited ?? false) || isInherited,
        });
      }
    }
    result.set(id, [
      ...[...people.values()].sort((a, b) => a.label.localeCompare(b.label)),
      ...(household
        ? [{ label: "Household", ref: null, inherited: false }]
        : []),
      ...(unknown ? [{ label: "Unknown", ref: null, inherited: true }] : []),
    ]);
  }
  return result;
}

/** Ordinary ownership hydration reads the published ladder, plus current own intent. */
export async function loadStoredInventoryOwnershipTraces(
  db: Database | DrizzleTransaction,
  entries: OwnershipEntry[],
): Promise<Map<InventoryId, InventoryOwnershipTrace>> {
  const [reads, explicit] = await Promise.all([
    loadStoredDerived(
      db,
      "inventory",
      entries.map((entry) => entry.id),
      ["ownership"],
    ),
    loadExplicitOwners(db, entries),
  ]);
  const out = new Map<InventoryId, InventoryOwnershipTrace>();
  for (const entry of entries) {
    const read = reads.get(entry.id)?.get("ownership");
    const parsed = storedInventoryOwnership.safeParse(read?.value);
    if (!read?.resultExists || !parsed.success) continue;
    const saved = parsed.data.ownership;
    const own = entry.ownerLedgerPartyId
      ? publicOwner(explicit.get(entry.ownerLedgerPartyId) ?? null)
      : null;
    const ownership = {
      ...saved,
      mode: entry.ownershipMode,
      explicitOwner: own,
      effectiveOwner:
        entry.ownershipMode === "explicit" ? own : saved.inheritedOwner,
      source:
        entry.ownershipMode === "explicit"
          ? own
            ? ("explicit" as const)
            : ("household" as const)
          : parsed.data.inheritedSource,
      matchesInheritedOwner:
        entry.ownershipMode === "explicit" &&
        own !== null &&
        own.id === saved.inheritedOwner?.id,
    };
    out.set(entry.id, {
      ownership,
      acquisition: null,
      steps: [],
      fallbackSource: parsed.data.fallbackSource,
      intent: {
        source: "inventory",
        reason:
          entry.ownershipMode === "inherit"
            ? "inherit"
            : own
              ? "explicit"
              : "household",
        effect: entry.ownershipMode === "inherit" ? "fallback" : "used",
        observed: [],
      },
    });
  }
  return out;
}

/** Current explicit intent wins immediately; a missing inherited snapshot stays NULL. */
export const inventoryOwnerFilterSql = () => sql`CASE
  WHEN ${inventoryEntry.ownershipMode} = ${inventoryOwnershipMode.enum.explicit} THEN COALESCE(
    (SELECT lp.shortcode FROM "LedgerParty" lp WHERE lp.id = ${inventoryEntry.ownerLedgerPartyId}
      AND ${notDeleted(alias(ledgerParty, "lp"))} AND lp.kind IN (${ledgerPartyKind.enum.member}, ${ledgerPartyKind.enum.guest})), ${OWNER_FILTER_HOUSEHOLD})
  ELSE (SELECT value->>'inheritedFilter' FROM (${declaredStoredSourceSql("inventory", "ownership", sql`${inventoryEntry.id}`)}) projected WHERE "decidedBy"#>>'{outcome,kind}' = 'value'
    AND "decidedBy"#>>'{provenance,kind}' <> ${fieldProvenance.options[0].shape.kind.value}) END`;

const explicitLivePurchaseIdSql = () =>
  sql<
    string | null
  >`(SELECT pu."id" FROM "Purchase" pu WHERE pu."id" = ${inventoryEntry.sourcePurchaseId} AND ${notDeleted("pu")})`;

const explicitLivePurchaseShortcodeSql = () =>
  sql<
    string | null
  >`(SELECT pu."shortcode" FROM "Purchase" pu WHERE pu."id" = ${inventoryEntry.sourcePurchaseId} AND ${notDeleted("pu")})`;

/**
 * Effective acquisition Purchase UUID: an explicit live `InventoryEntry.sourcePurchaseId`
 * wins immediately; otherwise falls back to the live Purchase named in the published
 * `ownership` snapshot (`ownership.evidence.purchaseId`).
 */
export const inventoryAcquisitionPurchaseIdSql = () => sql<
  string | null
>`COALESCE(
  ${explicitLivePurchaseIdSql()},
  (SELECT pu."id"
     FROM (${declaredStoredSourceSql("inventory", "ownership", sql`${inventoryEntry.id}`)}) projected
     INNER JOIN "Purchase" pu
       ON pu."shortcode" = projected.value#>>'{ownership,evidence,purchaseId}'
      AND ${notDeleted("pu")}
    WHERE projected."decidedBy"#>>'{outcome,kind}' = 'value')
)`;

/** Effective acquisition Purchase shortcode, matching {@link inventoryAcquisitionPurchaseIdSql}. */
export const inventoryAcquisitionPurchaseShortcodeSql = () => sql<
  string | null
>`COALESCE(
  ${explicitLivePurchaseShortcodeSql()},
  (SELECT pu."shortcode"
     FROM (${declaredStoredSourceSql("inventory", "ownership", sql`${inventoryEntry.id}`)}) projected
     INNER JOIN "Purchase" pu
       ON pu."shortcode" = projected.value#>>'{ownership,evidence,purchaseId}'
      AND ${notDeleted("pu")}
    WHERE projected."decidedBy"#>>'{outcome,kind}' = 'value')
)`;

/** NULL means membership awaits a publication; false is a known nonmatch. */
export const productOwnerFilterSql = (
  values: readonly string[],
  presence?: "has" | "none",
) => sql`(
  SELECT (
      ${
        values.length
          ? sql`ov.value->'ownerFilters' ?| ARRAY[${sql.join(
              values.map((value) => sql`${value}`),
              sql`, `,
            )}]::text[]`
          : sql`false`
      }
      OR ${presence === "has" ? sql`jsonb_array_length(ov.value->'owners') > 0` : presence === "none" ? sql`jsonb_array_length(ov.value->'owners') = 0` : sql`false`})
    FROM (${declaredStoredSourceSql("product", "ownership", sql`${product.id}`)}) ov WHERE ov."decidedBy"#>>'{outcome,kind}' = 'value')`;
