import { GridNineIcon } from "@phosphor-icons/react/dist/csr/GridNine";
import { ListIcon } from "@phosphor-icons/react/dist/csr/List";
import { TreeStructureIcon } from "@phosphor-icons/react/dist/csr/TreeStructure";
import { getRouteApi } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import {
  parseExcludedMeals,
  type ShoppingListView,
  serializeExcludedMeals,
} from "~/features/meal/meal-search";
import { ShoppingListPage } from "~/features/meal/shopping-list-page";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";

const route = getRouteApi("/_authenticated/meals/shopping-list");

const VIEW_OPTIONS: readonly (PickerOption & { value: ShoppingListView })[] = [
  {
    value: "matrix",
    label: "Matrix",
    icon: <GridNineIcon className="size-4" />,
  },
  {
    value: "list",
    label: "By ingredient",
    icon: <ListIcon className="size-4" />,
  },
  {
    value: "meal",
    label: "By meal",
    icon: <TreeStructureIcon className="size-4" />,
  },
];

export function ShoppingListRoutePage() {
  const { view, from, to, excluded } = route.useSearch();
  const navigate = route.useNavigate();

  return (
    <Page
      variant="list"
      title="Shopping list"
      layout="full"
      actions={
        <Picker
          mode="segmented"
          label="Shopping list view"
          options={VIEW_OPTIONS}
          value={view ?? "list"}
          onValueChange={(value) => {
            const next = VIEW_OPTIONS.find(
              (option) => option.value === value,
            )?.value;
            if (!next) return;
            void navigate({
              to: "/meals/shopping-list",
              // The default maps to undefined so stripSearchParams keeps a
              // plain link clean, same convention as meals.index.tsx.
              search: (prev) => ({
                ...prev,
                view: next === "list" ? undefined : next,
              }),
              replace: true,
            });
          }}
        />
      }
    >
      <ShoppingListPage
        view={view ?? "list"}
        from={from}
        to={to}
        excluded={parseExcludedMeals(excluded)}
        onExcludedChange={(next) =>
          void navigate({
            to: "/meals/shopping-list",
            search: (prev) => ({
              ...prev,
              // Empty maps to undefined so stripSearchParams keeps `?excluded=`
              // out of a link where nothing is hidden.
              excluded:
                next.size === 0 ? undefined : serializeExcludedMeals(next),
            }),
            replace: true,
          })
        }
        onRangeChange={(range) =>
          void navigate({
            to: "/meals/shopping-list",
            // Merge, don't replace — a plain object here would drop every other
            // search param (the renderer `view`, and anything added later) on
            // each date change. Same trap meals.index.tsx documents.
            search: (prev) => ({ ...prev, from: range.from, to: range.to }),
            replace: true,
          })
        }
      />
    </Page>
  );
}
