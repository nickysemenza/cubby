import {
  type ArtistId,
  type ExpenseId,
  type LedgerPartyId,
  type OutingId,
  type OutingSetId,
  type ProductId,
  type ProjectId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  outingKindSchema,
  outingSetTypeSchema,
  outingTierSchema,
  placeKindSchema,
} from "@cubby/schemas/outing-fields";
import type {
  PlotOutingsInput,
  PlotOutingsOutput,
} from "@cubby/schemas/plot";
import { and, asc, eq, inArray, isNull, ne, or } from "drizzle-orm";

import {
  loadOutingTicketCosts,
  splitCentsByWeights,
} from "~/domains/outing/server/repo/outing-cost";
import { notDeleted } from "~/server/db/helpers/predicates";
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
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import {
  computePlotOutings,
  type OutingsAnalyticsDataset,
  type RawEntertainmentExpense,
  type RawOwnedArtistProduct,
} from "./compute";

export {
  classifyEntertainmentExpenseBucket,
  computePlotOutings,
  type OutingsAnalyticsDataset,
} from "./compute";

function numericToNumber(value: string | number | null): number | null {
  if (value === null) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Authenticated read handler for `plot.outings`.
 * Loads normalized tables in parallel without join multiplication, reuses
 * `loadOutingTicketCosts` for net ticket attribution, and delegates to the
 * pure `computePlotOutings` analytics engine.
 */
export async function executePlotOutings(
  context: AuthenticatedOperationContext,
  input: PlotOutingsInput,
): Promise<PlotOutingsOutput> {
  const queryDb = repositoryQueries(context.db);

  // Batch 1: Core outings, places, artists, members, links, comparisons
  const [
    memberRows,
    placeRows,
    artistRows,
    artistMemberRows,
    productArtistRows,
    outingRows,
    setRows,
    setArtistRows,
    outingAttendanceRows,
    setAttendanceRows,
    comparisonRows,
  ] = await Promise.all([
    queryDb
      .select({
        id: ledgerParty.id,
        shortcode: ledgerParty.shortcode,
        name: ledgerParty.name,
      })
      .from(ledgerParty)
      .where(and(ne(ledgerParty.kind, "household"), notDeleted(ledgerParty)))
      .orderBy(asc(ledgerParty.name)),
    queryDb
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
      .where(notDeleted(place)),
    queryDb
      .select({
        id: artist.id,
        shortcode: artist.shortcode,
        name: artist.name,
        aliases: artist.aliases,
      })
      .from(artist)
      .where(notDeleted(artist)),
    queryDb
      .select({
        groupArtistId: entityLink.fromEntityId,
        memberArtistId: entityLink.toEntityId,
      })
      .from(entityLink)
      .where(liveLinks("artistMember")),
    queryDb
      .select({
        productId: entityLink.fromEntityId,
        artistId: entityLink.toEntityId,
      })
      .from(entityLink)
      .where(liveLinks("productArtist")),
    queryDb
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
      .where(notDeleted(outing)),
    queryDb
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
      .where(notDeleted(outingSet)),
    queryDb
      .select({
        outingSetId: outingSetArtist.outingSetId,
        artistId: outingSetArtist.artistId,
        position: outingSetArtist.position,
      })
      .from(outingSetArtist)
      .where(notDeleted(outingSetArtist)),
    queryDb
      .select({
        outingId: outingAttendance.outingId,
        ledgerPartyId: outingAttendance.ledgerPartyId,
        tier: outingAttendance.tier,
        rating: outingAttendance.rating,
        historicalTicketPriceCents: outingAttendance.historicalTicketPriceCents,
      })
      .from(outingAttendance)
      .where(notDeleted(outingAttendance)),
    queryDb
      .select({
        outingSetId: outingSetAttendance.outingSetId,
        ledgerPartyId: outingSetAttendance.ledgerPartyId,
        rating: outingSetAttendance.rating,
      })
      .from(outingSetAttendance)
      .where(notDeleted(outingSetAttendance)),
    queryDb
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
        ),
      ),
  ]);

  const outingIds: OutingId[] = outingRows.map((o) => o.id);
  const projectIds: ProjectId[] = [
    ...new Set(
      outingRows
        .map((o) => o.projectId)
        .filter((id): id is ProjectId => id !== null),
    ),
  ];
  const linkedProductIds: ProductId[] = [
    ...new Set(productArtistRows.map((r) => r.productId as ProductId)),
  ];

  const historicalByOutingParty = new Map<string, number | null>();
  for (const att of outingAttendanceRows) {
    historicalByOutingParty.set(
      `${att.outingId}:${att.ledgerPartyId}`,
      att.historicalTicketPriceCents,
    );
  }

  // Batch 2: Projects, Ticket costs, Entertainment expenses, Owned physical media
  const expenseScopeClauses = [];
  if (outingIds.length > 0) {
    expenseScopeClauses.push(inArray(expense.outingId, outingIds));
  }
  if (projectIds.length > 0) {
    expenseScopeClauses.push(inArray(expense.projectId, projectIds));
  }

  const [
    projectRows,
    ticketCosts,
    entertainmentExpenseRows,
    productRows,
    inventoryRows,
  ] = await Promise.all([
    projectIds.length > 0
      ? queryDb
          .select({
            id: project.id,
            shortcode: project.shortcode,
            name: project.name,
          })
          .from(project)
          .where(and(inArray(project.id, projectIds), notDeleted(project)))
      : Promise.resolve([]),
    loadOutingTicketCosts(context.db, outingIds, historicalByOutingParty),
    expenseScopeClauses.length > 0
      ? queryDb
          .select({
            id: expense.id,
            shortcode: expense.shortcode,
            name: expense.name,
            date: expense.date,
            costMinor: expense.cost,
            outingId: expense.outingId,
            projectId: expense.projectId,
            purchaseId: expense.purchaseId,
            spendingCategoryId: expense.spendingCategoryId,
          })
          .from(expense)
          .where(
            and(
              or(...expenseScopeClauses),
              eq(expense.economicRole, "vendor"),
              notDeleted(expense),
            ),
          )
      : Promise.resolve([]),
    linkedProductIds.length > 0
      ? queryDb
          .select({
            id: product.id,
            shortcode: product.shortcode,
            name: product.name,
            categoryId: product.categoryId,
          })
          .from(product)
          .where(and(inArray(product.id, linkedProductIds), notDeleted(product)))
      : Promise.resolve([]),
    linkedProductIds.length > 0
      ? queryDb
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
          )
      : Promise.resolve([]),
  ]);

  // Batch 3: Secondary lookups for entertainment expense metadata & member shares + product categories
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
  const productCategoryIds = [
    ...new Set(
      productRows
        .map((p) => p.categoryId)
        .filter((id): id is NonNullable<typeof id> => id !== null),
    ),
  ];

  const [
    purchaseRows,
    spendingCategoryRows,
    productCategoryRows,
    explicitBeneficiaries,
    contributionRows,
  ] = await Promise.all([
    purchaseIds.length > 0
      ? queryDb
          .select({ id: purchase.id, shortcode: purchase.shortcode })
          .from(purchase)
          .where(and(inArray(purchase.id, purchaseIds), notDeleted(purchase)))
      : Promise.resolve([]),
    spendingCategoryIds.length > 0
      ? queryDb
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
          )
      : Promise.resolve([]),
    productCategoryIds.length > 0
      ? queryDb
          .select({ id: productCategory.id, name: productCategory.name })
          .from(productCategory)
          .where(
            and(
              inArray(productCategory.id, productCategoryIds),
              notDeleted(productCategory),
            ),
          )
      : Promise.resolve([]),
    expenseIds.length > 0
      ? queryDb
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
          )
      : Promise.resolve([]),
    expenseIds.length > 0
      ? queryDb
          .select({
            expenseId: expenseContribution.expenseId,
            ledgerPartyId: expenseContribution.ledgerPartyId,
            amountCents: expenseContribution.amountCents,
          })
          .from(expenseContribution)
          .where(
            and(
              inArray(expenseContribution.expenseId, expenseIds),
              eq(expenseContribution.role, "beneficiary"),
            ),
          )
      : Promise.resolve([]),
  ]);

  const projectById = new Map(projectRows.map((p) => [p.id, p]));
  const purchaseById = new Map(purchaseRows.map((p) => [p.id, p]));
  const spendingCategoryById = new Map(
    spendingCategoryRows.map((c) => [c.id, c]),
  );
  const productCategoryById = new Map(
    productCategoryRows.map((c) => [c.id, c]),
  );

  // Build per-expense member shares (explicit beneficiaries first, materialized contributions fallback)
  const explicitByExpense = new Map<
    ExpenseId,
    { ledgerPartyId: LedgerPartyId | null; weight: number }[]
  >();
  for (const row of explicitBeneficiaries) {
    const list = explicitByExpense.get(row.expenseId) ?? [];
    list.push(row);
    explicitByExpense.set(row.expenseId, list);
  }
  const contribsByExpense = new Map<
    ExpenseId,
    { ledgerPartyId: LedgerPartyId | null; amountCents: bigint }[]
  >();
  for (const row of contributionRows) {
    const list = contribsByExpense.get(row.expenseId) ?? [];
    list.push(row);
    contribsByExpense.set(row.expenseId, list);
  }

  const entertainmentExpenses: RawEntertainmentExpense[] =
    entertainmentExpenseRows
      .filter((row) => row.costMinor !== null)
      .map((row) => {
        const totalCents = row.costMinor!;
        const shareMap = new Map<LedgerPartyId, number>();
        const explicit = explicitByExpense.get(row.id);
        if (explicit && explicit.length > 0) {
          const ordered = [...explicit].sort((a, b) =>
            (a.ledgerPartyId ?? "").localeCompare(b.ledgerPartyId ?? ""),
          );
          const splits = splitCentsByWeights(
            totalCents,
            ordered.map((e) => BigInt(Math.max(0, e.weight))),
          );
          ordered.forEach((entry, idx) => {
            if (!entry.ledgerPartyId) return;
            shareMap.set(
              entry.ledgerPartyId,
              (shareMap.get(entry.ledgerPartyId) ?? 0) + Number(splits[idx] ?? 0n),
            );
          });
        } else {
          const contribs = contribsByExpense.get(row.id) ?? [];
          for (const c of contribs) {
            if (!c.ledgerPartyId) continue;
            shareMap.set(
              c.ledgerPartyId,
              (shareMap.get(c.ledgerPartyId) ?? 0) + Number(c.amountCents),
            );
          }
        }

        const proj = row.projectId ? projectById.get(row.projectId) : null;
        const purch = row.purchaseId ? purchaseById.get(row.purchaseId) : null;
        const cat = row.spendingCategoryId
          ? spendingCategoryById.get(row.spendingCategoryId)
          : null;

        return {
          id: row.id,
          shortcode: parseShortcodeFor("expense", row.shortcode),
          name: row.name,
          date: row.date,
          costCents: Number(totalCents),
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
        };
      });

  // Aggregate owned quantity per productId and map linked artists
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
  const ownedArtistProducts: RawOwnedArtistProduct[] = productRows
    .map((p) => {
      const ownedQuantity = ownedQtyByProduct.get(p.id) ?? 0;
      return {
        productId: p.id,
        productShortcode: parseShortcodeFor("product", p.shortcode),
        productName: p.name,
        categoryName: p.categoryId
          ? (productCategoryById.get(p.categoryId)?.name ?? null)
          : null,
        ownedQuantity,
        artistIds: artistIdsByProduct.get(p.id) ?? [],
      };
    })
    .filter((p) => p.ownedQuantity > 0 && p.artistIds.length > 0);

  const dataset: OutingsAnalyticsDataset = {
    members: memberRows.map((m) => ({
      id: m.id,
      shortcode: parseShortcodeFor("ledgerParty", m.shortcode),
      name: m.name,
    })),
    places: placeRows.map((p) => ({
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
    })),
    artists: artistRows.map((a) => ({
      id: a.id,
      shortcode: parseShortcodeFor("artist", a.shortcode),
      name: a.name,
      aliases: a.aliases ?? [],
    })),
    artistMemberEdges: artistMemberRows.map((e) => ({
      groupArtistId: e.groupArtistId as ArtistId,
      memberArtistId: e.memberArtistId as ArtistId,
    })),
    outings: outingRows.map((o) => {
      const proj = o.projectId ? projectById.get(o.projectId) : null;
      return {
        id: o.id,
        shortcode: parseShortcodeFor("outing", o.shortcode),
        name: o.name,
        kind: outingKindSchema.parse(o.kind),
        startDate: o.startDate,
        endDate: o.endDate,
        placeId: o.placeId,
        projectId: o.projectId,
        projectShortcode: proj
          ? parseShortcodeFor("project", proj.shortcode)
          : null,
        projectName: proj?.name ?? null,
      };
    }),
    sets: setRows.map((s) => ({
      id: s.id,
      outingId: s.outingId,
      date: s.date,
      sortOrder: s.sortOrder,
      setType: outingSetTypeSchema.parse(s.setType),
      stage: s.stage,
      placeOverrideId: s.placeOverrideId,
      placeholderLabel: s.placeholderLabel,
      publicSlug: s.publicSlug,
    })),
    setArtists: setArtistRows.map((sa) => ({
      outingSetId: sa.outingSetId,
      artistId: sa.artistId,
      position: sa.position,
    })),
    outingAttendances: outingAttendanceRows.map((a) => ({
      outingId: a.outingId,
      ledgerPartyId: a.ledgerPartyId,
      tier: a.tier ? outingTierSchema.parse(a.tier) : null,
      rating: numericToNumber(a.rating),
      historicalTicketPriceCents: a.historicalTicketPriceCents,
    })),
    setAttendances: setAttendanceRows.map((sa) => ({
      outingSetId: sa.outingSetId,
      ledgerPartyId: sa.ledgerPartyId,
      rating: numericToNumber(sa.rating),
    })),
    comparisons: comparisonRows
      .filter(
        (c): c is typeof c & {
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
      })),
    ticketCosts,
    entertainmentExpenses,
    ownedArtistProducts,
  };

  return computePlotOutings(dataset, input);
}
