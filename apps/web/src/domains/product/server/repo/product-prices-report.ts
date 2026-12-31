import type {
  EntityReportOut,
  ReportBlock,
} from "@cubby/schemas/entity-report";
import type { ProductId } from "@cubby/schemas/identifiers";
import { isServiceProductCategory } from "@cubby/schemas/product-category-fields";
import { rawProductDetail } from "@cubby/schemas/product-raw-read";

import { formatPlainDate } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { isMoneyMapping } from "~/lib/price-mapping-utils";
import { getProductDisplays } from "~/lib/unit-mapping-utils";
import { formatPerUnitPrice } from "~/lib/unit-price-format";
import type { Database } from "~/server/db";
import { formatAmount } from "~/server/generic/entity-report/repo/records";

import { productScaffold } from "./crud";
import {
  loadProductPriceObservations,
  type ProductPriceObservation,
  summarizeAveragePriceGroups,
} from "./pricing";

const priceInputs = rawProductDetail.pick({
  id: true,
  unitMappings: true,
  food: true,
  labelNutrition: true,
  pricing: true,
  category: true,
});

type NaturalPrice = { price: number; unit: string };
type Observed = Pick<ProductPriceObservation, "source" | "estimated">;

const typeText = ({ source, estimated }: Observed): string => {
  if (source === "kit") return "From a kit";
  if (source === "expense") return "Paid";
  return estimated ? "Estimate" : "Seen";
};

/** A folded record's link, saying what it adds to the row that speaks for it. */
const foldedText = (folded: Observed): string => {
  if (folded.source === "kit") return "Also from a kit";
  if (folded.source === "expense") return "Also paid";
  return folded.estimated ? "Also estimated" : "Also seen";
};

const recordRef = ({
  source,
  id,
}: Pick<ProductPriceObservation, "source" | "id">) => ({
  entity: source === "price" ? ("price" as const) : ("expense" as const),
  id,
});

/** What the price bought, with one pack's size when the page's unit gives it. */
function forText(
  { amount, rate }: ProductPriceObservation,
  natural: NaturalPrice | null,
): string {
  const bought = formatAmount(amount);
  if (
    amount.unit !== "each" ||
    natural === null ||
    natural.unit === "each" ||
    natural.price <= 0
  )
    return bought;
  // Division leaves noise in the last digits of a size that was stated exactly.
  const size = Number((rate / natural.price).toPrecision(6));
  const pack = formatAmount({ value: size, unit: natural.unit });
  return `${bought} · ${pack}${amount.value === 1 ? "" : " each"}`;
}

/**
 * Every price behind the Product's Unit price, newest first, closed by the
 * average the page header shows. One engine batch answers both, so a row, its
 * unit and the average cannot disagree.
 */
export async function productPricesReport(
  db: Database,
  productId: ProductId,
): Promise<EntityReportOut["blocks"]> {
  const [observationsById, read] = await Promise.all([
    loadProductPriceObservations(db, [productId]),
    productScaffold.getByIds(db, [productId], Object.keys(priceInputs.shape)),
  ]);
  const observations = observationsById.get(productId) ?? [];
  const [record] = read.data;
  if (record === undefined) return [];
  const { pricing, category, ...product } = priceInputs.parse(record);
  const conversions = {
    ...product,
    // Only the observation itself may price its row.
    unitMappings: product.unitMappings.filter(
      (mapping) => !isMoneyMapping(mapping),
    ),
    price: null,
    measuredPrices: [],
  };
  const [header, ...rows] = getProductDisplays([
    {
      ...product,
      price: pricing.effectivePrice,
      measuredPrices: pricing.measuredPrices ?? [],
      averagePrices: summarizeAveragePriceGroups(observations),
    },
    ...observations.map((observation) => ({
      ...conversions,
      averagePrices: summarizeAveragePriceGroups([observation]),
    })),
  ]).map((display) => display.unitPrice.natural);

  const priced = observations.map((observation, index) => {
    const natural = rows[index] ?? null;
    return {
      observation,
      natural,
      comparable: natural !== null && natural.unit === header?.unit,
    };
  });
  // The average reads an estimate only when nothing real answers in its unit.
  const estimatesCount = !priced.some(
    ({ comparable, observation }) => comparable && !observation.estimated,
  );
  const isAveraged = ({ comparable, observation }: (typeof priced)[number]) =>
    comparable && (estimatesCount || !observation.estimated);
  const averaged = priced.filter(isAveraged).length;

  const table: ReportBlock = {
    kind: "table",
    columns: ["Seller", "Date", "Type", "Price", "For", "Unit price"],
    rows: priced.map((row) => {
      const { observation, natural, comparable } = row;
      const unitPrice = formatPerUnitPrice(
        comparable && natural
          ? natural
          : {
              price: observation.price / observation.amount.value,
              unit: observation.amount.unit,
            },
      );
      return {
        id: observation.id,
        ref: recordRef(observation),
        ...(observation.collapsed && {
          related: observation.collapsed.map((folded) => ({
            label: foldedText(folded),
            ref: recordRef(folded),
          })),
        }),
        cells: [
          observation.seller ?? "No seller",
          observation.date === null ? "—" : formatPlainDate(observation.date),
          typeText(observation),
          formatCurrency(observation.price),
          forText(observation, natural),
          isAveraged(row) ? unitPrice : `${unitPrice} · not averaged`,
        ],
      };
    }),
    ...(header &&
      averaged > 1 && {
        footer: {
          label: `Average of ${averaged}`,
          value: formatPerUnitPrice(header),
        },
      }),
    empty: isServiceProductCategory(category)
      ? "Not used for services."
      : "None yet.",
    holdsRows: true,
  };
  return [table];
}
