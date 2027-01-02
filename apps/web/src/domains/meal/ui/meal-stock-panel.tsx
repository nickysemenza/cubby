import type { StockRange } from "@cubby/schemas/availability";
import type { MealShortcode } from "@cubby/schemas/identifiers";
import type { MealStockItem, MealStockOut } from "@cubby/schemas/meal";
import { useQuery } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  type UnitSystemPreference,
  useUnitSystemPreference,
} from "~/lib/quantity-presentation";
import { UnitSystemSwitch } from "~/ui/data-ink/quantity-display";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { stockRangeText } from "./meal-format";
import { ShoppingOmissionNote } from "./shopping-omission-note";

const openSections = [
  { status: "missing", title: "Missing for this meal" },
  { status: "unknown", title: "Check stock" },
  { status: "staple", title: "Assumed on hand" },
] as const;

function StockRows({
  items,
  preference,
  date,
}: {
  items: MealStockItem[];
  preference: UnitSystemPreference;
  date: string;
}) {
  return (
    <ul className="m-0 list-none divide-y divide-border p-0">
      {items.map((item) => {
        const amount = (range: StockRange | null) =>
          range ? stockRangeText(range, item, preference) : "Unknown";
        const missing = item.missing;
        const status = {
          missing:
            missing?.least === 0
              ? `Up to ${amount({ least: missing.most, most: missing.most })} missing`
              : `${amount(missing)} missing`,
          unknown: "Stock unknown",
          staple: "Assumed staple",
          covered: "Covered",
        }[item.status];
        return (
          <li key={item.key} className="space-y-2 py-2.5">
            <Row align="baseline" justify="between" gap="sm" wrap>
              <span className="font-medium">{item.name}</span>
              <span
                className={
                  item.status === "missing"
                    ? "font-medium text-warning-ink"
                    : "text-muted-foreground"
                }
              >
                {status}
              </span>
            </Row>
            <dl className="m-0 grid grid-cols-3 gap-2 text-xs">
              {[
                { label: "Need", value: amount(item.need) },
                {
                  label: "Have for this meal",
                  value:
                    item.status === "staple"
                      ? "Assumed"
                      : amount(item.available),
                },
                { label: "Missing", value: amount(missing) },
              ].map(({ label, value }) => (
                <div key={label}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="m-0 tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            {item.earlierMeals.length > 0 && (
              <ul
                aria-label="Earlier meals using this stock"
                className="m-0 list-none space-y-1 p-0 text-xs text-muted-foreground"
              >
                {item.earlierMeals.map((earlier) => (
                  <li
                    key={earlier.mealId}
                    className="flex flex-wrap items-center gap-x-1.5"
                  >
                    <EntityRefLink
                      entity="meal"
                      id={earlier.mealId}
                      name={earlier.mealName}
                      bare
                    />
                    <span>
                      {earlier.date === date
                        ? ""
                        : `${formatCalendarDay(earlier.date, "monthDay")} · `}
                      Takes {amount(earlier.used)} first
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function MealStockList({
  stock,
  preference,
}: {
  stock: MealStockOut;
  preference: UnitSystemPreference;
}) {
  const covered = stock.items.filter((item) => item.status === "covered");
  return (
    <Stack gap="md">
      <ShoppingOmissionNote unexpanded={stock.unexpanded} omittedMeals={[]} />
      {stock.items.length === 0 ? (
        <EmptyState size="inline">
          No ingredient stock for this meal.
        </EmptyState>
      ) : (
        <>
          {stock.toBuy === 0 && (
            <p className="m-0 text-sm text-muted-foreground">
              No confirmed shortages.
            </p>
          )}
          {openSections.map(({ status, title }) => {
            const items = stock.items.filter((item) => item.status === status);
            if (!items.length) return null;
            return (
              <section
                key={status}
                aria-label={title}
                className="border-t border-border pt-2"
              >
                <h4 className="m-0 text-xs font-medium text-muted-foreground">
                  {title}
                </h4>
                <StockRows
                  items={items}
                  preference={preference}
                  date={stock.date}
                />
              </section>
            );
          })}
          {covered.length > 0 && (
            <Disclosure
              summary="Covered"
              meta={formatCount(covered.length)}
              keepFolded
            >
              <StockRows
                items={covered}
                preference={preference}
                date={stock.date}
              />
            </Disclosure>
          )}
        </>
      )}
    </Stack>
  );
}

export function MealStockPanel({
  mealId,
  mealName,
}: {
  mealId: MealShortcode;
  mealName: string;
}) {
  const [preference, setPreference] = useUnitSystemPreference();
  const query = useQuery(meal.getStock.queryOptions({ mealId }));
  return (
    <Stack gap="sm">
      <Row align="center" justify="between" gap="sm" wrap>
        <div>
          <h3 className="m-0 text-base font-medium">Stock for {mealName}</h3>
          {query.data && (
            <p className="m-0 text-sm text-muted-foreground tabular-nums">
              {formatCount(query.data.toBuy)} to buy
            </p>
          )}
        </div>
        <UnitSystemSwitch value={preference} onValueChange={setPreference} />
      </Row>
      {query.error && (
        <InlineLoadFailure
          title="stock for this meal"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      )}
      {query.isPending && <LoadingLine label="Checking stock…" />}
      {query.data && (
        <MealStockList stock={query.data} preference={preference} />
      )}
    </Stack>
  );
}
