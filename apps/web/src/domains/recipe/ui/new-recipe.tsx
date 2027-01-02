import type { RecipeCreateInput } from "@cubby/schemas/entity-contracts/recipe";
import { useRouter } from "@tanstack/react-router";
import { toast } from "sonner";

import { useEntityCreateController } from "~/entity/editing/use-entity-create-controller";
import { Button } from "~/ui/primitives/button";
import { Stack } from "~/ui/surfaces/stack";

import { RecipeForm } from "./recipe-form/index";

interface NewRecipeFormProps {
  /** Prefill the scrape URL (e.g. from a shared link via the PWA share target). */
  initialUrl?: string;
  /** Prefill the recipe name (e.g. the shared page title). */
  initialName?: string;
  /** Open the scrape panel and, when a URL is prefilled, run the scrape on mount. */
  autoScrape?: boolean;
}

export default function NewRecipeForm({
  initialUrl,
  initialName,
  autoScrape,
}: NewRecipeFormProps = {}) {
  const router = useRouter();
  const { error, isPending, isOpening, openSavedRecord, savedResult, submit } =
    useEntityCreateController<"recipe", RecipeCreateInput>("recipe", {
      onSuccess: () => {
        toast.success("Recipe added to your book.");
      },
    });

  if (savedResult) {
    return (
      <Stack gap="sm">
        <output>Recipe saved.</output>
        <div>
          <Button
            type="button"
            disabled={isOpening}
            onClick={() => void openSavedRecord()}
          >
            Open saved recipe
          </Button>
        </div>
      </Stack>
    );
  }

  return (
    <RecipeForm
      mode="create"
      onCreate={submit}
      isPending={isPending}
      error={error}
      initialName={initialName}
      initialUrl={initialUrl}
      autoScrape={autoScrape}
      onCancel={() => {
        if (router.history.canGoBack()) router.history.back();
        else void router.navigate({ to: "/recipes" });
      }}
    />
  );
}
