import type { Amount } from "@cubby/schemas/codec";

import { wasm } from "~/server/wasm";

/**
 * Proposes `1 each = <size>` only when a title is unambiguous. False positives
 * understate unit price, so pack/count ambiguity is deliberately refused. Both
 * title parsing and the SQL prefilter alternation live in Rust (`title_size.rs`).
 */
export type TitleSizeProposal = {
  amount: Amount;
  token: string;
};

/** Regex source for the SQL prefilter; it is a strict superset of title matching. */
export const sizeUnitAlternation = (): string => wasm.size_unit_alternation();

/** Returns null for ambiguity or invalid arbitrary catalog text; never throws. */
export const proposeSizeFromTitle = (
  name: string,
): TitleSizeProposal | null => {
  const proposal = wasm.propose_size_from_title(name);
  if (!proposal) return null;
  return {
    amount: { value: proposal.amount.value, unit: proposal.amount.unit },
    token: proposal.token,
  };
};

/** Batch sibling for scanning many product titles in one WASM crossing. */
export const proposeSizesFromTitles = (
  names: readonly string[],
): Array<TitleSizeProposal | null> =>
  wasm.propose_sizes_from_titles([...names]).map((proposal) =>
    proposal
      ? {
          amount: { value: proposal.amount.value, unit: proposal.amount.unit },
          token: proposal.token,
        }
      : null,
  );
