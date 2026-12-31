import type {
  EntityTimelineOut,
  EntityTimelinePagination,
} from "@cubby/schemas/entity-timeline";
import type { EventSource } from "@cubby/schemas/event-source";
import {
  type ExpenseShortcode,
  parseEntityId,
  parseShortcodeFor,
  type ProductShortcode,
  type ProjectShortcode,
  type PurchaseShortcode,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import type {
  ProductFilters,
  ProductMovementKind,
} from "@cubby/schemas/product";
import type { RawProductCategorySummary } from "@cubby/schemas/product-category-fields";
import { rawProductDetail } from "@cubby/schemas/product-raw-read";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  and,
  asc,
  count,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { groupBy, sumBy } from "es-toolkit";
import type { z } from "zod";

import { effectiveExpenseProjectSql } from "~/domains/expense/server/repo/expense-inheritance";
import {
  buildConfidentOwnershipIntervals,
  classifyProductMovement,
  effectiveProductMovementDate,
  toProductMovementMarkers,
  type ProductOwnershipInterval,
} from "~/domains/product/server/repo/product-movement";
import { householdLocalDate } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityLink,
  expense,
  product,
  project,
  purchase,
  vendor,
} from "~/server/db/schema";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import type { EntityTimelineImplementation } from "~/server/generic/entity-timeline/service/contracts";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { productScaffold } from "./crud";
import { weightText } from "./quantity-label";
import { loadProductMovementExpenseDetails } from "./quantity-ledger";

const movementProduct = rawProductDetail.pick({
  id: true,
  name: true,
  brandName: true,
  category: true,
  coverImageUrl: true,
});

export interface ProductMovementTimelineInput {
  filters: ProductFilters;
  /** Narrows the cohort to these products; the filters are ignored then. */
  ids?: readonly string[] | undefined;
  from?: string | undefined;
  to?: string | undefined;
  order: "asc" | "desc";
  pagination: EntityTimelinePagination;
}

type MovementProject = { id: ProjectShortcode; name: string };
export type ProductMovementLine = {
  expenseId: ExpenseShortcode | null;
  productId: ProductShortcode;
  name: string;
  kind: ProductMovementKind;
  /** Positive when money left the household, negative when it came back. */
  cost: number | null;
  quantity: number | null;
  /** What a weighed line moved, such as `0.12 lb`. */
  weight: string | null;
  signedQuantity: number | null;
  expenseDate: string | null;
  chargedTo: MovementProject | null;
  provenanceOnly: boolean;
};
export type ProductMovementPurchase = {
  id: PurchaseShortcode;
  displayLabel: string | null;
  orderId: string | null;
  date: string | null;
  vendor: { id: VendorShortcode; name: string } | null;
};
export type ProductMovementGroup = {
  key: string;
  date: string | null;
  purchase: ProductMovementPurchase | null;
  movements: ProductMovementLine[];
};
export type ProductMovementProduct = {
  id: ProductShortcode;
  name: string;
  brandName: string | null;
  category: RawProductCategorySummary | null;
  coverImageUrl: string | null;
  usedOnProjects: MovementProject[];
  ownershipIntervals: ProductOwnershipInterval[];
  confidenceLostAt: string | null;
};
export interface ProductMovementTimeline {
  products: ProductMovementProduct[];
  groups: ProductMovementGroup[];
  summary: {
    matchingProducts: number;
    productsWithMovements: number;
    movementCount: number;
    spent: number;
    recovered: number;
    netCost: number;
    unknownAmountCount: number;
  };
  extent: { from: string; to: string } | null;
  omitted: { productsWithoutMovements: number; plannedMovements: number };
  /** `totalCount` is every product with a movement in the window; the
   * groups, rows and movement totals cover only this page of them. */
  meta: EntityTimelinePagination & { totalCount: number };
}

type CohortProduct = z.output<typeof movementProduct>;

/**
 * Canonical rule for when an actual Expense itemizes a `purchaseProduct`
 * provenance link: any line suppresses an unconfirmed link, while a confirmed
 * acquisition link is suppressed only by an acquiring line (positive cost, or
 * null/zero cost with positive raw quantity). Kept side by side for SQL paging
 * and JS hydration so they stay aligned.
 */
const itemizesProvenanceLinkSql = () =>
  sql`(NOT ${entityLink.acquisitionConfirmed} OR ${expense.cost} > 0 OR (coalesce(${expense.cost}, 0) = 0 AND ${expense.productQuantity} > 0))`;

const isAcquiringMovementRow = (row: {
  cost: number | null;
  quantity: number | null;
  quantityDirection: number | null;
}): boolean =>
  classifyProductMovement(row.cost, row.quantity, row.quantityDirection)
    .kind === "acquired";

const inMovementDateWindow = (
  date: string | null,
  from: string | undefined,
  to: string | undefined,
): boolean => {
  if (from && (date === null || date < from)) return false;
  if (to && (date === null || date > to)) return false;
  return true;
};

const movementEventLink = (movement: ProductMovementLine) =>
  movement.expenseId
    ? { entity: "expense" as const, id: movement.expenseId }
    : { entity: "product" as const, id: movement.productId };

/** The ledger line that states the movement, else the Purchase it was linked from. */
const movementEventSource = (
  movement: ProductMovementLine,
  from: ProductMovementPurchase | null,
): { source?: EventSource } =>
  movement.expenseId
    ? { source: { icon: "expense", label: "Expense" } }
    : from
      ? { source: { icon: "purchase", label: "Purchase" } }
      : {};

const emptyTimeline = (
  pagination: EntityTimelinePagination,
  matchingProducts: number,
  totalCount: number,
): ProductMovementTimeline => ({
  products: [],
  groups: [],
  summary: {
    matchingProducts,
    productsWithMovements: 0,
    movementCount: 0,
    spent: 0,
    recovered: 0,
    netCost: 0,
    unknownAmountCount: 0,
  },
  extent: null,
  omitted: {
    productsWithoutMovements: matchingProducts - totalCount,
    plannedMovements: 0,
  },
  meta: { ...pagination, totalCount },
});

// Match the actual rows from loadProductMovementExpenseDetails, including
// standalone expenses and expenses whose purchase was soft-deleted.
const actualTimelineExpense = () =>
  and(
    actualExpense(),
    or(isNull(purchase.id), ne(purchase.lifecycleDisposition, "cancelled")),
  );

/**
 * Each product's movement dates, as the timeline below dates them: an
 * expense on its purchase's date (undated when the expense is), and a
 * purchase line no expense itemizes on the purchase date. Planned (`future`)
 * expenses are not movements.
 */
const movementDates = (db: Database) =>
  unionAll(
    getDb(db)
      .select({
        productId: sql<string>`${expense.productId}`.as("productId"),
        date: sql<
          string | null
        >`case when ${expense.date} is null then null else coalesce(${purchase.date}, ${expense.date}) end`.as(
          "date",
        ),
      })
      .from(expense)
      .leftJoin(
        purchase,
        and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
      )
      .where(
        and(
          notDeleted(expense),
          actualTimelineExpense(),
          isNotNull(expense.productId),
        ),
      ),
    getDb(db)
      .select({
        productId: sql<string>`${entityLink.toEntityId}`.as("productId"),
        date: sql<string | null>`${purchase.date}`.as("date"),
      })
      .from(entityLink)
      .innerJoin(
        purchase,
        and(eq(purchase.id, entityLink.fromEntityId), notDeleted(purchase)),
      )
      .where(
        and(
          liveLinks("purchaseProduct"),
          notExists(
            getDb(db)
              .select({ one: sql`1` })
              .from(expense)
              .where(
                and(
                  eq(expense.purchaseId, purchase.id),
                  eq(expense.productId, entityLink.toEntityId),
                  notDeleted(expense),
                  actualTimelineExpense(),
                  itemizesProvenanceLinkSql(),
                ),
              ),
          ),
        ),
      ),
  ).as("movement_dates");

/**
 * One page of the products that moved inside the window, in the window's
 * order: newest-first pages by latest movement, oldest-first by first
 * movement (undated-only products last either way), then id so pages are
 * stable; plus how many products match the filters at all.
 */
async function loadCohort(
  db: Database,
  input: ProductMovementTimelineInput,
): Promise<{
  data: CohortProduct[];
  matchingProducts: number;
  totalCount: number;
}> {
  const scope: SQL | undefined = input.ids
    ? and(notDeleted(product), inArray(product.shortcode, [...input.ids]))
    : productScaffold.where(input.filters, {
        // Filter-only: owners resolve only when a filter asks.
        context: await productScaffold.context(db, {
          filters: input.filters,
          readIntent: "count",
        }),
      });
  const moves = movementDates(db);
  const inWindow = and(
    input.from ? gte(moves.date, input.from) : undefined,
    input.to ? lte(moves.date, input.to) : undefined,
  );
  const movers = getDb(db)
    .select({
      productId: moves.productId,
      start: sql<string | null>`min(${moves.date})`.as("start"),
      latest: sql<string | null>`max(${moves.date})`.as("latest"),
    })
    .from(moves)
    .where(inWindow)
    .groupBy(moves.productId)
    .as("movers");
  const { pageIndex, pageSize } = input.pagination;
  const [page, [moverCount], [matching]] = await Promise.all([
    getDb(db)
      .select({ shortcode: product.shortcode })
      .from(product)
      .innerJoin(movers, eq(movers.productId, product.id))
      .where(scope)
      .orderBy(
        input.order === "desc"
          ? sql`${movers.latest} desc nulls last`
          : sql`${movers.start} asc nulls last`,
        asc(product.id),
      )
      .limit(pageSize)
      .offset(pageIndex * pageSize),
    getDb(db)
      .select({ value: count() })
      .from(product)
      .innerJoin(movers, eq(movers.productId, product.id))
      .where(scope),
    getDb(db).select({ value: count() }).from(product).where(scope),
  ]);
  const codes = page.map((row) => parseShortcodeFor("product", row.shortcode));
  const byCode = new Map(
    (
      await productScaffold.get(db, codes, [
        "name",
        "brandName",
        "category",
        "coverImageUrl",
      ])
    ).data.map((row) => {
      const item = movementProduct.parse(row);
      return [item.id, item];
    }),
  );
  return {
    data: codes.flatMap((code) => {
      const item = byCode.get(code);
      return item ? [item] : [];
    }),
    matchingProducts: matching?.value ?? 0,
    totalCount: moverCount?.value ?? 0,
  };
}

export async function getProductMovementTimeline(
  db: Database,
  input: ProductMovementTimelineInput,
): Promise<ProductMovementTimeline> {
  const cohort = await loadCohort(db, input);
  const empty = () =>
    emptyTimeline(input.pagination, cohort.matchingProducts, cohort.totalCount);
  if (cohort.data.length === 0) return empty();

  const resolved = await resolveLiveShortcodes(
    db,
    cohort.data.map((item) => item.id),
    "product",
  );
  const idByCode = new Map(
    [...resolved].map(([code, id]) => [code, parseEntityId("product", id)]),
  );
  const codeById = new Map(
    [...idByCode].map(([code, id]) => [id, parseShortcodeFor("product", code)]),
  );
  const productIds = [...idByCode.values()];
  if (productIds.length === 0) return empty();

  const rows = await loadProductMovementExpenseDetails(
    getDb(db),
    productIds,
    effectiveExpenseProjectSql(),
    { includePlanned: true },
  );

  const actualRows = rows.filter(
    (row) => !row.future && row.productId !== null,
  );
  const itemizedPairs = new Set(
    actualRows.flatMap((row) =>
      row.purchaseId && row.productId
        ? [`${row.purchaseId}:${row.productId}`]
        : [],
    ),
  );
  const provenanceRows = await getDb(db)
    .select({
      productId: entityLink.toEntityId,
      acquisitionConfirmed: entityLink.acquisitionConfirmed,
      purchaseId: purchase.id,
      purchaseCode: purchase.shortcode,
      purchaseDate: purchase.date,
      purchaseDisplayLabel: purchase.displayLabel,
      orderId: purchase.orderId,
      vendorCode: vendor.shortcode,
      vendorName: vendor.name,
    })
    .from(entityLink)
    .innerJoin(
      purchase,
      and(eq(purchase.id, entityLink.fromEntityId), notDeleted(purchase)),
    )
    .leftJoin(vendor, and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)))
    .where(
      and(
        liveLinks("purchaseProduct"),
        inArray(entityLink.toEntityId, productIds),
      ),
    )
    .then((rows) =>
      rows.map((row) => ({
        ...row,
        productId: parseEntityId("product", row.productId),
      })),
    );
  const acquiringPairs = new Set(
    actualRows.flatMap((row) =>
      row.purchaseId && row.productId && isAcquiringMovementRow(row)
        ? [`${row.purchaseId}:${row.productId}`]
        : [],
    ),
  );
  const unitemizedRows = provenanceRows.filter(
    (row) =>
      !(row.acquisitionConfirmed ? acquiringPairs : itemizedPairs).has(
        `${row.purchaseId}:${row.productId}`,
      ),
  );

  const toMovementPurchase = (row: {
    purchaseCode: string;
    purchaseDisplayLabel: string | null;
    orderId: string | null;
    purchaseDate: string | null;
    vendorCode: string | null;
    vendorName: string | null;
  }): ProductMovementPurchase => ({
    id: parseShortcodeFor("purchase", row.purchaseCode),
    displayLabel: row.purchaseDisplayLabel,
    orderId: row.orderId,
    date: row.purchaseDate,
    vendor:
      row.vendorCode && row.vendorName
        ? {
            id: parseShortcodeFor("vendor", row.vendorCode),
            name: row.vendorName,
          }
        : null,
  });

  const expenseMovementRows = actualRows.flatMap((row) => {
    const productId = row.productId ? codeById.get(row.productId) : undefined;
    if (!productId) return [];
    const classification = classifyProductMovement(
      row.cost,
      row.quantity,
      row.quantityDirection,
    );
    const date = effectiveProductMovementDate(
      row.expenseDate,
      row.purchaseDate,
    );
    if (!inMovementDateWindow(date, input.from, input.to)) return [];
    const movement: ProductMovementLine = {
      expenseId: parseShortcodeFor("expense", row.expenseCode),
      productId,
      name: row.expenseName,
      kind: classification.kind,
      cost: row.cost,
      quantity: row.quantity,
      weight:
        row.weight !== null && row.weightUnit !== null
          ? weightText({ value: row.weight, unit: row.weightUnit })
          : null,
      signedQuantity: classification.signedQuantity,
      expenseDate: row.expenseDate,
      chargedTo:
        row.projectCode && row.projectName
          ? {
              id: parseShortcodeFor("project", row.projectCode),
              name: row.projectName,
            }
          : null,
      provenanceOnly: false,
    };
    return [
      {
        key:
          date === null
            ? `undated:${row.purchaseCode ?? row.expenseCode}`
            : row.purchaseId
              ? `purchase:${row.purchaseCode}`
              : `expense:${row.expenseCode}`,
        date,
        purchase:
          row.purchaseId && row.purchaseCode
            ? toMovementPurchase({ ...row, purchaseCode: row.purchaseCode })
            : null,
        movement,
      },
    ];
  });
  const provenanceMovementRows = unitemizedRows.flatMap((row) => {
    const productId = codeById.get(row.productId);
    if (!productId) return [];
    if (!inMovementDateWindow(row.purchaseDate, input.from, input.to))
      return [];
    const movement: ProductMovementLine = {
      expenseId: null,
      productId,
      name:
        row.purchaseDisplayLabel ??
        row.orderId ??
        "Unitemized purchase product",
      kind: row.acquisitionConfirmed ? "acquired" : "linked",
      cost: null,
      quantity: null,
      weight: null,
      signedQuantity: null,
      expenseDate: null,
      chargedTo: null,
      provenanceOnly: true,
    };
    return [
      {
        key: `purchase:${row.purchaseCode}`,
        date: row.purchaseDate,
        purchase: toMovementPurchase(row),
        movement,
      },
    ];
  });
  const movementRows = [...expenseMovementRows, ...provenanceMovementRows];

  const grouped = groupBy(movementRows, (row) => row.key);
  const groups: ProductMovementGroup[] = Object.values(grouped).map(
    (members) => ({
      key: members[0]!.key,
      date: members[0]!.date,
      purchase: members[0]!.purchase,
      movements: members
        .map((member) => member.movement)
        .sort((left, right) => left.name.localeCompare(right.name)),
    }),
  );
  groups.sort((left, right) => {
    if (left.date === null)
      return right.date === null ? left.key.localeCompare(right.key) : 1;
    if (right.date === null) return -1;
    const direction = left.date.localeCompare(right.date);
    return (
      (input.order === "asc" ? direction : -direction) ||
      left.key.localeCompare(right.key)
    );
  });

  const productCodesWithMovements = new Set(
    movementRows.map((row) => row.movement.productId),
  );
  const productIdsWithMovements = [...productCodesWithMovements].flatMap(
    (code) => {
      const productId = idByCode.get(code);
      return productId ? [productId] : [];
    },
  );
  const markersByProduct = groupBy(actualRows, (row) => row.productId!);
  const usageRows =
    productIdsWithMovements.length === 0
      ? []
      : await getDb(db)
          .select({
            productId: entityLink.toEntityId,
            projectCode: project.shortcode,
            projectName: project.name,
          })
          .from(entityLink)
          .innerJoin(
            project,
            and(eq(project.id, entityLink.fromEntityId), notDeleted(project)),
          )
          .where(
            and(
              liveLinks("projectTool"),
              inArray(entityLink.toEntityId, productIdsWithMovements),
            ),
          );
  const usagesByProduct = groupBy(usageRows, (row) => row.productId);
  const today = householdLocalDate();
  const products: ProductMovementProduct[] = cohort.data.flatMap((item) => {
    if (!productCodesWithMovements.has(item.id)) return [];
    const privateId = idByCode.get(item.id);
    if (!privateId) return [];
    const markers = toProductMovementMarkers(markersByProduct[privateId] ?? []);
    const ownership = buildConfidentOwnershipIntervals(markers, today);
    return [
      {
        id: item.id,
        name: item.name,
        brandName: item.brandName,
        category: item.category,
        coverImageUrl: item.coverImageUrl,
        usedOnProjects: (usagesByProduct[privateId] ?? [])
          .map((row) => ({
            id: parseShortcodeFor("project", row.projectCode),
            name: row.projectName,
          }))
          .sort((left, right) => left.name.localeCompare(right.name)),
        ownershipIntervals: ownership.intervals,
        confidenceLostAt: ownership.confidenceLostAt,
      },
    ];
  });

  const movements = groups.flatMap((group) => group.movements);
  const spent = sumBy(movements, (movement) =>
    movement.cost !== null && movement.cost > 0 ? movement.cost : 0,
  );
  const recovered = sumBy(movements, (movement) =>
    movement.cost !== null && movement.cost < 0 ? -movement.cost : 0,
  );
  const productsWithMovements = productCodesWithMovements.size;
  const dates = groups
    .flatMap((group) => (group.date === null ? [] : [group.date]))
    .sort();

  return {
    products,
    groups,
    summary: {
      matchingProducts: cohort.matchingProducts,
      productsWithMovements,
      movementCount: movements.length,
      spent,
      recovered,
      netCost: spent - recovered,
      unknownAmountCount: movements.filter((movement) => movement.cost === null)
        .length,
    },
    extent:
      dates.length > 0
        ? { from: dates[0]!, to: dates[dates.length - 1]! }
        : null,
    omitted: {
      productsWithoutMovements: cohort.matchingProducts - cohort.totalCount,
      plannedMovements: rows.filter((row) => row.future).length,
    },
    meta: { ...input.pagination, totalCount: cohort.totalCount },
  };
}

const KIND_LABEL = {
  linked: "Linked",
  acquired: "Acquired",
  exited: "Exited",
  discarded: "Discarded",
  adjusted: "Price adjusted",
  unknown: "Unknown",
} as const satisfies Record<ProductMovementKind, string>;

const purchaseLabel = (purchase: ProductMovementPurchase) =>
  [purchase.vendor?.name, purchase.displayLabel ?? purchase.orderId]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(" · ") || "Purchase";

const unitsLabel = (movement: ProductMovementLine) =>
  movement.provenanceOnly
    ? "Amount and quantity not itemized"
    : movement.quantity === null
      ? (movement.weight ?? "Quantity unknown")
      : movement.quantity === 0
        ? "No unit moved"
        : countLabel(Math.abs(movement.quantity), "unit");

/**
 * The movement timeline in the generic `EntityTimelineOut` shape: purchase
 * groups become dated groups, movements become events whose `amount` keeps
 * the ledger sign (positive spent, negative recovered), proven ownership
 * spans become confident intervals and the span after `confidenceLostAt`
 * an open unconfident one.
 */
export function toEntityTimeline(
  timeline: ProductMovementTimeline,
): EntityTimelineOut {
  const groups = timeline.groups.map((group) => ({
    key: group.key,
    date: group.date,
    label: group.purchase ? purchaseLabel(group.purchase) : null,
    link: group.purchase ? { entity: "purchase", id: group.purchase.id } : null,
    events: group.movements.map((movement) => ({
      id: movement.expenseId
        ? `expense:${movement.expenseId}`
        : `${group.key}:${movement.productId}:provenance`,
      kind: movement.kind,
      label: movement.name,
      amount: movement.cost,
      link: movementEventLink(movement),
      ...movementEventSource(movement, group.purchase),
      detail: [
        KIND_LABEL[movement.kind],
        unitsLabel(movement),
        movement.chargedTo ? `Charged to ${movement.chargedTo.name}` : null,
        group.date === null && group.purchase && group.purchase.date !== null
          ? `Purchase date ${group.purchase.date}`
          : null,
        movement.expenseDate !== null && movement.expenseDate !== group.date
          ? `Ledger date ${movement.expenseDate}`
          : null,
      ]
        .filter((part): part is string => part !== null)
        .join(" · "),
    })),
  }));
  const markersByProduct = new Map<
    string,
    { date: string; kind: string; link: { entity: string; id: string } }[]
  >();
  for (const group of timeline.groups) {
    if (group.date === null) continue;
    for (const movement of group.movements) {
      const marker = {
        date: group.date,
        kind: movement.kind,
        link: movementEventLink(movement),
      };
      const current = markersByProduct.get(movement.productId);
      if (current) current.push(marker);
      else markersByProduct.set(movement.productId, [marker]);
    }
  }
  const rows = timeline.products.map((product) => ({
    id: product.id,
    name: product.name,
    imageUrl: product.coverImageUrl,
    intervals: [
      ...product.ownershipIntervals.map((interval) => ({
        start: interval.start,
        end: interval.end,
        confident: true,
      })),
      ...(product.confidenceLostAt
        ? [{ start: product.confidenceLostAt, end: null, confident: false }]
        : []),
    ],
    markers: markersByProduct.get(product.id) ?? [],
  }));
  const { summary, omitted, meta } = timeline;
  const notes: string[] = [];
  if (meta.totalCount > timeline.products.length)
    notes.push(
      `Movements and totals cover the ${countLabel(timeline.products.length, "product")} on this page of ${meta.totalCount}.`,
    );
  if (omitted.productsWithoutMovements > 0)
    notes.push(
      `${omitted.productsWithoutMovements} matching product${omitted.productsWithoutMovements === 1 ? " has" : "s have"} no recorded movement in this window.`,
    );
  if (omitted.plannedMovements > 0)
    notes.push(
      `${omitted.plannedMovements} planned movement${omitted.plannedMovements === 1 ? " is" : "s are"} omitted.`,
    );
  const out: EntityTimelineOut = {
    groups,
    rows,
    stats: [
      {
        key: "products",
        label: "Products",
        value: String(summary.matchingProducts),
      },
      {
        key: "movements",
        label: "Movements",
        value: String(summary.movementCount),
      },
      { key: "spent", label: "Spent", value: formatCurrency(summary.spent) },
      {
        key: "recovered",
        label: "Recovered",
        value: formatCurrency(summary.recovered),
      },
      {
        key: "netCost",
        label: "Net cost",
        value: formatCurrency(summary.netCost),
      },
      {
        key: "unknown",
        label: "Unknown / unitemized",
        value: String(summary.unknownAmountCount),
      },
    ],
    notes,
    meta,
  };
  if (timeline.extent) out.extent = timeline.extent;
  return out;
}

export const productTimeline: EntityTimelineImplementation<"product"> = async (
  context,
  input,
) =>
  toEntityTimeline(
    await getProductMovementTimeline(context.db, {
      filters: input.filters,
      ids: input.window.ids,
      from: input.window.from,
      to: input.window.to,
      order: input.window.order,
      pagination: input.pagination,
    }),
  );
