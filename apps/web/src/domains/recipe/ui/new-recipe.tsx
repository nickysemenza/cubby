import { type RecipeCreateInput } from "@cubby/schemas/entities/recipe";
import { useRouter } from "@tanstack/react-router";
import { toast } from "sonner";

import { useEntityCreateController } from "~/entity/editing/use-entity-create-controller";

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
  const { error, isPending, submit } = useEntityCreateController<
    "recipe",
    RecipeCreateInput
  >("recipe", {
    onSuccess: () => {
      toast.success("Recipe added to your book.");
    },
  });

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
