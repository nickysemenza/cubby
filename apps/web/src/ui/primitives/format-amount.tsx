import type { WAmount } from "@cubby/recipebridge";
import type { Amount } from "@cubby/schemas/codec";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import type { ReadonlyDeep } from "type-fest";

import { tryFormatAmount } from "~/lib/quantity-presentation-core";
import { convertAmountToPrice } from "~/lib/recipe-costing";
import { renderValueOrError } from "~/lib/result";
import { wasm } from "~/lib/wasm";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { NoneValue } from "~/ui/primitives/none-value";

export { tryFormatAmount };

export const showAmountAndPrice = (
  amount: Amount,
  mappings: UnitMapping[] | undefined,
) => {
  if (mappings === undefined) {
    return SHARED_COPY.loading.label;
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
      <div>{renderValueOrError(price, tryFormatAmount)}</div>
      <div>{tryFormatAmount(amount)}</div>
    </div>
  );
};

/** Format a parsed ingredient's amounts (e.g. "1.333 cup, 173 g"), joined. */
export const formatAmounts = (
  amounts: ReadonlyDeep<WAmount[]>,
  sep = ", ",
): string => amounts.map(tryFormatAmount).join(sep);

export const getHoverableMeasureUnitIcon = (x: string) => {
  const valid = wasm.is_valid_unit(x, []);
  return (
    <LazyTooltip
      content={() => <p>{wasm.amount_kind({ unit: x, value: 1 })}</p>}
    >
      <button
        type="button"
        aria-label={valid ? `Known unit: ${x}` : `Unknown unit: ${x}`}
        className="relative inline-flex size-6 items-center justify-center rounded-control outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
      >
        {valid ? (
          <CheckIcon aria-hidden="true" className="size-4 text-positive" />
        ) : (
          <CloseIcon aria-hidden="true" className="size-4 text-destructive" />
        )}
      </button>
    </LazyTooltip>
  );
};
