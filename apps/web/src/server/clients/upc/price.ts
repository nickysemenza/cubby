import { UPC_OFFER_TITLE_LIMIT } from "~/server/ai/policy/prompts/semantic-decisions";

import type { UPCitemdbOffer } from "./types";

type OfferComparability = "comparable" | "incomparable" | "unknown";

export type DecideOfferComparability = (input: {
  itemTitle: string;
  offerTitle: string;
}) => Promise<OfferComparability>;

const MAX_COMPARABLE_OFFERS = 20;

/** Median USD price of offers the decision model confirms match the UPC package. */
export async function extractBestPrice(
  offers: readonly UPCitemdbOffer[],
  itemTitle: string,
  decideComparability: DecideOfferComparability,
  itemCurrency?: string,
): Promise<number | null> {
  const defaultCurrency = itemCurrency?.trim().toUpperCase() || "USD";
  const validOffers = offers.filter(
    (offer) =>
      (offer.currency?.trim().toUpperCase() || defaultCurrency) === "USD" &&
      Number.isFinite(offer.price) &&
      offer.price > 0,
  );
  if (
    itemTitle.length > UPC_OFFER_TITLE_LIMIT ||
    validOffers.length > MAX_COMPARABLE_OFFERS ||
    validOffers.some((offer) => offer.title.length > UPC_OFFER_TITLE_LIMIT)
  ) {
    return null;
  }
  const judgments = await Promise.all(
    validOffers.map(async (offer) => ({
      price: offer.price,
      relation: await decideComparability({
        itemTitle,
        offerTitle: offer.title,
      }),
    })),
  );
  const prices = judgments
    .filter(({ relation }) => relation === "comparable")
    .map(({ price }) => price)
    .sort((a, b) => a - b);
  if (prices.length === 0) return null;
  const mid = Math.floor(prices.length / 2);
  return prices.length % 2 === 1
    ? prices[mid]!
    : (prices[mid - 1]! + prices[mid]!) / 2;
}
