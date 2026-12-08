import type { WAmount } from "@cubby/recipebridge";
import type { Amount } from "@cubby/schemas/codec";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import type { ReadonlyDeep } from "type-fest";

import { convertAmountToPrice } from "~/lib/recipe-costing";
import { renderValueOrError } from "~/lib/result";
import { wasm } from "~/lib/wasm";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { NoneValue } from "~/ui/primitives/none-value";

type FormatAmountRequest = Pick<WAmount, "value" | "unit"> & {
  upper_value?: number;
};

/**
 * Helper function for displaying amount and price
 */
export const showAmountAndPrice = (
  amount: Amount,
  mappings: UnitMapping[] | undefined,
) => {
  if (mappings === undefined) {
    return "loading";
  }

  // If no unit mappings exist, show amount only without attempting price conversion
  // This is expected for misc items and shouldn't show as an error
  if (mappings.length === 0) {
    return (
      <div className="flex flex-col">
        <NoneValue />
        <div>{tryFormatAmount(amount)}</div>
      </div>
    );
  }

  const price = convertAmountToPrice(amount, mappings);
  return (
    <div className="flex flex-col">
      <div>{renderValueOrError(price, (p) => tryFormatAmount(p))}</div>
      <div>{tryFormatAmount(amount)}</div>
    </div>
  );
};

/**
 * Same as {@link tryFormatAmount}, but ladders the base units the availability
 * engine reconciles in into what you'd read at a shop — "1360 g" becomes
 * "3 lb". Shopping-list surfaces only, and there only for the shortfall;
 * everywhere else should keep showing the unit the data is actually in.
 */
export const tryFormatAmountShopper = (
  amount: ReadonlyDeep<{
    value: number;
    unit: string;
    upper_value?: number;
    upperValue?: number;
  }>,
): string => {
  try {
    const upper = amount.upper_value ?? amount.upperValue;
    const request: FormatAmountRequest = {
      value: amount.value,
      unit: amount.unit,
    };
    if (upper != null) request.upper_value = upper;
    return wasm.format_amount_shopper(request);
  } catch (error) {
    return `Error formatting amount: ${error}`;
  }
};

/**
 * Safely formats a measure, returning error string on failure.
 * Native renders the same text through `cubby-ffi`'s `format_amount`.
 */
export const tryFormatAmount = (
  // Accepts both the engine's WAmount (snake `upper_value`) and the persisted
  // Amount (camel `upperValue`) so the written-amount cell and the resolved
  // cost/weight cells both render ranges ("2 - 3 cup").
  amount: ReadonlyDeep<{
    value: number;
    unit: string;
    upper_value?: number;
    upperValue?: number;
  }>,
): string => {
  try {
    const upper = amount.upper_value ?? amount.upperValue;
    const request: FormatAmountRequest = {
      value: amount.value,
      unit: amount.unit,
    };
    if (upper != null) request.upper_value = upper;
    // Rust owns the shared display rules (a visible "each", a bare count as a
    // plain number), pinned by the `amount` golden vectors.
    return wasm.format_amount_labeled(request);
  } catch (error) {
    return `Error formatting amount: ${error}`;
  }
};

/** Format a parsed ingredient's amounts (e.g. "1.333 cup, 173 g"), joined. */
export const formatAmounts = (
  amounts: ReadonlyDeep<WAmount[]>,
  sep = ", ",
): string => amounts.map(tryFormatAmount).join(sep);

/**
 * Helper function for rendering a hoverable unit icon with tooltip
 */
export const getHoverableMeasureUnitIcon = (x: string) => {
  const valid = wasm.is_valid_unit(x, []);
  return (
    <LazyTooltip
      content={() => <p>{wasm.amount_kind({ unit: x, value: 1 })}</p>}
    >
      <button
        type="button"
        aria-label={valid ? `Known unit: ${x}` : `Unknown unit: ${x}`}
        className="inline-flex size-6 items-center justify-center rounded-control outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {valid ? (
          <CheckIcon aria-hidden="true" className="size-4 text-positive" />
        ) : (
          <XIcon aria-hidden="true" className="size-4 text-destructive" />
        )}
      </button>
    </LazyTooltip>
  );
};
