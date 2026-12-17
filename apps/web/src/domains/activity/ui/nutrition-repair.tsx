import type { ProductShortcode } from "@cubby/schemas/identifiers";
import { TIER1_NUTRIENTS, isNutrientKey } from "@cubby/schemas/usda-food";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { product } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { formatServingSize } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

export function NutritionRepair({
  questionId,
  onDone,
}: {
  questionId: string;
  onDone: () => void;
}) {
  const [selected, setSelected] = useState<ProductShortcode[]>();
  const read = useQuery({
    ...product.nutritionRepairPreview.queryOptions({ questionId, selected }),
    placeholderData: keepPreviousData,
    retry: false,
  });
  const save = useMutation(product.approveNutritionRepair.mutationOptions());
  if (read.isError)
    return (
      <div role="alert">
        This proposal could not be verified. Check the ingredient before
        applying any changes.{" "}
        <Button size="xs" variant="outline" onClick={() => void read.refetch()}>
          Retry
        </Button>
      </div>
    );
  const data = read.data;
  if (!data) return <p>Checking package details…</p>;
  const chosen =
    selected ??
    data.products.filter((p) => !p.deliberateSelection).map((p) => p.id);
  const { before, after } = data.coverage;
  const count = (from: number, to: number) =>
    from === to ? String(from) : `${from} → ${to}`;
  const busy = read.isFetching || read.isPlaceholderData || save.isPending;
  return (
    <Stack gap="sm" className="text-sm">
      <p aria-live="polite" className="tabular-nums">
        {read.isPlaceholderData ? (
          "Updating coverage…"
        ) : (
          <>
            Of {after.total} linked {after.total === 1 ? "package" : "packages"}{" "}
            · Calories {count(before.calories, after.calories)} · Serving size{" "}
            {count(before.servings, after.servings)}
            {after.calories === 1 &&
              after.total > 1 &&
              " · One package supplies the calorie estimate for this ingredient."}
          </>
        )}
      </p>
      {data.products.map(
        ({ id, name, change, genericReference, deliberateSelection }) => (
          <div
            key={id}
            className="flex items-start gap-2 border-t border-hairline-soft pt-2"
          >
            <Checkbox
              aria-label={`Include ${name}`}
              checked={chosen.includes(id)}
              disabled={busy}
              onCheckedChange={(include) =>
                setSelected(
                  include ? [...chosen, id] : chosen.filter((v) => v !== id),
                )
              }
            />
            <div className="min-w-0">
              <EntityRefLink entity="product" id={id} name={name} />
              {genericReference && (
                <p>
                  New products matching {genericReference} will also use this
                  reference when they have no label, barcode or USDA link.
                </p>
              )}
              {deliberateSelection && (
                <p>
                  Check the variant and serving against the package before
                  selecting this match.
                </p>
              )}
              <div>
                {change.packageAmount
                  ? `Package → ${change.packageAmount.value} ${change.packageAmount.unit}`
                  : null}
              </div>
              {change.label || change.servingGrams ? (
                <p>
                  1 serving →{" "}
                  {change.label
                    ? formatServingSize(change.label.servingGrams)
                    : change.servingGrams &&
                      formatServingSize(change.servingGrams)}
                </p>
              ) : null}
              {change.fdcId ? (
                <a
                  className="text-link underline"
                  href={`https://fdc.nal.usda.gov/food-details/${change.fdcId}/nutrients`}
                >
                  USDA FDC {change.fdcId}
                </a>
              ) : null}
              {change.label ? (
                <Disclosure summary="Label nutrients per serving">
                  {Object.entries(change.label.nutrients).map(([key, value]) =>
                    isNutrientKey(key) ? (
                      <div key={key}>
                        {TIER1_NUTRIENTS[key].displayName} · {value}{" "}
                        {TIER1_NUTRIENTS[key].unit
                          .toLowerCase()
                          .replace("ug", "µg")}
                      </div>
                    ) : null,
                  )}
                </Disclosure>
              ) : null}
              <p className="text-xs break-words text-muted-foreground">
                <ShortcodeProse>{change.source}</ShortcodeProse>
                {change.label?.source?.startsWith("Package label ") &&
                change.label.source !== change.source ? (
                  <span className="block">
                    <ShortcodeProse>{change.label.source}</ShortcodeProse>
                  </span>
                ) : null}
              </p>
              {chosen.includes(id) ? (
                <div
                  aria-live="polite"
                  aria-busy={busy}
                  className="mt-2 space-y-1 tabular-nums"
                >
                  {read.isPlaceholderData
                    ? "Updating…"
                    : data.comparisons
                        .filter((row) => row.productId === id)
                        .map((row) => (
                          <div key={row.basis}>
                            <strong>{row.basis}</strong>{" "}
                            {row.before === row.after ? (
                              <span>{row.after}</span>
                            ) : (
                              <>
                                <span className="text-muted-foreground">
                                  {row.before}
                                </span>{" "}
                                → {row.after}
                              </>
                            )}
                          </div>
                        ))}
                </div>
              ) : null}
            </div>
          </div>
        ),
      )}
      {data.recipes.length || data.portions.length ? (
        <Disclosure summary="Recipes and recent portions that may change">
          <p className="text-xs text-muted-foreground">
            Up to 10 direct recipes and 10 portions from the last 90 days. Saved
            substitutions may exclude this ingredient.
          </p>
          {data.recipes.map((r) => (
            <div key={r.id}>
              <EntityRefLink entity="recipe" id={r.id} name={r.name} />{" "}
              {r.amount}
            </div>
          ))}
          {data.portions.map((r) => (
            <div key={r.id}>
              {r.date}{" "}
              <EntityRefLink entity="meal" id={r.mealId} name={r.name} />
            </div>
          ))}
        </Disclosure>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Approval refreshes past calculations. Unchecked products will stay
        unchanged and leave this review.
      </p>
      <Button
        size="sm"
        disabled={busy || chosen.length === 0}
        onClick={() =>
          save.mutate(
            { questionId, selected: chosen, revision: data.revision },
            {
              onSuccess: () => {
                toast.success("Package details saved.");
                onDone();
              },
              onError: (error) => {
                showErrorToast(error, "Couldn’t save these changes");
                void read.refetch();
              },
            },
          )
        }
      >
        {save.isPending ? "Saving…" : `Approve selected (${chosen.length})`}
      </Button>
    </Stack>
  );
}
