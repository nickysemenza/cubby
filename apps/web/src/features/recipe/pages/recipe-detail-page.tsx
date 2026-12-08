import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { getRouteApi, useNavigate } from "@tanstack/react-router";

import { entityDetailFor } from "~/entity/entity-detail";
import { GenericEntityDetail } from "~/entity/entity-detail/generic-entity-detail";
import type { EntityDetailByEntity } from "~/entity/model/detail-contracts";
import { rowDisplayCover } from "~/entity/model/row-display-cover";
import { Page } from "~/entity/page/page";
import { detailPage, notFoundPage } from "~/entity/routing/detail-page";
import EditRecipeForm from "~/features/recipe/edit-recipe";
import { Button } from "~/ui/primitives/button";

const route = getRouteApi("/_authenticated/recipes/$shortcode");

function RecipeDetailBody({
  recipe,
}: {
  recipe: EntityDetailByEntity["recipe"];
}) {
  const { edit: isEditing } = route.useSearch();
  const navigate = useNavigate();
  if (!isEditing)
    return <GenericEntityDetail entity="recipe" record={recipe} />;
  const stopEditing = () => {
    void navigate({ to: ".", search: { edit: undefined } });
  };
  return (
    <Page
      variant="detail"
      entity="recipe"
      title={recipe.name}
      rawData={recipe}
      heroNo={recipe.id}
      heroDisplayImage={rowDisplayCover(recipe).image ?? undefined}
      heroActions={{
        primary: (
          <Button onClick={stopEditing} variant="outline" size="sm">
            <XIcon />
            Cancel
          </Button>
        ),
      }}
    >
      <div className="px-2 pb-6 md:px-4">
        <EditRecipeForm recipe={recipe} onCancel={stopEditing} />
      </div>
    </Page>
  );
}

export const RecipeNotFoundPage = notFoundPage("recipe");

export const RecipeDetailPage = detailPage({
  entity: "recipe",
  query: (shortcode) => entityDetailFor("recipe").queryOptions(shortcode),
  render: (recipe) => <RecipeDetailBody recipe={recipe} />,
  title: (recipe) => recipe.name,
});
