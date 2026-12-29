import type { MealShortcode } from "@cubby/schemas/identifiers";

import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";

import { PreparationDecisionImpact } from "./decision-impact";
import { PortionSheet } from "./portion-sheet";
import type { useMealPreparationController } from "./use-meal-preparation-controller";

/** The leftovers picker, the portion sheet and the choice review one controller drives. */
export function MealPreparationOverlays({
  preparation,
  currentMealId,
}: {
  preparation: ReturnType<typeof useMealPreparationController>;
  currentMealId: MealShortcode;
}) {
  const selected = preparation.selectedPreparation;
  return (
    <>
      <Overlay
        open={preparation.sourcePickerOpen}
        onOpenChange={preparation.setSourcePickerOpen}
        title="Add leftovers"
        description="Choose a recipe prepared in another recent meal, including another meal from the same day."
        onCancel={() => {
          preparation.setSourcePickerOpen(false);
          preparation.setSourceSelectionId(null);
        }}
        primary={{
          label: "Continue",
          disabled:
            preparation.selectedSourceChoice == null ||
            preparation.sourceChoicesError != null ||
            preparation.isLoadingSourcePreparation,
          onClick: preparation.chooseSource,
        }}
      >
        {preparation.isLoadingSourceChoices ? (
          <LoadingLine align="center" label="Loading prepared recipes…" />
        ) : preparation.sourceChoicesError ? (
          <>
            <Description role="alert">
              Could not load prepared recipes.
            </Description>
            <Button onClick={() => void preparation.refetchSourceChoices()}>
              Retry
            </Button>
          </>
        ) : preparation.sourceChoices.length ? (
          <Picker
            mode="choose"
            disabled={preparation.isLoadingSourcePreparation}
            options={preparation.sourceChoices.map(({ value, label }) => ({
              value,
              label,
            }))}
            value={preparation.selectedSourceChoice?.value ?? null}
            onValueChange={preparation.setSourceSelectionId}
            label="Prepared recipe"
            placeholder="Choose a prepared recipe"
          />
        ) : (
          <Description>
            No prepared recipes are available from another recent meal.
          </Description>
        )}
        {preparation.sourceOpenError && (
          <Description role="alert">{preparation.sourceOpenError}</Description>
        )}
      </Overlay>
      {selected ? (
        <PortionSheet
          key={selected.mealRecipeId}
          source={selected}
          currentMealId={currentMealId}
          targetMeals={preparation.targetMeals}
          eaters={preparation.eaters}
          open
          onOpenChange={(open) => {
            if (!open) preparation.closePreparation();
          }}
          isSaving={preparation.isSaving}
          onSave={preparation.save}
          isUpdatingDecisions={preparation.isUpdatingDecisions}
          decisionDraft={preparation.decisionReview?.decisions}
          decisionPreview={
            preparation.decisionReview?.mealRecipeId ===
              selected.mealRecipeId && (
              <PreparationDecisionImpact
                request={preparation.decisionReview}
                onDismiss={() => preparation.setDecisionReview(null)}
                onSave={preparation.saveDecisions}
              />
            )
          }
          onUpdateDecisions={(decisions) =>
            preparation.setDecisionReview({
              mealId: selected.sourceMeal.id,
              mealRecipeId: selected.mealRecipeId,
              previous: preparation.decisionReview
                ? preparation.decisionReview.previous
                : selected.decisions,
              decisions,
            })
          }
        />
      ) : null}
    </>
  );
}
