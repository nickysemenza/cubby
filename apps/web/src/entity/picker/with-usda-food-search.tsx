import type { Confidence } from "@cubby/schemas/ai";
import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import type { DataType } from "@cubby/schemas/usda-food";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import { VerbButton } from "~/entity/actions/action-verb-ui";
import { flattenUniquePageItems } from "~/entity/hooks/infinite-page-utils";
import {
  AiProposalCard,
  AiProvenance,
} from "~/entity/suggestions/ai-proposal-card";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { usdaFood } from "~/integrations/tanstack-query/generated/domains/usdaFood.gen";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { parseUsdaFoodRef } from "~/ui/forms/parse-usda-food-ref";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Row } from "~/ui/surfaces/row";

import { UsdaFoodResultRow } from "../presentation/usda-food-result-row";
import { pickerQueryState } from "./entity-search-hooks";

interface UsdaFoodSearchFieldProps {
  /**
   * Seeds the search so candidates appear immediately (e.g. the ingredient or
   * product name). The user can still type to refine. We fall back to this until
   * the user types, because `Picker` resets its own input to "".
   * Also used as the ingredient name for the "Suggest with AI" action.
   */
  initialQuery?: string;
  label?: string;
  /** Called with the full enriched food when the user picks one. */
  onSelect: (food: UsdaFoodListRow) => void;
}

// Search scope → data types. "Generic" is the non-branded reference foods
// (Foundation / SR Legacy / Survey), which branded items otherwise out-rank;
// "All" leaves it to foodsOnly. Undefined ⇒ no dataTypes filter.
type SearchScope = "all" | "generic" | "branded";
const SCOPE_DATA_TYPES = {
  all: undefined,
  generic: ["foundation_food", "sr_legacy_food", "survey_fndds_food"],
  branded: ["branded_food"],
} satisfies Record<SearchScope, DataType[] | undefined>;
const SCOPES = [
  { value: "all", label: "All" },
  { value: "generic", label: "Generic" },
  { value: "branded", label: "Branded" },
] as const satisfies readonly (PickerOption & { value: SearchScope })[];

/**
 * Searches USDA foods by name and reports the picked food to the parent. Unlike
 * the entity comboboxes, this does NOT bind a value to a form field — selecting a
 * food is an action (the parent sets ndb_number / upc / name from it). This is
 * the one USDA capability missing elsewhere: name-based food discovery.
 *
 * Also offers "Suggest USDA food": the fast tier searches USDA itself
 * (handling wording mismatch + branded noise) and picks the best generic
 * match. The pick is a **proposal** — it is shown with its reasoning and only
 * written to the field on Accept. It used to apply itself and explain
 * afterwards, which meant the confidence and the reasoning arrived after the
 * only decision they could have informed.
 */
export function UsdaFoodSearchField({
  initialQuery,
  label = "Search USDA food",
  onSelect,
}: UsdaFoodSearchFieldProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [scope, setScope] = useState<SearchScope>("all");
  const [value, setValue] = useState<ComboboxItem | null>(null);
  const [isSuggesting, setIsSuggesting] = useState(false);
  const [suggestion, setSuggestion] = useState<{
    food: UsdaFoodListRow;
    confidence: Confidence;
    reasoning: string;
    at: Date;
  } | null>(null);

  // A pasted USDA food URL / bare fdc_id jumps straight to that one food — name
  // search can't surface every exact match (e.g. a literal "VANILLA BEAN" sits
  // behind thousands of branded rows). When parsed, we resolve by id and bypass FTS.
  const parsedFdcId = useMemo(
    () => parseUsdaFoodRef(searchQuery),
    [searchQuery],
  );

  // Until the user types, search for the seed name so the dropdown is pre-populated.
  const effectiveQuery =
    parsedFdcId != null
      ? undefined
      : searchQuery.trim() || initialQuery?.trim() || undefined;

  const roster = useInfiniteQuery({
    ...usdaFood.list.infiniteQueryOptions(
      {
        // foodsOnly hides the Foundation sampling pipeline + experimental records,
        // which are provenance noise, not pickable foods. dataTypes narrows further
        // (e.g. "Generic" surfaces the reference foods branded items out-rank).
        filters: {
          nameFilter: effectiveQuery,
          foodsOnly: true,
          dataTypes: SCOPE_DATA_TYPES[scope],
        },
        // Rank by FTS relevance so the best name match leads (not alphabetical).
        sort: [{ orderBy: "relevance", direction: "asc" }],
        pagination: { pageIndex: 0, pageSize: 25 },
      },
      {
        pageParamSchema: z.number().int().nonnegative(),
        initialPageParam: 0,
        page: (input, pageIndex) => ({
          ...input,
          pagination: { ...input.pagination, pageIndex },
        }),
        getNextPageParam: (page) =>
          page.meta.hasNextPage ? page.meta.pageIndex + 1 : undefined,
      },
    ),
    // Skip FTS entirely when the input is a URL/id — getByID drives the list.
    enabled: parsedFdcId == null,
  });

  const exact = useQuery({
    // Disabled queries still construct and validate their options. USDA ids
    // are positive integers, so keep the dormant key schema-valid.
    ...usdaFood.detail.queryOptions({ id: parsedFdcId ?? 1 }),
    enabled: parsedFdcId != null,
  });

  const byIdFood = exact.data;
  const foods = useMemo(
    (): UsdaFoodListRow[] =>
      parsedFdcId != null
        ? byIdFood
          ? [byIdFood]
          : []
        : (roster.data?.pages.flatMap((page) => page.items) ?? []),
    [parsedFdcId, byIdFood, roster.data],
  );
  const foodsById = useMemo(
    () => new Map(foods.map((food) => [String(food.fdc_id), food])),
    [foods],
  );

  const items: ComboboxItem[] = flattenUniquePageItems([
    {
      items: foods.map((food) => ({
        id: String(food.fdc_id),
        name: food.foodInfo.description,
      })),
    },
  ]);

  // Shared by manual pick and AI: reflect the choice in the combobox and notify parent.
  const applyFood = useCallback(
    (food: UsdaFoodListRow) => {
      setValue({ id: String(food.fdc_id), name: food.foodInfo.description });
      onSelect(food);
    },
    [onSelect],
  );

  const handleSuggest = useCallback(async () => {
    const name = initialQuery?.trim();
    if (!name) return;
    setIsSuggesting(true);
    try {
      const result = await ai.suggestUsdaFood.call({
        ingredientName: name,
      });
      if (result.food) {
        setSuggestion({
          food: result.food,
          confidence: result.confidence,
          reasoning: result.reasoning,
          at: new Date(),
        });
      } else {
        setSuggestion(null);
        toast.message("No confident USDA match — search manually.", {
          description: result.reasoning,
        });
      }
    } catch (error) {
      showErrorToast(error);
    } finally {
      setIsSuggesting(false);
    }
  }, [initialQuery]);

  const canSuggest = !!initialQuery?.trim();

  return (
    <FormFieldGroup label={label}>
      <Picker
        mode="segmented"
        label="USDA search scope"
        options={SCOPES}
        value={scope}
        onValueChange={(value) => {
          const next = SCOPES.find((option) => option.value === value);
          if (next) setScope(next.value);
        }}
      />
      <Row align="center" gap="sm">
        <div className="flex-1">
          <Picker
            label="USDA food"
            items={items}
            {...(parsedFdcId != null
              ? {
                  isLoading: exact.isLoading,
                  error: exact.error?.message ?? null,
                  onRetry: () => {
                    void exact.refetch();
                  },
                }
              : pickerQueryState(roster))}
            onSearchChange={setSearchQuery}
            value={value}
            renderItem={(item) => {
              const food = foodsById.get(item.id);
              return food ? <UsdaFoodResultRow food={food} /> : item.name;
            }}
            setValue={(item) => {
              if (!item) {
                setValue(null);
                return;
              }
              const food = foodsById.get(item.id);
              if (food) applyFood(food);
              else setValue(item);
            }}
          />
        </div>
        <VerbButton
          verb="suggest"
          object="USDA food"
          phoneIconOnly
          pending={isSuggesting}
          disabledReason={canSuggest ? undefined : "Enter a name first"}
          className="min-h-9 max-sm:min-h-11"
          onClick={() => void handleSuggest()}
        />
      </Row>

      {!canSuggest && (
        <Description size="xs">
          Enter a name first — AI needs something to look up.
        </Description>
      )}

      {suggestion && (
        <AiProposalCard
          label="Suggested USDA food"
          icon="usdaFood"
          confidence={suggestion.confidence}
          reasoning={suggestion.reasoning}
          provenance={<AiProvenance analyzedAt={suggestion.at} />}
          onAccept={() => {
            applyFood(suggestion.food);
            setSuggestion(null);
          }}
          onDismiss={() => setSuggestion(null)}
        >
          <div className="border border-border bg-background p-2">
            <UsdaFoodResultRow food={suggestion.food} />
          </div>
        </AiProposalCard>
      )}
    </FormFieldGroup>
  );
}
