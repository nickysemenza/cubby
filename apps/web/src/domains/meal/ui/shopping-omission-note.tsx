import type { ShoppingListOut, UnexpandedSubRecipe } from "@cubby/schemas/meal";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { blockReasonText } from "~/lib/sub-recipe-reason";
import { InfoIcon } from "~/ui/icons/info.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

/**
 * Honesty footnotes for the shopping list — two omissions, deliberately
 * different in tone because they differ in severity:
 *
 *   - **Unexpanded sub-recipes** are a fault: their ingredients are missing
 *     from a list that otherwise looks complete. Warning-toned, and it names
 *     the fix rather than just the fact, since every reason is correctable.
 *   - **Kind-omitted meals** are not a fault at all: you aren't shopping for a
 *     night you're eating out, and a leftovers night was already shopped for.
 *     Stated plainly so the range still reads as accounted-for, but it must
 *     not look like something went wrong.
 *
 * Both are data omissions rather than renderer ones, so every renderer shows
 * them. Same dotted-underline "here's what you're not seeing" idiom as
 * `TreePaginationNote`, with an escape hatch to the entity itself.
 */
export function ShoppingOmissionNote({
  unexpanded,
  omittedMeals,
}: {
  unexpanded: UnexpandedSubRecipe[];
  omittedMeals: ShoppingListOut["omittedMeals"];
}) {
  if (unexpanded.length === 0 && omittedMeals.length === 0) return null;

  // One entry per sub-recipe: the same dough planned in three meals is one
  // thing to fix, not three warnings.
  const byRecipe = new Map<string, UnexpandedSubRecipe>();
  for (const u of unexpanded)
    if (!byRecipe.has(u.recipeId)) byRecipe.set(u.recipeId, u);
  const unique = [...byRecipe.values()];

  return (
    <Stack gap="sm">
      {unique.length > 0 && (
        <Panel tone="warning" className="text-2xs">
          <Disclosure
            className="text-2xs"
            summary={
              <span className="inline-flex items-center gap-1.5 text-2xs font-medium text-warning-ink">
                <WarningIcon className="size-3 shrink-0" />
                {countLabel(unique.length, "sub-recipe")} couldn't be broken
                down — {unique.length === 1 ? "its" : "their"} ingredients
                aren't counted below.
              </span>
            }
          >
            <Stack gap="tight" className="pt-1">
              {unique.map((u) => (
                <Row
                  key={u.recipeId}
                  gap="xs"
                  wrap
                  className="text-muted-foreground"
                >
                  <EntityRefLink
                    entity="recipe"
                    id={u.recipeId}
                    name={u.name}
                    bare
                  />
                  <span>
                    {blockReasonText(u.reason)} · used by {u.parentRecipeName}
                  </span>
                </Row>
              ))}
            </Stack>
          </Disclosure>
        </Panel>
      )}

      {omittedMeals.length > 0 && (
        <div className="border border-[var(--border)] bg-well/30 px-2 py-1.5 text-2xs">
          <Disclosure
            className="text-2xs"
            summary={
              <span className="inline-flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                <InfoIcon className="size-3 shrink-0" />
                {countLabel(omittedMeals.length, "meal")} in this range{" "}
                {omittedMeals.length === 1 ? "isn't" : "aren't"} cooked, so
                nothing was added for{" "}
                {omittedMeals.length === 1 ? "it" : "them"}.
              </span>
            }
          >
            <Stack gap="tight" className="pt-1">
              {omittedMeals.map((m) => (
                <Row key={m.id} gap="xs" wrap className="text-muted-foreground">
                  <EntityRefLink
                    entity="meal"
                    id={m.id}
                    name={m.displayName}
                    bare
                  />
                  <span>
                    {formatCalendarDay(m.date, "weekdayMonthDay")} ·{" "}
                    {m.omission.label}
                  </span>
                </Row>
              ))}
            </Stack>
          </Disclosure>
        </div>
      )}
    </Stack>
  );
}
