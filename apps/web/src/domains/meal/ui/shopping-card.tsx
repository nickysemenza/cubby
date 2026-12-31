import { needRowLabel } from "@cubby/schemas/availability";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { hasAllocatedPantryStock } from "~/lib/meal-shopping-rules";
import type { UnitSystemPreference } from "~/lib/quantity-presentation";
import { DualCostCell } from "~/ui/data-ink/dual-cost-display";
import {
  PackageBuyDisplay,
  QuantityDisplay,
} from "~/ui/data-ink/quantity-display";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { haveText, needText, shortClass, shortText } from "./meal-format";
import { StockByMeal } from "./shopping-allocation";
import { isOptionalPurchase, type ShoppingRow } from "./shopping-model";

/** Mobile check-off card — big tap target, package-aware Buy + multi-unit Need. */
export function ShoppingCard({
  row,
  excluded,
  preference = "auto",
  onToggleCheck,
}: {
  row: ShoppingRow;
  excluded: ReadonlySet<string>;
  preference?: UnitSystemPreference;
  onToggleCheck: () => void;
}) {
  const { item, isChecked } = row;
  const hasBuyShortfall =
    item.membership === "buy" &&
    item.quantityIssues.length === 0 &&
    row.shortfall != null &&
    (item.shortfallUpper ?? row.shortfall) > 0;
  return (
    <div
      className={cn(
        "w-full border border-[var(--border)] p-3 text-left sm:p-4",
        isChecked && "bg-well/30",
      )}
    >
      <Row as="div" align="center" gap="sm">
        {item.membership === "buy" && (
          <Checkbox
            aria-label={`Check ${needRowLabel(item)}`}
            checked={isChecked}
            onCheckedChange={onToggleCheck}
            className="size-11 shrink-0"
          />
        )}
        <Stack gap="tight" className="min-w-0 flex-1">
          <span
            className={cn(
              "min-w-0 leading-snug font-medium break-words",
              isChecked && "text-muted-foreground line-through",
            )}
          >
            {item.ingredientId ? (
              <EntityRefLink
                entity="ingredient"
                id={item.ingredientId}
                name={needRowLabel(item)}
                bare
                className="min-h-11"
              />
            ) : (
              needRowLabel(item)
            )}
          </span>
          <span className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground tabular-nums">
            <span>
              Need{" "}
              {row.need != null && item.quantityIssues.length === 0 ? (
                <QuantityDisplay
                  value={row.need}
                  upperValue={item.needUpperValue}
                  basisUnit={item.basisUnit}
                  presentation={item.presentation}
                  preference={preference}
                  className="text-xs"
                />
              ) : (
                needText(row, preference)
              )}
            </span>
            {item.haveValue != null && item.haveValue > 0 ? (
              <span>· have {haveText(row, preference)}</span>
            ) : null}
            {item.estimatedCost != null || item.checkoutCost != null ? (
              <span>
                ·{" "}
                <DualCostCell
                  usedCost={item.estimatedCost}
                  checkoutCost={item.checkoutCost}
                  hasAllocatedStock={hasAllocatedPantryStock(item)}
                  emphasize="checkout"
                  className="text-xs"
                />
              </span>
            ) : null}
          </span>
        </Stack>
        <span
          className={cn(
            "max-w-[38%] shrink-0 text-right text-sm leading-snug font-medium whitespace-normal tabular-nums",
            shortClass(row),
            isChecked && "text-muted-foreground",
          )}
        >
          {hasBuyShortfall && row.shortfall != null ? (
            <PackageBuyDisplay
              shortfall={row.shortfall}
              shortfallUpper={item.shortfallUpper}
              optional={isOptionalPurchase(item)}
              basisUnit={item.basisUnit}
              presentation={item.presentation}
              preference={preference}
              className="text-sm"
            />
          ) : (
            shortText(row, preference)
          )}
        </span>
      </Row>
      {(item.stock?.length ?? 0) > 0 ? (
        <Disclosure summary="Stock by meal" keepFolded className="pt-1">
          <StockByMeal
            row={row}
            excluded={excluded}
            preference={preference}
            onToggleCheck={onToggleCheck}
          />
        </Disclosure>
      ) : null}
    </div>
  );
}
