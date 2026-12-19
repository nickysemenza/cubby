import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  type ArtistId,
  type ExpenseId,
  type LedgerPartyId,
  type OutingId,
  type OutingSetId,
  type PlaceId,
  type ProductId,
  type ProjectId,
  type PurchaseId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  outingKindSchema,
  outingSetTypeSchema,
  outingTierSchema,
  placeKindSchema,
} from "@cubby/schemas/outing-fields";
import type {
  OutingReportId,
  PlotOutingsInput,
  PlotOutingsOutput,
} from "@cubby/schemas/plot";
import { allocateProportionalMinor } from "@cubby/schemas/values/money";
import {
  type SQL,
  and,
  asc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";

import { effectiveExpenseOutingSql } from "~/domains/expense/server/repo/expense-inheritance";
import { expenseJointAllocationSql } from "~/domains/expense/server/repo/expense-project-allocation";
import { apportionSharesAcrossParties } from "~/domains/expense/server/repo/flow-sankey";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import {
  loadOutingTicketCosts,
  type OutingMemberTicketCost,
} from "~/domains/outing/server/repo/outing-cost";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  artist,
  entityLink,
  expense,
  expenseAttribution,
  expenseContribution,
  inventoryEntry,
  ledgerParty,
  outing,
  outingAttendance,
  outingSet,
  outingSetArtist,
  outingSetAttendance,
  place,
  product,
  productCategory,
  project,
  purchase,
  rankingComparison,
  spendingCategory,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { createAppError } from "~/server/errors/app-error";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import {
  computePlotOutings,
  PERSONAL_OUTING_REPORTS,
  type OutingsAnalyticsDataset,
  type RawEntertainmentExpense,
  type RawOwnedArtistProduct,
} from "./compute";

function numericToNumber(value: string | number | null): number | null {
  if (value === null) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function compareOptionalId(a: string | null, b: string | null): number {
  const left = a ?? "";
  const right = b ?? "";
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Symmetric signed minor-unit split via `allocateProportionalMinor`, matching
 * `outing-cost.ts` so refunds cancel tied charges to 0n.
 */
function splitSignedMinor(
  totalMinor: bigint,
  weights: readonly bigint[],
): bigint[] {
  if (weights.length === 0 || totalMinor === 0n) {
    return weights.map(() => 0n);
  }
  const totalWeight = weights.reduce((acc, weight) => acc + weight, 0n);
  if (totalWeight <= 0n) {
    return weights.map(() => 0n);
  }
  if (totalMinor < 0n) {
    return allocateProportionalMinor(-totalMinor, weights).map(
      (share) => -share,
    );
  }
  return allocateProportionalMinor(totalMinor, weights);
}

/**
 * Runs async tasks with a strict concurrency cap so Cloudflare Worker Postgres
 * socket budgets (1 on MCP, 2 on HTTP/web) are never exceeded.
 */
async function runBounded<T>(
  tasks: readonly (() => Promise<T>)[],
  limit: number,
): Promise<T[]> {
  const results = Array.from<T>({ length: tasks.length });
  if (tasks.length === 0) return results;
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < tasks.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await tasks[idx]!();
    }
  };
  const workerCount = Math.min(Math.max(1, limit), tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function emptyDataset(
  members: OutingsAnalyticsDataset["members"],
): OutingsAnalyticsDataset {
  return {
    members,
    places: [],
    artists: [],
    artistMemberEdges: [],
    outings: [],
    sets: [],
    setArtists: [],
    outingAttendances: [],
    setAttendances: [],
    comparisons: [],
    ticketCosts: new Map<string, OutingMemberTicketCost>(),
    entertainmentExpenses: [],
    ownedArtistProducts: [],
  };
}

type OutingsQueryDb = ReturnType<typeof repositoryQueries>;

async function loadEntertainmentSpendingData(args: {
  queryDb: OutingsQueryDb;
  concurrency: number;
  dataset: OutingsAnalyticsDataset;
  guestPartyIds: ReadonlySet<LedgerPartyId>;
  loadAllOutings: () => Promise<OutingsAnalyticsDataset["outings"]>;
  loadPlacesByIds: (
    placeIds: readonly PlaceId[],
  ) => Promise<OutingsAnalyticsDataset["places"]>;
}) {
  const {
    queryDb,
    concurrency,
    dataset,
    guestPartyIds,
    loadAllOutings,
    loadPlacesByIds,
  } = args;
  const outingRows = await loadAllOutings();
  const outingIds: OutingId[] = outingRows.map((o) => o.id);
  const projectIds: ProjectId[] = [
    ...new Set(
      outingRows
        .map((o) => o.projectId)
        .filter((id): id is ProjectId => id !== null),
    ),
  ];
  const placeIds = outingRows
    .map((o) => o.placeId)
    .filter((id): id is PlaceId => id !== null);

  const effectiveOutingId = effectiveExpenseOutingSql('"Expense"');
  const expenseScopeClauses: SQL[] = [];
  if (outingIds.length > 0) {
    expenseScopeClauses.push(
      sql`${effectiveOutingId} = ANY(${uuidArrayParam(outingIds)})`,
    );
  }
  if (projectIds.length > 0) {
    expenseScopeClauses.push(inArray(expense.projectId, projectIds));
  }

  let projectRows: { id: ProjectId; shortcode: string; name: string }[] = [];
  let entertainmentExpenseRows: {
    id: ExpenseId;
    shortcode: string;
    name: string;
    date: string | null;
    economicRole: string;
    lineKind: string;
    costMinor: bigint | null;
    outingId: OutingId | null;
    projectId: ProjectId | null;
    purchaseId: typeof expense.$inferSelect.purchaseId;
    spendingCategoryId: typeof expense.$inferSelect.spendingCategoryId;
  }[] = [];

  await runBounded(
    [
      async () => {
        dataset.places = await loadPlacesByIds(placeIds);
      },
      async () => {
        if (projectIds.length === 0) return;
        projectRows = await queryDb
          .select({
            id: project.id,
            shortcode: project.shortcode,
            name: project.name,
          })
          .from(project)
          .where(and(inArray(project.id, projectIds), notDeleted(project)));
      },
      async () => {
        if (expenseScopeClauses.length === 0) return;
        entertainmentExpenseRows = await queryDb
          .select({
            id: expense.id,
            shortcode: expense.shortcode,
            name: expense.name,
            date: expense.date,
            economicRole: expense.economicRole,
            lineKind: expense.lineKind,
            costMinor: expense.cost,
            outingId: effectiveOutingId,
            projectId: expense.projectId,
            purchaseId: expense.purchaseId,
            spendingCategoryId: expense.spendingCategoryId,
          })
          .from(expense)
          .where(
            and(
              or(...expenseScopeClauses),
              inArray(expense.economicRole, [
                expenseEconomicRoleSchema.enum.vendor,
                expenseEconomicRoleSchema.enum.reimbursement,
              ]),
              actualExpense(expense.future),
              notDeleted(expense),
            ),
          );
      },
    ],
    concurrency,
  );

  const projectById = new Map(projectRows.map((p) => [p.id, p]));
  dataset.outings = outingRows.map((o) => {
    const proj = o.projectId ? projectById.get(o.projectId) : null;
    return {
      ...o,
      projectShortcode: proj
        ? parseShortcodeFor("project", proj.shortcode)
        : null,
      projectName: proj?.name ?? null,
    };
  });

  const expenseIds: ExpenseId[] = entertainmentExpenseRows.map((e) => e.id);
  const purchaseIds = [
    ...new Set(
      entertainmentExpenseRows
        .map((e) => e.purchaseId)
        .filter((id): id is NonNullable<typeof id> => id !== null),
    ),
  ];
  const spendingCategoryIds = [
    ...new Set(
      entertainmentExpenseRows
        .map((e) => e.spendingCategoryId)
        .filter((id): id is NonNullable<typeof id> => id !== null),
    ),
  ];

  let purchaseRows: {
    id: NonNullable<typeof expense.$inferSelect.purchaseId>;
    shortcode: string;
  }[] = [];
  let spendingCategoryRows: {
    id: NonNullable<typeof expense.$inferSelect.spendingCategoryId>;
    shortcode: string;
    name: string;
  }[] = [];
  let explicitBeneficiaries: {
    expenseId: ExpenseId;
    ledgerPartyId: LedgerPartyId | null;
    weight: number;
  }[] = [];
  let contributionRows: {
    expenseId: ExpenseId;
    ledgerPartyId: LedgerPartyId | null;
    weight: bigint;
  }[] = [];
  let allocatedAdjustments: {
    adjustmentExpenseId: ExpenseId;
    principalExpenseId: ExpenseId;
    attributedCents: bigint;
  }[] = [];

  const linkedPrincipals = entertainmentExpenseRows.filter(
    (row) =>
      row.economicRole === expenseEconomicRoleSchema.enum.vendor &&
      row.lineKind === expenseLineKindSchema.enum.principal &&
      row.purchaseId !== null,
  );
  const linkedPrincipalIds = linkedPrincipals.map((row) => row.id);
  const principalPurchaseIds = [
    ...new Set(
      linkedPrincipals
        .map((row) => row.purchaseId)
        .filter((id): id is PurchaseId => id !== null),
    ),
  ];

  const vendorRole = sqlEnumConstant(
    expenseEconomicRoleSchema,
    expenseEconomicRoleSchema.enum.vendor,
  );
  const principalKind = sqlEnumConstant(
    expenseLineKindSchema,
    expenseLineKindSchema.enum.principal,
  );
  const unclassifiedKind = sqlEnumConstant(
    expenseLineKindSchema,
    expenseLineKindSchema.enum.unclassified,
  );

  await runBounded(
    [
      async () => {
        if (purchaseIds.length === 0) return;
        purchaseRows = await queryDb
          .select({ id: purchase.id, shortcode: purchase.shortcode })
          .from(purchase)
          .where(and(inArray(purchase.id, purchaseIds), notDeleted(purchase)));
      },
      async () => {
        if (spendingCategoryIds.length === 0) return;
        spendingCategoryRows = await queryDb
          .select({
            id: spendingCategory.id,
            shortcode: spendingCategory.shortcode,
            name: spendingCategory.name,
          })
          .from(spendingCategory)
          .where(
            and(
              inArray(spendingCategory.id, spendingCategoryIds),
              notDeleted(spendingCategory),
            ),
          );
      },
      async () => {
        if (expenseIds.length === 0) return;
        explicitBeneficiaries = await queryDb
          .select({
            expenseId: expenseAttribution.expenseId,
            ledgerPartyId: expenseAttribution.ledgerPartyId,
            weight: expenseAttribution.weight,
          })
          .from(expenseAttribution)
          .where(
            and(
              inArray(expenseAttribution.expenseId, expenseIds),
              eq(expenseAttribution.role, "beneficiary"),
              notDeleted(expenseAttribution),
            ),
          );
      },
      async () => {
        if (expenseIds.length === 0) return;
        // Match #5428 outing-cost.ts: include project-linked beneficiary
        // contribution weights without filtering out projectId.
        contributionRows = await queryDb
          .select({
            expenseId: expenseContribution.expenseId,
            ledgerPartyId: expenseContribution.ledgerPartyId,
            weight: expenseContribution.weight,
          })
          .from(expenseContribution)
          .where(
            and(
              inArray(expenseContribution.expenseId, expenseIds),
              eq(expenseContribution.role, "beneficiary"),
            ),
          );
      },
      async () => {
        if (
          principalPurchaseIds.length === 0 ||
          linkedPrincipalIds.length === 0
        ) {
          return;
        }
        // Allocate unlinked shared purchase adjustments onto linked principals
        // using the same canonical expenseJointAllocationSql helper as outing-cost.ts.
        const result = await queryDb.execute<{
          adjustmentExpenseId: ExpenseId;
          principalExpenseId: ExpenseId;
          attributedCents: string;
        }>(sql`
          SELECT
            alloc."expenseId" AS "adjustmentExpenseId",
            alloc."principalExpenseId",
            sum(alloc."attributedCents"::bigint)::text AS "attributedCents"
          FROM (${expenseJointAllocationSql(
            {
              select: sql`
                SELECT adj."id"
                FROM "Expense" adj
                WHERE adj."purchaseId" = ANY(${uuidArrayParam(principalPurchaseIds)})
                  AND adj."id" != ALL(${uuidArrayParam(expenseIds)})
                  AND adj."economicRole" = ${vendorRole}
                  AND ${actualExpense(sql`adj."future"`)}
                  AND ${notDeleted("adj")}
                  AND adj."lineKind" NOT IN (${principalKind}, ${unclassifiedKind})
              `,
            },
            undefined,
            {
              categories: false,
              productCategories: false,
              trades: false,
              projects: false,
              actualVendorPrincipalsOnly: true,
            },
          )}) alloc
          WHERE alloc."attributedCents" IS NOT NULL
          GROUP BY alloc."expenseId", alloc."principalExpenseId"
          ORDER BY alloc."expenseId", alloc."principalExpenseId" NULLS LAST
        `);
        allocatedAdjustments = result.rows.map((row) => ({
          adjustmentExpenseId: row.adjustmentExpenseId,
          principalExpenseId: row.principalExpenseId,
          attributedCents: BigInt(row.attributedCents),
        }));
      },
    ],
    concurrency,
  );

  const linkedPrincipalIdSet = new Set(linkedPrincipalIds);
  const adjustmentIds = [
    ...new Set(allocatedAdjustments.map((row) => row.adjustmentExpenseId)),
  ];
  const explicitAdjustmentBeneficiaries =
    adjustmentIds.length > 0
      ? await queryDb
          .select({
            expenseId: expenseAttribution.expenseId,
            ledgerPartyId: expenseAttribution.ledgerPartyId,
            weight: expenseAttribution.weight,
          })
          .from(expenseAttribution)
          .where(
            and(
              inArray(expenseAttribution.expenseId, adjustmentIds),
              eq(expenseAttribution.role, "beneficiary"),
              notDeleted(expenseAttribution),
            ),
          )
      : [];

  const purchaseById = new Map(purchaseRows.map((p) => [p.id, p]));
  const spendingCategoryById = new Map(
    spendingCategoryRows.map((c) => [c.id, c]),
  );
  const explicitByExpense = new Map<
    ExpenseId,
    { ledgerPartyId: LedgerPartyId | null; weight: number }[]
  >();
  for (const row of [
    ...explicitBeneficiaries,
    ...explicitAdjustmentBeneficiaries,
  ]) {
    const list = explicitByExpense.get(row.expenseId) ?? [];
    list.push(row);
    explicitByExpense.set(row.expenseId, list);
  }
  const unattributedAdjustmentByExpenseId = new Map<ExpenseId, bigint>();
  const explicitAdjustmentSharesByAdjId = new Map<
    ExpenseId,
    { principalExpenseId: ExpenseId; attributedCents: bigint }[]
  >();
  for (const row of allocatedAdjustments) {
    if ((explicitByExpense.get(row.adjustmentExpenseId)?.length ?? 0) > 0) {
      const list =
        explicitAdjustmentSharesByAdjId.get(row.adjustmentExpenseId) ?? [];
      list.push({
        principalExpenseId: row.principalExpenseId,
        attributedCents: row.attributedCents,
      });
      explicitAdjustmentSharesByAdjId.set(row.adjustmentExpenseId, list);
    } else if (linkedPrincipalIdSet.has(row.principalExpenseId)) {
      unattributedAdjustmentByExpenseId.set(
        row.principalExpenseId,
        (unattributedAdjustmentByExpenseId.get(row.principalExpenseId) ?? 0n) +
          row.attributedCents,
      );
    }
  }

  // Apportion each explicitly attributed adjustment across ALL its principal
  // shares together before filtering to linked entertainment principals so
  // per-principal fragments never round independently.
  const explicitAdjHouseholdByPrincipal = new Map<
    ExpenseId,
    {
      householdCents: bigint;
      hasNonGuest: boolean;
      shares: Map<LedgerPartyId, number>;
    }
  >();
  for (const [adjId, shares] of explicitAdjustmentSharesByAdjId) {
    const orderedParties = (explicitByExpense.get(adjId) ?? []).toSorted(
      (a, b) => compareOptionalId(a.ledgerPartyId, b.ledgerPartyId),
    );
    if (orderedParties.length === 0) continue;
    const matrix = apportionSharesAcrossParties(
      shares.map((s) => s.attributedCents),
      orderedParties.map((p) => BigInt(p.weight)),
    );
    shares.forEach((share, shareIdx) => {
      if (!linkedPrincipalIdSet.has(share.principalExpenseId)) return;
      const acc = explicitAdjHouseholdByPrincipal.get(
        share.principalExpenseId,
      ) ?? {
        householdCents: 0n,
        hasNonGuest: false,
        shares: new Map<LedgerPartyId, number>(),
      };
      orderedParties.forEach((party, partyIdx) => {
        const cents = matrix[shareIdx]?.[partyIdx] ?? 0n;
        if (party.ledgerPartyId && guestPartyIds.has(party.ledgerPartyId)) {
          return;
        }
        acc.hasNonGuest = true;
        acc.householdCents += cents;
        if (party.ledgerPartyId) {
          acc.shares.set(
            party.ledgerPartyId,
            (acc.shares.get(party.ledgerPartyId) ?? 0) + Number(cents),
          );
        }
      });
      explicitAdjHouseholdByPrincipal.set(share.principalExpenseId, acc);
    });
  }
  const contribsByExpense = new Map<
    ExpenseId,
    { ledgerPartyId: LedgerPartyId | null; weight: bigint }[]
  >();
  for (const row of contributionRows) {
    const list = contribsByExpense.get(row.expenseId) ?? [];
    list.push(row);
    contribsByExpense.set(row.expenseId, list);
  }

  dataset.entertainmentExpenses = entertainmentExpenseRows
    .filter((row) => row.costMinor !== null)
    .flatMap((row): RawEntertainmentExpense[] => {
      const baseCents = row.costMinor!;
      const isVendorPrincipal =
        row.economicRole !== expenseEconomicRoleSchema.enum.reimbursement &&
        row.lineKind === expenseLineKindSchema.enum.principal;
      const unattributedAdjCents = isVendorPrincipal
        ? (unattributedAdjustmentByExpenseId.get(row.id) ?? 0n)
        : 0n;
      const explicitAdjAcc = isVendorPrincipal
        ? explicitAdjHouseholdByPrincipal.get(row.id)
        : undefined;
      const principalTotalCents = baseCents + unattributedAdjCents;

      const shareMap = new Map<LedgerPartyId, number>();
      let hasNonGuestShare = false;
      const allocateIntoShares = (
        amountCents: bigint,
        beneficiaries:
          | readonly {
              ledgerPartyId: LedgerPartyId | null;
              weight: number | bigint;
            }[]
          | undefined,
      ): bigint => {
        if (!beneficiaries || beneficiaries.length === 0) {
          hasNonGuestShare = true;
          return amountCents;
        }
        const ordered = beneficiaries.toSorted((a, b) =>
          compareOptionalId(a.ledgerPartyId, b.ledgerPartyId),
        );
        const splits = splitSignedMinor(
          amountCents,
          ordered.map((e) => BigInt(e.weight)),
        );
        let guestCents = 0n;
        ordered.forEach((entry, idx) => {
          const share = splits[idx] ?? 0n;
          if (entry.ledgerPartyId && guestPartyIds.has(entry.ledgerPartyId)) {
            guestCents += share;
            return;
          }
          hasNonGuestShare = true;
          if (!entry.ledgerPartyId) return;
          shareMap.set(
            entry.ledgerPartyId,
            (shareMap.get(entry.ledgerPartyId) ?? 0) + Number(share),
          );
        });
        return amountCents - guestCents;
      };

      const explicit = explicitByExpense.get(row.id);
      const principalBeneficiaries =
        explicit && explicit.length > 0
          ? explicit
          : contribsByExpense.get(row.id);
      let householdCostCents = allocateIntoShares(
        principalTotalCents,
        principalBeneficiaries,
      );
      if (explicitAdjAcc) {
        householdCostCents += explicitAdjAcc.householdCents;
        if (explicitAdjAcc.hasNonGuest) hasNonGuestShare = true;
        for (const [partyId, cents] of explicitAdjAcc.shares) {
          shareMap.set(partyId, (shareMap.get(partyId) ?? 0) + cents);
        }
      }
      if (!hasNonGuestShare) return [];

      const proj = row.projectId ? projectById.get(row.projectId) : null;
      const purch = row.purchaseId ? purchaseById.get(row.purchaseId) : null;
      const cat = row.spendingCategoryId
        ? spendingCategoryById.get(row.spendingCategoryId)
        : null;

      return [
        {
          id: row.id,
          shortcode: parseShortcodeFor("expense", row.shortcode),
          name: row.name,
          date: row.date,
          costCents: Number(householdCostCents),
          outingId: row.outingId,
          projectId: row.projectId,
          projectShortcode: proj
            ? parseShortcodeFor("project", proj.shortcode)
            : null,
          projectName: proj?.name ?? null,
          purchaseShortcode: purch
            ? parseShortcodeFor("purchase", purch.shortcode)
            : null,
          spendingCategoryShortcode: cat
            ? parseShortcodeFor("spendingCategory", cat.shortcode)
            : null,
          spendingCategoryName: cat?.name ?? null,
          memberShareCentsByParty: shareMap.size > 0 ? shareMap : undefined,
        },
      ];
    });
}

async function loadCollectionOverlapData(args: {
  queryDb: OutingsQueryDb;
  concurrency: number;
  input: PlotOutingsInput;
  partyId: LedgerPartyId | undefined;
  dataset: OutingsAnalyticsDataset;
  loadAllOutings: () => Promise<OutingsAnalyticsDataset["outings"]>;
  loadAllArtists: () => Promise<OutingsAnalyticsDataset["artists"]>;
  loadArtistMemberEdges: () => Promise<
    OutingsAnalyticsDataset["artistMemberEdges"]
  >;
}) {
  const {
    queryDb,
    concurrency,
    input,
    partyId,
    dataset,
    loadAllOutings,
    loadAllArtists,
    loadArtistMemberEdges,
  } = args;
  let productArtistRows: { productId: string; artistId: string }[] = [];

  const tasks: (() => Promise<void>)[] = [
    async () => {
      dataset.outings = await loadAllOutings();
    },
    async () => {
      const rows = await queryDb
        .select({
          id: outingSet.id,
          outingId: outingSet.outingId,
          date: outingSet.date,
          sortOrder: outingSet.sortOrder,
          setType: outingSet.setType,
          stage: outingSet.stage,
          placeOverrideId: outingSet.placeOverrideId,
          placeholderLabel: outingSet.placeholderLabel,
          publicSlug: outingSet.publicSlug,
        })
        .from(outingSet)
        .where(
          and(
            notDeleted(outingSet),
            gte(outingSet.date, input.dateFrom),
            lte(outingSet.date, input.dateTo),
          ),
        );
      dataset.sets = rows.map((s) => ({
        id: s.id,
        outingId: s.outingId,
        date: s.date,
        sortOrder: s.sortOrder,
        setType: outingSetTypeSchema.parse(s.setType),
        stage: s.stage,
        placeOverrideId: s.placeOverrideId,
        placeholderLabel: s.placeholderLabel,
        publicSlug: s.publicSlug,
      }));
    },
    async () => {
      dataset.artists = await loadAllArtists();
    },
    async () => {
      productArtistRows = await queryDb
        .select({
          productId: entityLink.fromEntityId,
          artistId: entityLink.toEntityId,
        })
        .from(entityLink)
        .where(liveLinks("productArtist"));
    },
  ];
  if (input.creditConvention === "include_group_members") {
    tasks.push(async () => {
      dataset.artistMemberEdges = await loadArtistMemberEdges();
    });
  }
  await runBounded(tasks, concurrency);

  const setIds = dataset.sets.map((s) => s.id);
  const linkedProductIds: ProductId[] = [
    ...new Set(productArtistRows.map((r) => r.productId as ProductId)),
  ];

  let productRows: {
    id: ProductId;
    shortcode: string;
    name: string;
    categoryId: typeof product.$inferSelect.categoryId;
  }[] = [];
  let inventoryRows: {
    productId: ProductId;
    amountValue: string | number | null;
  }[] = [];

  await runBounded(
    [
      async () => {
        if (setIds.length === 0) return;
        dataset.setArtists = await queryDb
          .select({
            outingSetId: outingSetArtist.outingSetId,
            artistId: outingSetArtist.artistId,
            position: outingSetArtist.position,
          })
          .from(outingSetArtist)
          .where(
            and(
              inArray(outingSetArtist.outingSetId, setIds),
              notDeleted(outingSetArtist),
            ),
          );
      },
      async () => {
        if (setIds.length === 0) return;
        const rows = await queryDb
          .select({
            outingSetId: outingSetAttendance.outingSetId,
            ledgerPartyId: outingSetAttendance.ledgerPartyId,
            rating: outingSetAttendance.rating,
          })
          .from(outingSetAttendance)
          .where(
            and(
              inArray(outingSetAttendance.outingSetId, setIds),
              ...(partyId
                ? [eq(outingSetAttendance.ledgerPartyId, partyId)]
                : []),
              notDeleted(outingSetAttendance),
            ),
          );
        dataset.setAttendances = rows.map((sa) => ({
          outingSetId: sa.outingSetId,
          ledgerPartyId: sa.ledgerPartyId,
          rating: numericToNumber(sa.rating),
        }));
      },
      async () => {
        if (linkedProductIds.length === 0) return;
        productRows = await queryDb
          .select({
            id: product.id,
            shortcode: product.shortcode,
            name: product.name,
            categoryId: product.categoryId,
          })
          .from(product)
          .where(
            and(inArray(product.id, linkedProductIds), notDeleted(product)),
          );
      },
      async () => {
        if (linkedProductIds.length === 0) return;
        inventoryRows = await queryDb
          .select({
            productId: inventoryEntry.productId,
            amountValue: inventoryEntry.amountValue,
          })
          .from(inventoryEntry)
          .where(
            and(
              inArray(inventoryEntry.productId, linkedProductIds),
              notDeleted(inventoryEntry),
            ),
          );
      },
    ],
    concurrency,
  );

  const productCategoryIds = [
    ...new Set(
      productRows
        .map((p) => p.categoryId)
        .filter((id): id is NonNullable<typeof id> => id !== null),
    ),
  ];
  const productCategoryRows =
    productCategoryIds.length > 0
      ? await queryDb
          .select({ id: productCategory.id, name: productCategory.name })
          .from(productCategory)
          .where(
            and(
              inArray(productCategory.id, productCategoryIds),
              notDeleted(productCategory),
            ),
          )
      : [];
  const productCategoryById = new Map(
    productCategoryRows.map((c) => [c.id, c]),
  );

  const ownedQtyByProduct = new Map<ProductId, number>();
  for (const inv of inventoryRows) {
    const qty = numericToNumber(inv.amountValue) ?? 0;
    if (qty > 0) {
      ownedQtyByProduct.set(
        inv.productId,
        (ownedQtyByProduct.get(inv.productId) ?? 0) + qty,
      );
    }
  }
  const artistIdsByProduct = new Map<ProductId, ArtistId[]>();
  for (const link of productArtistRows) {
    const pid = link.productId as ProductId;
    const aid = link.artistId as ArtistId;
    const list = artistIdsByProduct.get(pid) ?? [];
    if (!list.includes(aid)) list.push(aid);
    artistIdsByProduct.set(pid, list);
  }
  dataset.ownedArtistProducts = productRows
    .map((p): RawOwnedArtistProduct => ({
      productId: p.id,
      productShortcode: parseShortcodeFor("product", p.shortcode),
      productName: p.name,
      categoryName: p.categoryId
        ? (productCategoryById.get(p.categoryId)?.name ?? null)
        : null,
      ownedQuantity: ownedQtyByProduct.get(p.id) ?? 0,
      artistIds: artistIdsByProduct.get(p.id) ?? [],
    }))
    .filter((p) => p.ownedQuantity > 0 && p.artistIds.length > 0);
}

/**
 * Authenticated read handler for `plot.outings`.
 * Validates member authorization/existence before fact reads, defaults personal
 * reports to the signed-in member, scopes DB reads strictly to the requested
 * report, and bounds concurrency to 1 (MCP) or 2 (HTTP/web).
 */
export async function executePlotOutings(
  context: AuthenticatedOperationContext,
  input: PlotOutingsInput,
): Promise<PlotOutingsOutput> {
  const queryDb = repositoryQueries(context.db);
  const report: OutingReportId = input.report ?? "year_in_music";
  const concurrency = context.actorContext.channel === "mcp" ? 1 : 2;

  // Step 1: Load live household members (for validation/display) and all guests
  // (including soft-deleted guests, so their shares are excluded from spending).
  const partyRows = await queryDb
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
      kind: ledgerParty.kind,
      deletedAt: ledgerParty.deletedAt,
    })
    .from(ledgerParty)
    .where(inArray(ledgerParty.kind, ["member", "guest"]))
    .orderBy(asc(ledgerParty.name));

  const members: Array<OutingsAnalyticsDataset["members"][number]> = [];
  const guestPartyIds = new Set<LedgerPartyId>();
  for (const p of partyRows) {
    if (p.kind === "guest") {
      guestPartyIds.add(p.id);
      continue;
    }
    if (p.deletedAt !== null) continue;
    members.push({
      id: p.id,
      shortcode: parseShortcodeFor("ledgerParty", p.shortcode),
      name: p.name,
    });
  }
  const memberByShortcode = new Map(members.map((m) => [m.shortcode, m]));

  // Reject unknown (or household) member filters before running any fact queries.
  for (const requested of [
    input.member,
    input.compareMemberA,
    input.compareMemberB,
  ]) {
    if (requested && !memberByShortcode.has(requested)) {
      throw createAppError(
        "LEDGER_PARTY_NOT_FOUND",
        `Ledger party not found: ${requested}`,
      );
    }
  }
  if (
    input.compareMemberA &&
    input.compareMemberB &&
    input.compareMemberA === input.compareMemberB
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Choose two different household members to compare.",
    );
  }

  // Resolve signed-in member only when needed for personal/paired defaults.
  const needsCurrentMember =
    (PERSONAL_OUTING_REPORTS.has(report) && !input.member) ||
    (report === "our_taste" && !input.compareMemberA);
  const currentParty = needsCurrentMember
    ? typeof context.currentParty === "function"
      ? await context.currentParty()
      : await currentMemberLedgerParty(context.db, context.actorContext)
    : null;
  const currentMemberShortcode = currentParty?.shortcode ?? null;

  const effectiveMember = input.member
    ? (memberByShortcode.get(input.member) ?? null)
    : PERSONAL_OUTING_REPORTS.has(report) && currentMemberShortcode
      ? (memberByShortcode.get(currentMemberShortcode) ?? null)
      : null;

  const dataset = emptyDataset(members);

  // Shared query helpers
  const loadPlacesByIds = async (placeIds: readonly PlaceId[]) => {
    const unique = [...new Set(placeIds)];
    if (unique.length === 0) return [];
    const rows = await queryDb
      .select({
        id: place.id,
        shortcode: place.shortcode,
        name: place.name,
        kind: place.kind,
        parentPlaceId: place.parentPlaceId,
        city: place.city,
        region: place.region,
        country: place.country,
        latitude: place.latitude,
        longitude: place.longitude,
      })
      .from(place)
      .where(and(inArray(place.id, unique), notDeleted(place)));
    return rows.map((p) => ({
      id: p.id,
      shortcode: parseShortcodeFor("place", p.shortcode),
      name: p.name,
      kind: placeKindSchema.parse(p.kind),
      parentPlaceId: p.parentPlaceId,
      city: p.city,
      region: p.region,
      country: p.country,
      latitude: p.latitude,
      longitude: p.longitude,
    }));
  };

  const loadAllPlaces = async () => {
    const rows = await queryDb
      .select({
        id: place.id,
        shortcode: place.shortcode,
        name: place.name,
        kind: place.kind,
        parentPlaceId: place.parentPlaceId,
        city: place.city,
        region: place.region,
        country: place.country,
        latitude: place.latitude,
        longitude: place.longitude,
      })
      .from(place)
      .where(notDeleted(place));
    return rows.map((p) => ({
      id: p.id,
      shortcode: parseShortcodeFor("place", p.shortcode),
      name: p.name,
      kind: placeKindSchema.parse(p.kind),
      parentPlaceId: p.parentPlaceId,
      city: p.city,
      region: p.region,
      country: p.country,
      latitude: p.latitude,
      longitude: p.longitude,
    }));
  };

  const loadAllOutings = async () => {
    const rows = await queryDb
      .select({
        id: outing.id,
        shortcode: outing.shortcode,
        name: outing.name,
        kind: outing.kind,
        startDate: outing.startDate,
        endDate: outing.endDate,
        placeId: outing.placeId,
        projectId: outing.projectId,
      })
      .from(outing)
      .where(notDeleted(outing));
    return rows.map((o) => ({
      id: o.id,
      shortcode: parseShortcodeFor("outing", o.shortcode),
      name: o.name,
      kind: outingKindSchema.parse(o.kind),
      startDate: o.startDate,
      endDate: o.endDate,
      placeId: o.placeId,
      projectId: o.projectId,
      projectShortcode: null,
      projectName: null,
    }));
  };

  const loadAllArtists = async () => {
    const rows = await queryDb
      .select({
        id: artist.id,
        shortcode: artist.shortcode,
        name: artist.name,
        aliases: artist.aliases,
      })
      .from(artist)
      .where(notDeleted(artist));
    return rows.map((a) => ({
      id: a.id,
      shortcode: parseShortcodeFor("artist", a.shortcode),
      name: a.name,
      aliases: a.aliases ?? [],
    }));
  };

  const loadArtistMemberEdges = async () => {
    const rows = await queryDb
      .select({
        groupArtistId: entityLink.fromEntityId,
        memberArtistId: entityLink.toEntityId,
      })
      .from(entityLink)
      .where(liveLinks("artistMember"));
    return rows.map((e) => ({
      groupArtistId: e.groupArtistId as ArtistId,
      memberArtistId: e.memberArtistId as ArtistId,
    }));
  };

  const loadAllSets = async () => {
    const rows = await queryDb
      .select({
        id: outingSet.id,
        outingId: outingSet.outingId,
        date: outingSet.date,
        sortOrder: outingSet.sortOrder,
        setType: outingSet.setType,
        stage: outingSet.stage,
        placeOverrideId: outingSet.placeOverrideId,
        placeholderLabel: outingSet.placeholderLabel,
        publicSlug: outingSet.publicSlug,
      })
      .from(outingSet)
      .where(notDeleted(outingSet));
    return rows.map((s) => ({
      id: s.id,
      outingId: s.outingId,
      date: s.date,
      sortOrder: s.sortOrder,
      setType: outingSetTypeSchema.parse(s.setType),
      stage: s.stage,
      placeOverrideId: s.placeOverrideId,
      placeholderLabel: s.placeholderLabel,
      publicSlug: s.publicSlug,
    }));
  };

  const loadAllSetArtists = async () => {
    const rows = await queryDb
      .select({
        outingSetId: outingSetArtist.outingSetId,
        artistId: outingSetArtist.artistId,
        position: outingSetArtist.position,
      })
      .from(outingSetArtist)
      .where(notDeleted(outingSetArtist));
    return rows;
  };

  const loadOutingAttendances = async (partyId?: LedgerPartyId) => {
    const rows = await queryDb
      .select({
        outingId: outingAttendance.outingId,
        ledgerPartyId: outingAttendance.ledgerPartyId,
        tier: outingAttendance.tier,
        rating: outingAttendance.rating,
      })
      .from(outingAttendance)
      .where(
        partyId
          ? and(
              eq(outingAttendance.ledgerPartyId, partyId),
              notDeleted(outingAttendance),
            )
          : notDeleted(outingAttendance),
      );
    return rows.map((a) => ({
      outingId: a.outingId,
      ledgerPartyId: a.ledgerPartyId,
      tier: a.tier ? outingTierSchema.parse(a.tier) : null,
      rating: numericToNumber(a.rating),
    }));
  };

  const loadSetAttendances = async (partyId?: LedgerPartyId) => {
    const rows = await queryDb
      .select({
        outingSetId: outingSetAttendance.outingSetId,
        ledgerPartyId: outingSetAttendance.ledgerPartyId,
        rating: outingSetAttendance.rating,
      })
      .from(outingSetAttendance)
      .where(
        partyId
          ? and(
              eq(outingSetAttendance.ledgerPartyId, partyId),
              notDeleted(outingSetAttendance),
            )
          : notDeleted(outingSetAttendance),
      );
    return rows.map((sa) => ({
      outingSetId: sa.outingSetId,
      ledgerPartyId: sa.ledgerPartyId,
      rating: numericToNumber(sa.rating),
    }));
  };

  const loadShowComparisons = async (partyId?: LedgerPartyId) => {
    const rows = await queryDb
      .select({
        id: rankingComparison.id,
        ledgerPartyId: rankingComparison.ledgerPartyId,
        outingSetAId: rankingComparison.outingSetAId,
        outingSetBId: rankingComparison.outingSetBId,
        outcome: rankingComparison.outcome,
        createdAt: rankingComparison.createdAt,
        voidedAt: rankingComparison.voidedAt,
      })
      .from(rankingComparison)
      .where(
        and(
          eq(rankingComparison.scope, "outing_sets:shows"),
          isNull(rankingComparison.voidedAt),
          ...(partyId ? [eq(rankingComparison.ledgerPartyId, partyId)] : []),
        ),
      );
    return rows
      .filter(
        (
          c,
        ): c is typeof c & {
          outingSetAId: OutingSetId;
          outingSetBId: OutingSetId;
        } => c.outingSetAId !== null && c.outingSetBId !== null,
      )
      .map((c) => ({
        id: c.id,
        ledgerPartyId: c.ledgerPartyId,
        outingSetAId: c.outingSetAId,
        outingSetBId: c.outingSetBId,
        outcome: c.outcome,
        createdAt: c.createdAt,
        voidedAt: c.voidedAt,
      }));
  };

  // Step 2: Load ONLY the tables required for the selected report, bounded by concurrency.
  switch (report) {
    case "year_in_music": {
      const partyId = effectiveMember?.id;
      const tasks: (() => Promise<void>)[] = [
        async () => {
          dataset.outings = await loadAllOutings();
        },
        async () => {
          dataset.sets = await loadAllSets();
        },
        async () => {
          dataset.setArtists = await loadAllSetArtists();
        },
        async () => {
          dataset.artists = await loadAllArtists();
        },
        async () => {
          dataset.outingAttendances = await loadOutingAttendances(partyId);
        },
        async () => {
          dataset.setAttendances = await loadSetAttendances(partyId);
        },
      ];
      if (input.creditConvention === "include_group_members") {
        tasks.push(async () => {
          dataset.artistMemberEdges = await loadArtistMemberEdges();
        });
      }
      await runBounded(tasks, concurrency);
      dataset.places = await loadAllPlaces();
      break;
    }

    case "festival_recap": {
      const tasks: (() => Promise<void>)[] = [
        async () => {
          dataset.outings = await loadAllOutings();
        },
        async () => {
          dataset.sets = await loadAllSets();
        },
        async () => {
          dataset.setArtists = await loadAllSetArtists();
        },
        async () => {
          dataset.artists = await loadAllArtists();
        },
        async () => {
          dataset.outingAttendances = await loadOutingAttendances();
        },
        async () => {
          dataset.setAttendances = await loadSetAttendances();
        },
      ];
      if (input.creditConvention === "include_group_members") {
        tasks.push(async () => {
          dataset.artistMemberEdges = await loadArtistMemberEdges();
        });
      }
      await runBounded(tasks, concurrency);
      const placeIds = dataset.outings
        .filter((o) => o.kind === "festival" && o.placeId !== null)
        .map((o) => o.placeId!);
      dataset.places = await loadPlacesByIds(placeIds);
      break;
    }

    case "artist_history": {
      const tasks: (() => Promise<void>)[] = [
        async () => {
          dataset.artists = await loadAllArtists();
        },
        async () => {
          dataset.artistMemberEdges = await loadArtistMemberEdges();
        },
        async () => {
          dataset.outings = await loadAllOutings();
        },
        async () => {
          dataset.sets = await loadAllSets();
        },
        async () => {
          dataset.setArtists = await loadAllSetArtists();
        },
        async () => {
          dataset.setAttendances = await loadSetAttendances();
        },
        async () => {
          dataset.comparisons = await loadShowComparisons();
        },
        async () => {
          dataset.places = await loadAllPlaces();
        },
      ];
      await runBounded(tasks, concurrency);
      break;
    }

    case "our_taste": {
      const tasks: (() => Promise<void>)[] = [
        async () => {
          dataset.outings = await loadAllOutings();
        },
        async () => {
          dataset.sets = await loadAllSets();
        },
        async () => {
          dataset.setArtists = await loadAllSetArtists();
        },
        async () => {
          dataset.artists = await loadAllArtists();
        },
        async () => {
          dataset.setAttendances = await loadSetAttendances();
        },
        async () => {
          dataset.comparisons = await loadShowComparisons();
        },
      ];
      await runBounded(tasks, concurrency);
      const placeIds = dataset.outings
        .map((o) => o.placeId)
        .filter((id): id is PlaceId => id !== null);
      dataset.places = await loadPlacesByIds(placeIds);
      break;
    }

    case "worth_it": {
      // Filter outings directly to the requested date window (and festivalsOnly if set).
      const outingRows = await queryDb
        .select({
          id: outing.id,
          shortcode: outing.shortcode,
          name: outing.name,
          kind: outing.kind,
          startDate: outing.startDate,
          endDate: outing.endDate,
          placeId: outing.placeId,
          projectId: outing.projectId,
        })
        .from(outing)
        .where(
          and(
            notDeleted(outing),
            gte(outing.startDate, input.dateFrom),
            lte(outing.startDate, input.dateTo),
            ...(input.festivalsOnly ? [eq(outing.kind, "festival")] : []),
          ),
        );

      dataset.outings = outingRows.map((o) => ({
        id: o.id,
        shortcode: parseShortcodeFor("outing", o.shortcode),
        name: o.name,
        kind: outingKindSchema.parse(o.kind),
        startDate: o.startDate,
        endDate: o.endDate,
        placeId: o.placeId,
        projectId: o.projectId,
        projectShortcode: null,
        projectName: null,
      }));

      const outingIds: OutingId[] = dataset.outings.map((o) => o.id);
      if (outingIds.length > 0) {
        const placeIds = dataset.outings
          .map((o) => o.placeId)
          .filter((id): id is PlaceId => id !== null);
        const partyId = effectiveMember?.id;

        await runBounded(
          [
            async () => {
              dataset.places = await loadPlacesByIds(placeIds);
            },
            async () => {
              const rows = await queryDb
                .select({
                  id: outingSet.id,
                  outingId: outingSet.outingId,
                  date: outingSet.date,
                  sortOrder: outingSet.sortOrder,
                  setType: outingSet.setType,
                  stage: outingSet.stage,
                  placeOverrideId: outingSet.placeOverrideId,
                  placeholderLabel: outingSet.placeholderLabel,
                  publicSlug: outingSet.publicSlug,
                })
                .from(outingSet)
                .where(
                  and(
                    inArray(outingSet.outingId, outingIds),
                    notDeleted(outingSet),
                  ),
                );
              dataset.sets = rows.map((s) => ({
                id: s.id,
                outingId: s.outingId,
                date: s.date,
                sortOrder: s.sortOrder,
                setType: outingSetTypeSchema.parse(s.setType),
                stage: s.stage,
                placeOverrideId: s.placeOverrideId,
                placeholderLabel: s.placeholderLabel,
                publicSlug: s.publicSlug,
              }));
            },
            async () => {
              const rows = await queryDb
                .select({
                  outingId: outingAttendance.outingId,
                  ledgerPartyId: outingAttendance.ledgerPartyId,
                  tier: outingAttendance.tier,
                  rating: outingAttendance.rating,
                })
                .from(outingAttendance)
                .where(
                  and(
                    inArray(outingAttendance.outingId, outingIds),
                    ...(partyId
                      ? [eq(outingAttendance.ledgerPartyId, partyId)]
                      : []),
                    notDeleted(outingAttendance),
                  ),
                );
              dataset.outingAttendances = rows.map((a) => ({
                outingId: a.outingId,
                ledgerPartyId: a.ledgerPartyId,
                tier: a.tier ? outingTierSchema.parse(a.tier) : null,
                rating: numericToNumber(a.rating),
              }));
            },
          ],
          concurrency,
        );

        const setIds = dataset.sets.map((s) => s.id);
        if (setIds.length > 0) {
          const rows = await queryDb
            .select({
              outingSetId: outingSetAttendance.outingSetId,
              ledgerPartyId: outingSetAttendance.ledgerPartyId,
              rating: outingSetAttendance.rating,
            })
            .from(outingSetAttendance)
            .where(
              and(
                inArray(outingSetAttendance.outingSetId, setIds),
                ...(partyId
                  ? [eq(outingSetAttendance.ledgerPartyId, partyId)]
                  : []),
                notDeleted(outingSetAttendance),
              ),
            );
          dataset.setAttendances = rows.map((sa) => ({
            outingSetId: sa.outingSetId,
            ledgerPartyId: sa.ledgerPartyId,
            rating: numericToNumber(sa.rating),
          }));
        }

        // Run loadOutingTicketCosts sequentially so its internal Promise.all
        // never stacks with sibling queries.
        dataset.ticketCosts = await loadOutingTicketCosts(
          context.db,
          outingIds,
        );
      }
      break;
    }

    case "places": {
      const partyId = effectiveMember?.id;
      await runBounded(
        [
          async () => {
            dataset.places = await loadAllPlaces();
          },
          async () => {
            const rows = await queryDb
              .select({
                id: outing.id,
                shortcode: outing.shortcode,
                name: outing.name,
                kind: outing.kind,
                startDate: outing.startDate,
                endDate: outing.endDate,
                placeId: outing.placeId,
                projectId: outing.projectId,
              })
              .from(outing)
              .where(
                and(
                  notDeleted(outing),
                  lte(outing.startDate, input.dateTo),
                  or(
                    gte(outing.endDate, input.dateFrom),
                    and(
                      isNull(outing.endDate),
                      gte(outing.startDate, input.dateFrom),
                    ),
                  ),
                ),
              );
            dataset.outings = rows.map((o) => ({
              id: o.id,
              shortcode: parseShortcodeFor("outing", o.shortcode),
              name: o.name,
              kind: outingKindSchema.parse(o.kind),
              startDate: o.startDate,
              endDate: o.endDate,
              placeId: o.placeId,
              projectId: o.projectId,
              projectShortcode: null,
              projectName: null,
            }));
          },
          async () => {
            const rows = await queryDb
              .select({
                id: outingSet.id,
                outingId: outingSet.outingId,
                date: outingSet.date,
                sortOrder: outingSet.sortOrder,
                setType: outingSet.setType,
                stage: outingSet.stage,
                placeOverrideId: outingSet.placeOverrideId,
                placeholderLabel: outingSet.placeholderLabel,
                publicSlug: outingSet.publicSlug,
              })
              .from(outingSet)
              .where(
                and(
                  notDeleted(outingSet),
                  gte(outingSet.date, input.dateFrom),
                  lte(outingSet.date, input.dateTo),
                ),
              );
            dataset.sets = rows.map((s) => ({
              id: s.id,
              outingId: s.outingId,
              date: s.date,
              sortOrder: s.sortOrder,
              setType: outingSetTypeSchema.parse(s.setType),
              stage: s.stage,
              placeOverrideId: s.placeOverrideId,
              placeholderLabel: s.placeholderLabel,
              publicSlug: s.publicSlug,
            }));
          },
        ],
        concurrency,
      );

      const loadedOutingIds = new Set(dataset.outings.map((o) => o.id));
      const missingOutingIds = [
        ...new Set(
          dataset.sets
            .map((s) => s.outingId)
            .filter((oid) => !loadedOutingIds.has(oid)),
        ),
      ];
      if (missingOutingIds.length > 0) {
        const extraRows = await queryDb
          .select({
            id: outing.id,
            shortcode: outing.shortcode,
            name: outing.name,
            kind: outing.kind,
            startDate: outing.startDate,
            endDate: outing.endDate,
            placeId: outing.placeId,
            projectId: outing.projectId,
          })
          .from(outing)
          .where(and(inArray(outing.id, missingOutingIds), notDeleted(outing)));
        dataset.outings = [
          ...dataset.outings,
          ...extraRows.map((o) => ({
            id: o.id,
            shortcode: parseShortcodeFor("outing", o.shortcode),
            name: o.name,
            kind: outingKindSchema.parse(o.kind),
            startDate: o.startDate,
            endDate: o.endDate,
            placeId: o.placeId,
            projectId: o.projectId,
            projectShortcode: null,
            projectName: null,
          })),
        ];
      }

      const outingIds = dataset.outings.map((o) => o.id);
      const setIds = dataset.sets.map((s) => s.id);
      await runBounded(
        [
          async () => {
            if (outingIds.length === 0) return;
            const rows = await queryDb
              .select({
                outingId: outingAttendance.outingId,
                ledgerPartyId: outingAttendance.ledgerPartyId,
                tier: outingAttendance.tier,
                rating: outingAttendance.rating,
              })
              .from(outingAttendance)
              .where(
                and(
                  inArray(outingAttendance.outingId, outingIds),
                  ...(partyId
                    ? [eq(outingAttendance.ledgerPartyId, partyId)]
                    : []),
                  notDeleted(outingAttendance),
                ),
              );
            dataset.outingAttendances = rows.map((a) => ({
              outingId: a.outingId,
              ledgerPartyId: a.ledgerPartyId,
              tier: a.tier ? outingTierSchema.parse(a.tier) : null,
              rating: numericToNumber(a.rating),
            }));
          },
          async () => {
            if (setIds.length === 0) return;
            const rows = await queryDb
              .select({
                outingSetId: outingSetAttendance.outingSetId,
                ledgerPartyId: outingSetAttendance.ledgerPartyId,
                rating: outingSetAttendance.rating,
              })
              .from(outingSetAttendance)
              .where(
                and(
                  inArray(outingSetAttendance.outingSetId, setIds),
                  ...(partyId
                    ? [eq(outingSetAttendance.ledgerPartyId, partyId)]
                    : []),
                  notDeleted(outingSetAttendance),
                ),
              );
            dataset.setAttendances = rows.map((sa) => ({
              outingSetId: sa.outingSetId,
              ledgerPartyId: sa.ledgerPartyId,
              rating: numericToNumber(sa.rating),
            }));
          },
        ],
        concurrency,
      );
      break;
    }

    case "taste_over_time": {
      const partyId = effectiveMember?.id;
      await runBounded(
        [
          async () => {
            dataset.outings = await loadAllOutings();
          },
          async () => {
            dataset.sets = await loadAllSets();
          },
          async () => {
            dataset.setAttendances = await loadSetAttendances(partyId);
          },
          async () => {
            dataset.comparisons = await loadShowComparisons(partyId);
          },
        ],
        concurrency,
      );
      break;
    }

    case "entertainment_spending": {
      await loadEntertainmentSpendingData({
        queryDb,
        concurrency,
        dataset,
        guestPartyIds,
        loadAllOutings,
        loadPlacesByIds,
      });
      break;
    }

    case "collection_overlap": {
      await loadCollectionOverlapData({
        queryDb,
        concurrency,
        input,
        partyId: effectiveMember?.id,
        dataset,
        loadAllOutings,
        loadAllArtists,
        loadArtistMemberEdges,
      });
      break;
    }
  }

  return computePlotOutings(dataset, input, { currentMemberShortcode });
}
