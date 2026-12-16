import type { ProductShortcode } from "@cubby/schemas/identifiers";
import { TIER1_NUTRIENTS, isNutrientKey } from "@cubby/usda";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { product } from "~/integrations/tanstack-query/generated/domains/product.gen";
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
  const chosen = selected ?? data.products.map((p) => p.id);
  const busy = read.isFetching || read.isPlaceholderData || save.isPending;
  return (
    <Stack gap="sm" className="text-sm">
      {data.products.map(({ id, name, change }) => (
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
            <div>
              {change.packageAmount
                ? `Package → ${change.packageAmount.value} ${change.packageAmount.unit}`
                : null}
            </div>
            {change.label || change.servingGrams ? (
              <p>
                1 serving → {change.label?.servingGrams ?? change.servingGrams}{" "}
                g
              </p>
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
          </div>
        </div>
      ))}
      {chosen.length ? (
        <>
          <p className="font-medium">Ingredient estimate · before → after</p>
          <div
            aria-live="polite"
            aria-busy={busy}
            className="space-y-2 tabular-nums"
          >
            {read.isPlaceholderData
              ? "Updating…"
              : data.comparisons.map((row) => (
                  <div key={row.basis}>
                    <strong>{row.basis}</strong>
                    <div className="text-muted-foreground">{row.before}</div>
                    <div>→ {row.after}</div>
                  </div>
                ))}
          </div>
          <p className="text-xs text-muted-foreground">
            Counts show formulations with data. A package can contain several
            servings.
          </p>
        </>
      ) : null}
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
