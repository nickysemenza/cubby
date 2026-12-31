import type {
  EntityReportOut,
  ReportBlock,
} from "@cubby/schemas/entity-report";
import { priceShortcode, type ProductId } from "@cubby/schemas/identifiers";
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
  category: true,
});

type NaturalPrice = { price: number; unit: string };
type Observed = Pick<ProductPriceObservation, "source" | "estimated">;

const typeText = ({ source, estimated }: Observed): string => {
  if (source === "kit") return "From a kit";
  if (source === "expense") return "Paid";
  return estimated ? "Estimate" : "Seen";
};

/** What a folded record adds to the row that speaks for it. */
const foldedText = (folded: Observed): string => {
  if (folded.source === "kit") return "also from a kit";
  if (folded.source === "expense") return "also paid";
  return folded.estimated ? "also estimated" : "also seen";
};

const recordRef = ({
  source,
  id,
}: Pick<ProductPriceObservation, "source" | "id">) => ({
  entity: source === "price" ? ("price" as const) : ("expense" as const),
  id,
});

type SavedPriceObservation = Pick<
  ProductPriceObservation,
  "id" | "source" | "estimated" | "price" | "amount"
>;

/** Every saved Price a row speaks for (itself and any folded ones), labelled to tell them apart. */
function savedPricesFor(observation: ProductPriceObservation) {
  const entries = [observation, ...(observation.collapsed ?? [])].filter(
    (entry): entry is SavedPriceObservation => entry.source === "price",
  );
  if (entries.length === 0) return [];
  const baseLabels = entries.map(
    (entry) =>
      `${entry.estimated ? "Estimate" : "Seen"} · ${formatCurrency(entry.price)} for ${formatAmount(entry.amount)}`,
  );
  const counts = new Map<string, number>();
  for (const label of baseLabels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return entries.map((entry, index) => {
    const base = baseLabels[index]!;
    const id = priceShortcode.parse(entry.id);
    return {
      id,
      label: (counts.get(base) ?? 0) > 1 ? `${base} · ${id}` : base,
      estimated: entry.estimated,
    };
  });
}

/** One pack's size in the page's unit, when what the price bought is a count. */
function packText(
  { amount, rate }: ProductPriceObservation,
  natural: NaturalPrice | null,
): string | null {
  if (
    amount.unit !== "each" ||
    natural === null ||
    natural.unit === "each" ||
    natural.price <= 0
  )
    return null;
  // Division leaves noise in the last digits of a size that was stated exactly.
  const size = Number((rate / natural.price).toPrecision(6));
  const pack = formatAmount({ value: size, unit: natural.unit });
  return amount.value === 1 ? pack : `${pack} each`;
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
    loadProductPriceObservations(db, [productId], {
      includeServiceSavedPrices: true,
    }),
    productScaffold.getByIds(db, [productId], Object.keys(priceInputs.shape)),
  ]);
  const observations = observationsById.get(productId) ?? [];
  const [record] = read.data;
  if (record === undefined) return [];
  const { category, ...product } = priceInputs.parse(record);
  const service = isServiceProductCategory(category);
  const conversions = {
    ...product,
    // Only the observation itself may price its row.
    unitMappings: product.unitMappings.filter(
      (mapping) => !isMoneyMapping(mapping),
    ),
    price: null,
    measuredPrices: [],
  };
  const [headerDisplay, ...rowDisplays] = service
    ? [null]
    : getProductDisplays([
        {
          ...product,
          price: null,
          measuredPrices: [],
          averagePrices: summarizeAveragePriceGroups(observations),
        },
        ...observations.map((observation) => ({
          ...conversions,
          averagePrices: summarizeAveragePriceGroups([observation]),
        })),
      ]);
  const header = headerDisplay?.unitPrice.natural ?? null;
  const averagedInfo = headerDisplay?.averaged ?? null;
  const contributingGroups = new Set(
    (averagedInfo?.groups ?? []).map(
      (group) => `${group.unit}\0${group.estimated ? "1" : "0"}`,
    ),
  );
  const isAveraged = (observation: ProductPriceObservation) =>
    !service &&
    contributingGroups.has(
      `${observation.normalizedUnit}\0${observation.estimated ? "1" : "0"}`,
    );
  const averagedCount = service ? 0 : (averagedInfo?.count ?? 0);

  const priced = observations.map((observation, index) => {
    const natural = service
      ? null
      : (rowDisplays[index]?.unitPrice.natural ?? null);
    return {
      observation,
      natural,
      comparable: !service && natural !== null && natural.unit === header?.unit,
    };
  });

  const table: ReportBlock = {
    kind: "table",
    columns: service
      ? ["Seller", "Date", "Type", "Price", "For"]
      : ["Seller", "Date", "Type", "Price", "For", "Unit price"],
    rows: priced.map((row) => {
      const { observation, natural, comparable } = row;
      const date =
        observation.date === null ? null : formatPlainDate(observation.date);
      const folded = observation.collapsed ?? [];
      const type = [
        typeText(observation),
        ...new Set(folded.map(foldedText)),
      ].join(", ");
      const bought = formatAmount(observation.amount);
      const priceText = formatCurrency(observation.price, 2, {
        fixedCents: true,
      });
      const savedPrices = savedPricesFor(observation);
      const rowDate =
        observation.date === null
          ? undefined
          : { column: 1, day: observation.date };
      const basePresentation = {
        "0": {
          kind: "records" as const,
          records:
            observation.seller !== null && observation.sellerShortcode !== null
              ? [
                  {
                    label: observation.seller,
                    ref: {
                      entity: "vendor",
                      id: observation.sellerShortcode,
                    },
                  },
                ]
              : [],
        },
        "2": {
          kind: "records" as const,
          records: [observation, ...folded].map((record) => ({
            label: typeText(record),
            ref: recordRef(record),
          })),
        },
        "3": { kind: "figure" as const },
      };

      if (service) {
        return {
          id: observation.id,
          ref: recordRef(observation),
          cells: [
            observation.seller ?? "No seller",
            date ?? "—",
            type,
            priceText,
            bought,
          ],
          presentation: basePresentation,
          compact: {
            value: priceText,
            detail: [...(date ? [date] : []), type, `for ${bought}`],
          },
          ...(rowDate ? { date: rowDate } : {}),
          ...(savedPrices.length > 0 ? { savedPrices } : {}),
        };
      }

      const unitPrice = formatPerUnitPrice(
        comparable && natural
          ? natural
          : {
              price: observation.price / observation.amount.value,
              unit: observation.amount.unit,
            },
      );
      const averagedRow = isAveraged(observation);
      const averagedNote = averagedRow ? [] : ["not averaged"];
      const pack = packText(observation, natural);
      return {
        id: observation.id,
        ref: recordRef(observation),
        cells: [
          observation.seller ?? "No seller",
          date ?? "—",
          type,
          priceText,
          [bought, ...(pack ? [pack] : [])].join(" · "),
          [unitPrice, ...averagedNote].join(" · "),
        ],
        presentation: {
          ...basePresentation,
          "5": { kind: "figure" },
        },
        compact: {
          value: unitPrice,
          detail: [
            ...(date ? [date] : []),
            type,
            `${formatCurrency(observation.price)} for ${bought}${pack ? ` (${pack})` : ""}`,
            ...averagedNote,
          ],
        },
        ...(rowDate ? { date: rowDate } : {}),
        ...(!averagedRow ? { muted: true } : {}),
        ...(savedPrices.length > 0 ? { savedPrices } : {}),
      };
    }),
    ...(!service &&
      header &&
      averagedCount > 1 && {
        footer: {
          label: `Average of ${averagedCount}`,
          value: formatPerUnitPrice(header),
        },
      }),
    empty: "None yet.",
    holdsRows: true,
  };
  return [table];
}
