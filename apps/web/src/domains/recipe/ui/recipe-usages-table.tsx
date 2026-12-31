import type { RecipeUsage } from "@cubby/schemas/recipe";
import { cn } from "cn";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { HeldRows } from "~/entity/entity-detail/page/held-rows";
import { overviewRows } from "~/entity/entity-detail/plan/plan-detail-page";
import {
  entityDisplayImageKey,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { formatDateSpan } from "~/lib/date-span";
import {
  computeParseDrift,
  hasDrift,
  type ParseDrift,
  trackedItemName,
} from "~/lib/parse-drift";
import { wasm } from "~/lib/wasm";
import { CountedSearch } from "~/ui/forms/search-field";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { formatAmounts } from "~/ui/primitives/format-amount";

import { ParseSuggestion } from "./parse-drift-indicator";

export type UsageRow = RecipeUsage & {
  // Re-parsing the stored raw line with the *current* parser, compared field-by-field
  // against what's persisted. Non-null fields are stale and would change on re-parse.
  drift: ParseDrift;
};

const WITH_LINES = "@xl:grid-cols-[minmax(0,4fr)_minmax(0,2fr)_minmax(0,4fr)]";
const WITHOUT_LINES = "@xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]";

/** One entry per source line, including repeated uses in different sections. */
export function RecipeUsagesTable({
  usages,
  ingredientName,
  aliases,
  onReparse,
  recipeLimit = null,
}: {
  usages: RecipeUsage[];
  ingredientName: string;
  aliases?: string[];
  /**
   * Offers a per-usage "Re-parse" on a drifted line, applying its fresh parse.
   * Omitted, drift stays read-only.
   */
  onReparse?: (usage: UsageRow) => Promise<void>;
  /** Recipes to list, without search; null lists every one. */
  recipeLimit?: number | null;
}) {
  const [search, setSearch] = useState("");
  const [reparsingId, setReparsingId] = useState<string | null>(null);
  const rows = useMemo<UsageRow[]>(() => {
    const knownNames = [ingredientName, ...(aliases ?? [])];
    // One batch WASM call for the whole table instead of one per row — output
    // order matches input (parse_ingredient_lines contract), so indexing by
    // position below is safe. Rows without a rawLine feed "" through the
    // batch call too (harmless — the result is only read when rawLine is
    // truthy) rather than reshuffling indices for a sparse subset.
    const parsedLines = wasm.parse_ingredient_lines(
      usages.map((usage) => usage.rawLine ?? ""),
    );
    return usages
      .map((usage, i) => {
        let drift: ParseDrift = { name: null, amounts: null, modifier: null };
        if (usage.rawLine) {
          const fresh = parsedLines[i]!;
          drift = computeParseDrift(
            {
              knownNames,
              amounts: usage.amounts,
              modifier: usage.modifier ?? null,
            },
            {
              name: trackedItemName(fresh, knownNames),
              amounts: fresh.effective_amounts,
              modifier: fresh.modifier,
            },
          );
        }
        return { ...usage, drift };
      })
      .sort(
        (a, b) =>
          (b.lastCookedAt ?? "").localeCompare(a.lastCookedAt ?? "") ||
          a.recipe.name.localeCompare(b.recipe.name) ||
          a.recipe.id.localeCompare(b.recipe.id) ||
          (a.sectionName ?? "").localeCompare(b.sectionName ?? ""),
      );
  }, [usages, ingredientName, aliases]);
  const recipeIds = useMemo(
    () => [...new Set(rows.map((row) => row.recipe.id))],
    [rows],
  );
  const drawn = overviewRows(recipeLimit, recipeIds.length);
  const visible = useMemo(() => {
    if (recipeLimit !== null) {
      const shown = new Set(recipeIds.slice(0, drawn ?? undefined));
      return rows.filter((row) => shown.has(row.recipe.id));
    }
    const query = search.trim().toLocaleLowerCase();
    return query
      ? rows.filter((row) =>
          [row.recipe.name, row.sectionName, row.rawLine].some((text) =>
            text?.toLocaleLowerCase().includes(query),
          ),
        )
      : rows;
  }, [drawn, recipeIds, recipeLimit, search, rows]);
  const imageRefs = useMemo(
    () =>
      visible.map((row) => ({
        entityKind: "recipe" as const,
        entityId: row.recipe.id,
      })),
    [visible],
  );
  const displayImages = useEntityDisplayImages(imageRefs);

  const hasLines = rows.some((row) => row.rawLine);

  if (rows.length === 0)
    return <EmptyState size="inline">Not used in any recipes yet.</EmptyState>;

  return (
    <div className="@container min-w-0 text-sm">
      {recipeLimit === null ? (
        <CountedSearch
          label="Search recipes and lines"
          value={search}
          onChange={setSearch}
          shown={new Set(visible.map((row) => row.recipe.id)).size}
          total={recipeIds.length}
        />
      ) : null}
      {visible.length === 0 && (
        <EmptyState size="inline">No matching recipes.</EmptyState>
      )}
      <div
        aria-hidden="true"
        className={cn(
          "hidden h-(--table-header-height) items-center gap-4 border-b border-border px-2 text-xs font-medium text-muted-foreground @xl:grid",
          hasLines ? WITH_LINES : WITHOUT_LINES,
        )}
      >
        <span>Recipe</span>
        <span>Saved amount</span>
        {hasLines ? <span>Original line</span> : null}
      </div>
      <ul className="divide-y divide-border/60 border-b border-border/60">
        {visible.map((row) => {
          const amount = formatAmounts(row.amounts);
          return (
            <li
              key={row.id}
              className="space-y-2 px-2 py-2 [overflow-wrap:anywhere] transition-colors hover:bg-muted/40"
            >
              <div
                className={cn(
                  "grid grid-cols-[minmax(0,1fr)_minmax(0,35%)] items-start gap-x-4 gap-y-1",
                  hasLines ? WITH_LINES : WITHOUT_LINES,
                )}
              >
                <div className="min-w-0">
                  <EntityRefLink
                    displayImage={
                      displayImages[
                        entityDisplayImageKey({
                          entityKind: "recipe",
                          entityId: row.recipe.id,
                        })
                      ] ?? null
                    }
                    entity="recipe"
                    data={row.recipe}
                  />
                  {row.lastCookedAt && (
                    <div className="text-xs text-muted-foreground tabular-nums">
                      Cooked {formatDateSpan(row.lastCookedAt, null)}
                    </div>
                  )}
                  {row.sectionName && (
                    <div className="mt-1 text-xs text-muted-foreground">
                      {row.sectionName}
                    </div>
                  )}
                </div>
                <div className="tabular-nums">
                  <span className="sr-only">Saved amount: </span>
                  {amount || (
                    <span className="text-warning">No parsed amount</span>
                  )}
                  {row.modifier && (
                    <div className="text-xs text-muted-foreground">
                      {row.modifier}
                    </div>
                  )}
                </div>
                {row.rawLine ? (
                  <div className="col-span-full text-xs text-muted-foreground @xl:col-auto">
                    <span className="@xl:sr-only">Original line: </span>
                    {row.rawLine}
                  </div>
                ) : null}
              </div>
              {hasDrift(row.drift) && (
                <ParseSuggestion
                  drift={row.drift}
                  name={ingredientName}
                  amount={amount}
                  modifier={row.modifier}
                >
                  {onReparse && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={reparsingId !== null}
                      onClick={() => {
                        setReparsingId(row.id);
                        void onReparse(row)
                          .catch((error: unknown) =>
                            toast.error(
                              error instanceof Error
                                ? error.message
                                : "Couldn’t update recipe line",
                            ),
                          )
                          .finally(() => setReparsingId(null));
                      }}
                    >
                      {reparsingId === row.id
                        ? "Updating…"
                        : "Update recipe line"}
                    </Button>
                  )}
                </ParseSuggestion>
              )}
            </li>
          );
        })}
      </ul>
      {drawn === null ? null : (
        <HeldRows drawn={drawn} total={recipeIds.length} />
      )}
    </div>
  );
}
