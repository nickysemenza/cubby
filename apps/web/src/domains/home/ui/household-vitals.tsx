import { countLabel } from "@cubby/schemas/values/pluralize";
import { Link } from "@tanstack/react-router";
import { Fragment, type ReactNode } from "react";

import { formatCalendarDay } from "~/lib/date-format";

import { type PulseData, useHouseholdPulse } from "./household-pulse";

const ago = (days: number) => (days === 0 ? "today" : `${days}d ago`);

const link =
  "rounded-sm whitespace-nowrap outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring max-md:inline-flex max-md:min-h-11 max-md:items-center";

/** Each vital as plain words, linking to the list it summarises. */
function vitalsOf(
  vitals: PulseData["vitals"],
): { key: string; node: ReactNode }[] {
  const items: { key: string; node: ReactNode }[] = [];
  if (vitals.pantryRecountAgeDays !== null)
    items.push({
      key: "pantry",
      node: (
        <Link to="/inventory" className={link}>
          Inventory recounted {ago(vitals.pantryRecountAgeDays)}
        </Link>
      ),
    });
  if (vitals.recipesMissingNutritionCount > 0)
    items.push({
      key: "nutrition",
      node: (
        <Link to="/recipes" className={link}>
          {countLabel(vitals.recipesMissingNutritionCount, "recipe", {
            formatted: true,
          })}{" "}
          missing nutrition
        </Link>
      ),
    });
  if (vitals.gardenLogAgeDays !== null)
    items.push({
      key: "garden",
      node: (
        <Link to="/garden/log" className={link}>
          Garden logged {ago(vitals.gardenLogAgeDays)}
        </Link>
      ),
    });
  if (vitals.overdueMaintenanceTasksCount > 0)
    items.push({
      key: "maintenance",
      node: (
        <Link
          to="/tasks"
          search={{ view: "maintenance" }}
          className={`${link} text-urgency`}
        >
          {countLabel(vitals.overdueMaintenanceTasksCount, "maintenance task", {
            formatted: true,
          })}{" "}
          due
        </Link>
      ),
    });
  if (vitals.moneyImportedThroughDate)
    items.push({
      key: "money",
      node: (
        <Link to="/transaction-imports" className={link}>
          Money imported through{" "}
          {formatCalendarDay(vitals.moneyImportedThroughDate, "monthDay")}
        </Link>
      ),
    });
  return items;
}

/**
 * One flat hairline row of household upkeep: how long since the pantry was
 * recounted and the garden logged, recipes missing nutrition, maintenance
 * due and how far money is imported. Ages, never accuracy scores. Overdue
 * maintenance is the one vital in urgency ink.
 */
export function HouseholdVitals() {
  const pulse = useHouseholdPulse();
  const vitals = pulse.data?.data?.vitals;
  const items = vitals ? vitalsOf(vitals) : [];
  if (items.length === 0) return null;
  return (
    <nav
      aria-label="Household vitals"
      className="flex flex-wrap items-center gap-y-1 border-b border-hairline-soft pb-1.5 text-xs text-muted-foreground max-md:border-t max-md:pt-1.5"
    >
      {items.map((item, index) => (
        <Fragment key={item.key}>
          {index > 0 ? (
            <span aria-hidden className="px-1.5 text-hairline-strong">
              ·
            </span>
          ) : null}
          {item.node}
        </Fragment>
      ))}
    </nav>
  );
}
