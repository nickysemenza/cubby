import { product_pairFamily } from "~/server/domains/product/repo/match/product-pair-family";
import { transferPairSuggestions as transfer_pairFamily } from "~/server/domains/transaction-import/repo/transfer-pair-suggestions";
import { fieldFamily } from "~/server/generic/suggestions/repo/field-family";
export const suggestionFamilies = {
  field: fieldFamily,
  transfer_pair: transfer_pairFamily,
  product_pair: product_pairFamily,
};
