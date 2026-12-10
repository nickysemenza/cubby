import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { preferredImageUrl } from "@cubby/schemas/image-summary";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { BookBookmarkIcon } from "@phosphor-icons/react/dist/csr/BookBookmark";
import { ClockIcon } from "@phosphor-icons/react/dist/csr/Clock";
import { GitForkIcon } from "@phosphor-icons/react/dist/csr/GitFork";
import { TimerIcon } from "@phosphor-icons/react/dist/csr/Timer";
import { UsersIcon } from "@phosphor-icons/react/dist/csr/Users";
import { WrenchIcon } from "@phosphor-icons/react/dist/csr/Wrench";
import { sumBy } from "es-toolkit";

import {
  EntityFilterLink,
  EntityRefLink,
} from "~/entity/components/entity-ref-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { Image } from "~/ui/domain/image";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";

import { RecipeSourceLink } from "../../entity/presentation/recipe-source";
import { recipeTimeEntries } from "../../entity/presentation/recipe-utils";

/**
 * The recipe's own source badge(s): where it came from (book/website/
 * other, via `RecipeSourceLink` + a "show all…" filter link) and, separately,
 * the lineage pointer to the recipe it was forked from. Split out of
 * `RecipeHero` to keep that component's branching under the lint complexity
 * ceiling.
 */
function RecipeSourceBadges({ recipe }: { recipe: RecipeOut }) {
  const effectiveRecipeSource = fieldValueOf(recipe.fields.source);

  return (
    <>
      {effectiveRecipeSource?.type === "book" && (
        <Row align="center" gap="tight">
          <RecipeSourceLink source={effectiveRecipeSource} iconSize={12} />
          <EntityFilterLink
            to="/recipes"
            search={
              effectiveRecipeSource.cookbookId
                ? { source: effectiveRecipeSource.cookbookId }
                : { sourceType: "Book" }
            }
            label={
              effectiveRecipeSource.cookbookId
                ? `Show all recipes from ${effectiveRecipeSource.book}`
                : "Show all recipes from books"
            }
          />
        </Row>
      )}
      {effectiveRecipeSource?.type === "website" && (
        <EntityFilterLink
          to="/recipes"
          search={{ sourceType: "Website" }}
          label="Show all recipes from websites"
        />
      )}
      {effectiveRecipeSource?.type === "other" && (
        <EntityFilterLink
          to="/recipes"
          search={{ sourceType: "Other" }}
          label="Show all recipes from other sources"
        />
      )}
      {recipe.forkedFromRecipeId && (
        <Row align="center" gap="sm">
          <GitForkIcon size={12} />
          <span>Forked from</span>
          <RecordPillHost host="prose">
            <EntityRefLink
              entity="recipe"
              id={recipe.forkedFromRecipeId}
              name={recipe.forkedFromRecipeName}
            />
          </RecordPillHost>
        </Row>
      )}
      {recipe.defaultSubstituteIngredientId && (
        <Row align="center" gap="sm">
          <span>Defaults to store-bought when used as sub-recipe:</span>
          <RecordPillHost host="prose">
            <EntityRefLink
              entity="ingredient"
              id={recipe.defaultSubstituteIngredientId}
              name={recipe.defaultSubstituteIngredientName}
            />
          </RecordPillHost>
        </Row>
      )}
    </>
  );
}

interface RecipeHeroProps {
  recipe: RecipeOut;
}

export function RecipeHero({ recipe }: RecipeHeroProps) {
  const effectiveRecipeDisplayImages = fieldValueOf(
    recipe.fields.displayImages,
  );

  const heroImage =
    useEntityDisplayImage({ entityKind: "recipe", entityId: recipe.id }) ??
    effectiveRecipeDisplayImages?.[0];
  const hasImage = !!heroImage;

  const totalIngredients = sumBy(
    recipe.sections,
    (section) => section.ingredients.length,
  );

  const totalSteps = sumBy(
    recipe.sections,
    (section) => section.instructions.length,
  );

  // Printed times, equipment, and page — whatever the source actually carried.
  // Each is independently optional: a web recipe has times and no page, a
  // cookbook recipe often has a page and prose times with no minute counts.
  const times = recipeTimeEntries(recipe.meta?.times);
  const equipment = recipe.meta?.equipment ?? [];
  const page = recipe.meta?.page;

  // Meta row (ingredient/step counts, times, source) — shared between layouts.
  const metaInfo = (
    <Row
      align="center"
      wrap
      gap="sm"
      className="text-xs text-muted-foreground md:gap-4"
    >
      <Row align="center" gap="sm">
        <UsersIcon size={12} />
        <span>{totalIngredients} ingredients</span>
      </Row>
      <Row align="center" gap="sm">
        <ClockIcon size={12} />
        <span>{totalSteps} steps</span>
      </Row>
      {times.map((t) => (
        <Row key={t.label} align="center" gap="sm">
          <TimerIcon size={12} />
          <span>
            {t.label} {t.value}
          </span>
        </Row>
      ))}
      {equipment.length > 0 && (
        <Row align="center" gap="sm">
          <WrenchIcon size={12} />
          <span>{equipment.join(", ")}</span>
        </Row>
      )}
      {page && (
        <Row align="center" gap="sm">
          <BookBookmarkIcon size={12} />
          <span>p. {page}</span>
        </Row>
      )}
      {recipe.meta?.url && (
        <a
          href={recipe.meta.url}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-2 hover:underline"
        >
          <ArrowSquareOutIcon size={12} />
          <span>Source</span>
        </a>
      )}
      <RecipeSourceBadges recipe={recipe} />
    </Row>
  );

  // No image: the recipe title already shows in the page header, so don't repeat
  // it — render a slim meta band instead of an empty hero block.
  if (!hasImage) {
    return (
      <Panel tone="default" className="py-2">
        {metaInfo}
      </Panel>
    );
  }

  // Textbook figure: hairline mat, the photo, and a mono caption. The recipe
  // title lives in the page header, so the photo doesn't repeat it as an
  // overlay — the caption names the figure instead.
  return (
    <figure className="my-0 border border-[var(--border)] bg-sheet p-2">
      <Image
        src={preferredImageUrl(heroImage)}
        alt={recipe.name}
        displayWidth={800}
        className="h-52 w-full object-cover sm:h-80 md:h-96"
      />
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-1 pt-2">
        <span className="eyebrow">Fig. 01 — {recipe.name}</span>
        {metaInfo}
      </figcaption>
    </figure>
  );
}

type RecipeOut = DetailRecordOf<"recipe">;
