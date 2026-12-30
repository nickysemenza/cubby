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
import { groupBy } from "es-toolkit";

import { effectiveExpenseOutingSql } from "~/domains/expense/server/repo/expense-inheritance";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import {
  loadExplicitBeneficiaries,
  loadOutingTicketCosts,
  loadPurchaseAdjustments,
  splitAcrossBeneficiaries,
  splitAdjustmentsByPrincipal,
  type OutingMemberTicketCost,
} from "~/domains/outing/server/repo/outing-cost";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  artist,
  entityLink,
  expense,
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
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import {
  computePlotOutings,
  PERSONAL_OUTING_REPORTS,
  resolveEffectiveOutingsMember,
  validateOutingsMemberInputs,
  type OutingsAnalyticsDataset,
  type RawEntertainmentExpense,
  type RawOwnedArtistProduct,
} from "./compute";

function numericToNumber(value: string | number | null): number | null {
  if (value === null) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Caps concurrent reads so Cloudflare Worker Postgres socket budgets (1 on
 * MCP, 2 on HTTP/web) are never exceeded.
 */
const runBounded = (tasks: readonly (() => Promise<void>)[], limit: number) =>
  mapConcurrently(tasks, limit, (task) => task());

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
  dataset.outings = outingRows;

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
  let explicitBeneficiaries: Awaited<
    ReturnType<typeof loadExplicitBeneficiaries>
  > = [];
  let contributionRows: {
    expenseId: ExpenseId;
    ledgerPartyId: LedgerPartyId | null;
    weight: bigint;
  }[] = [];
  let adjustments: Awaited<ReturnType<typeof loadPurchaseAdjustments>> = {
    allocatedAdjustments: [],
    adjustmentBeneficiaries: [],
  };

  const linkedPrincipals = entertainmentExpenseRows.filter(
    (row) =>
      row.economicRole === expenseEconomicRoleSchema.enum.vendor &&
      row.lineKind === expenseLineKindSchema.enum.principal &&
      row.purchaseId !== null,
  );
  const principalPurchaseIds = [
    ...new Set(
      linkedPrincipals
        .map((row) => row.purchaseId)
        .filter((id): id is PurchaseId => id !== null),
    ),
  ];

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
        explicitBeneficiaries = await loadExplicitBeneficiaries(
          queryDb,
          expenseIds,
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
        // An adjustment in scope on its own is already one of the rows above,
        // and one with its own outing belongs to that outing, read or not.
        adjustments = await loadPurchaseAdjustments(
          queryDb,
          principalPurchaseIds,
          sql`adj."outingId" IS NULL AND adj."id" != ALL(${uuidArrayParam(expenseIds)})`,
        );
      },
    ],
    concurrency,
  );

  const purchaseById = new Map(purchaseRows.map((p) => [p.id, p]));
  const spendingCategoryById = new Map(
    spendingCategoryRows.map((c) => [c.id, c]),
  );
  const explicitByExpense = groupBy(
    explicitBeneficiaries,
    (row) => row.expenseId,
  );
  const adjustmentsByPrincipal = splitAdjustmentsByPrincipal(
    adjustments.allocatedAdjustments,
    adjustments.adjustmentBeneficiaries,
  );
  const contribsByExpense = groupBy(contributionRows, (row) => row.expenseId);

  dataset.entertainmentExpenses = entertainmentExpenseRows
    .filter((row) => row.costMinor !== null)
    .flatMap((row): RawEntertainmentExpense[] => {
      const baseCents = row.costMinor!;
      const isVendorPrincipal =
        row.economicRole !== expenseEconomicRoleSchema.enum.reimbursement &&
        row.lineKind === expenseLineKindSchema.enum.principal;
      const rowAdjustments = isVendorPrincipal
        ? adjustmentsByPrincipal.get(row.id)
        : undefined;

      const principalCents = baseCents + (rowAdjustments?.sharedCents ?? 0n);
      const beneficiaries =
        explicitByExpense[row.id] ?? contribsByExpense[row.id];
      const assigned = rowAdjustments?.assigned ?? [];
      const shareMap = new Map<LedgerPartyId, number>();
      // A line nobody is recorded on is wholly the household's.
      let hasNonGuestShare = !beneficiaries;
      let householdCostCents = assigned.reduce(
        (total, share) => total + share.cents,
        principalCents,
      );
      for (const { ledgerPartyId, cents } of [
        ...splitAcrossBeneficiaries(principalCents, beneficiaries ?? []),
        ...assigned,
      ]) {
        if (ledgerPartyId && guestPartyIds.has(ledgerPartyId)) {
          householdCostCents -= cents;
          continue;
        }
        hasNonGuestShare = true;
        if (!ledgerPartyId) continue;
        shareMap.set(
          ledgerPartyId,
          (shareMap.get(ledgerPartyId) ?? 0) + Number(cents),
        );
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
  loadAllOutings: (where?: SQL) => Promise<OutingsAnalyticsDataset["outings"]>;
  loadAllSets: (where?: SQL) => Promise<OutingsAnalyticsDataset["sets"]>;
  loadAllSetArtists: (
    setIds?: readonly OutingSetId[],
  ) => Promise<OutingsAnalyticsDataset["setArtists"]>;
  loadSetAttendances: (
    partyId?: LedgerPartyId,
    setIds?: readonly OutingSetId[],
  ) => Promise<OutingsAnalyticsDataset["setAttendances"]>;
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
    loadAllSets,
    loadAllSetArtists,
    loadSetAttendances,
    loadAllArtists,
    loadArtistMemberEdges,
  } = args;
  let productArtistRows: { productId: string; artistId: string }[] = [];

  const tasks: (() => Promise<void>)[] = [
    async () => {
      dataset.outings = await loadAllOutings();
    },
    async () => {
      dataset.sets = await loadAllSets(
        and(
          gte(outingSet.date, input.dateFrom),
          lte(outingSet.date, input.dateTo),
        ),
      );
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
        dataset.setArtists = await loadAllSetArtists(setIds);
      },
      async () => {
        dataset.setAttendances = await loadSetAttendances(partyId, setIds);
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
  const report: OutingReportId = input.report;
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
  validateOutingsMemberInputs(input, memberByShortcode);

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

  const { selectedMember: effectiveMember } = resolveEffectiveOutingsMember(
    report,
    input.member,
    memberByShortcode,
    currentMemberShortcode,
  );

  const dataset = emptyDataset(members);

  // Shared query helpers
  const loadPlaces = async (where?: SQL) => {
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
      .where(and(notDeleted(place), where));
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

  const loadPlacesByIds = async (placeIds: readonly PlaceId[]) => {
    if (placeIds.length === 0) return [];
    return loadPlaces(sql`${place.id} IN (
      WITH RECURSIVE reachable(id, parent_id) AS (
        SELECT ${place.id}, ${place.parentPlaceId}
        FROM ${place}
        WHERE ${place.id} = ANY(${uuidArrayParam(placeIds)}) AND ${notDeleted(place)}
        UNION
        SELECT p."id", p."parentPlaceId"
        FROM "Place" p
        JOIN reachable ON reachable.parent_id = p."id"
        WHERE ${notDeleted("p")}
      )
      SELECT id FROM reachable
    )`);
  };

  const loadAllOutings = async (where?: SQL) => {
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
      .where(and(notDeleted(outing), where));
    return rows.map((o) => ({
      id: o.id,
      shortcode: parseShortcodeFor("outing", o.shortcode),
      name: o.name,
      kind: outingKindSchema.parse(o.kind),
      startDate: o.startDate,
      endDate: o.endDate,
      placeId: o.placeId,
      projectId: o.projectId,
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

  const loadAllSets = async (where?: SQL) => {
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
      .where(and(notDeleted(outingSet), where));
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

  const loadAllSetArtists = async (setIds?: readonly OutingSetId[]) => {
    if (setIds !== undefined && setIds.length === 0) return [];
    const rows = await queryDb
      .select({
        outingSetId: outingSetArtist.outingSetId,
        artistId: outingSetArtist.artistId,
        position: outingSetArtist.position,
      })
      .from(outingSetArtist)
      .where(
        and(
          ...(setIds ? [inArray(outingSetArtist.outingSetId, setIds)] : []),
          notDeleted(outingSetArtist),
        ),
      );
    return rows;
  };

  const loadOutingAttendances = async (
    partyId?: LedgerPartyId,
    outingIds?: readonly OutingId[],
  ) => {
    if (outingIds !== undefined && outingIds.length === 0) return [];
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
          ...(outingIds ? [inArray(outingAttendance.outingId, outingIds)] : []),
          ...(partyId ? [eq(outingAttendance.ledgerPartyId, partyId)] : []),
          notDeleted(outingAttendance),
        ),
      );
    return rows.map((a) => ({
      outingId: a.outingId,
      ledgerPartyId: a.ledgerPartyId,
      tier: a.tier ? outingTierSchema.parse(a.tier) : null,
      rating: numericToNumber(a.rating),
    }));
  };

  const loadSetAttendances = async (
    partyId?: LedgerPartyId,
    setIds?: readonly OutingSetId[],
  ) => {
    if (setIds !== undefined && setIds.length === 0) return [];
    const rows = await queryDb
      .select({
        outingSetId: outingSetAttendance.outingSetId,
        ledgerPartyId: outingSetAttendance.ledgerPartyId,
        rating: outingSetAttendance.rating,
      })
      .from(outingSetAttendance)
      .where(
        and(
          ...(setIds ? [inArray(outingSetAttendance.outingSetId, setIds)] : []),
          ...(partyId ? [eq(outingSetAttendance.ledgerPartyId, partyId)] : []),
          notDeleted(outingSetAttendance),
        ),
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

  const loadCatalogAndAttendances = async (partyId?: LedgerPartyId) => {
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
  };

  // Step 2: Load ONLY the tables required for the selected report, bounded by concurrency.
  switch (report) {
    case "year_in_music": {
      await loadCatalogAndAttendances(effectiveMember?.id);
      dataset.places = await loadPlaces();
      break;
    }

    case "festival_recap": {
      await loadCatalogAndAttendances();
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
          dataset.places = await loadPlaces();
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
      dataset.outings = await loadAllOutings(
        and(
          gte(outing.startDate, input.dateFrom),
          lte(outing.startDate, input.dateTo),
          ...(input.festivalsOnly ? [eq(outing.kind, "festival")] : []),
        ),
      );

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
              dataset.sets = await loadAllSets(
                inArray(outingSet.outingId, outingIds),
              );
            },
            async () => {
              dataset.outingAttendances = await loadOutingAttendances(
                partyId,
                outingIds,
              );
            },
          ],
          concurrency,
        );

        const setIds = dataset.sets.map((s) => s.id);
        dataset.setAttendances = await loadSetAttendances(partyId, setIds);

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
            dataset.places = await loadPlaces();
          },
          async () => {
            dataset.outings = await loadAllOutings(
              and(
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
          },
          async () => {
            dataset.sets = await loadAllSets(
              and(
                gte(outingSet.date, input.dateFrom),
                lte(outingSet.date, input.dateTo),
              ),
            );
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
        dataset.outings = [
          ...dataset.outings,
          ...(await loadAllOutings(inArray(outing.id, missingOutingIds))),
        ];
      }

      const outingIds = dataset.outings.map((o) => o.id);
      const setIds = dataset.sets.map((s) => s.id);
      await runBounded(
        [
          async () => {
            dataset.outingAttendances = await loadOutingAttendances(
              partyId,
              outingIds,
            );
          },
          async () => {
            dataset.setAttendances = await loadSetAttendances(partyId, setIds);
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
        loadAllSets,
        loadAllSetArtists,
        loadSetAttendances,
        loadAllArtists,
        loadArtistMemberEdges,
      });
      break;
    }
  }

  return computePlotOutings(dataset, input, { currentMemberShortcode });
}
