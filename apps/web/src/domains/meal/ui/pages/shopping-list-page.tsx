import { getRouteApi } from "@tanstack/react-router";

import {
  parseExcludedMeals,
  type ShoppingListView,
  serializeExcludedMeals,
} from "~/domains/meal/meal-search";
import { ShoppingListPage } from "~/domains/meal/ui/shopping-list-page";
import { Page } from "~/entity/page/page";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { ContactSheetIcon } from "~/ui/icons/contact-sheet.gen";
import { HierarchyIcon } from "~/ui/icons/hierarchy.gen";
import { ListIcon } from "~/ui/icons/list.gen";

const route = getRouteApi("/_authenticated/meals/shopping-list");

const VIEW_OPTIONS: readonly (PickerOption & { value: ShoppingListView })[] = [
  {
    value: "matrix",
    label: "Matrix",
    icon: <ContactSheetIcon className="size-4" />,
  },
  {
    value: "list",
    label: "By ingredient",
    icon: <ListIcon className="size-4" />,
  },
  {
    value: "meal",
    label: "By meal",
    icon: <HierarchyIcon className="size-4" />,
  },
];

export function ShoppingListRoutePage() {
  const { view, from, to, excluded } = route.useSearch();
  const navigate = route.useNavigate();

  // Merge, don't replace — a plain object here would drop every other search
  // param on each change. Same convention as meals.index.tsx.
  const updateSearch = (patch: Partial<ReturnType<typeof route.useSearch>>) =>
    void navigate({
      to: "/meals/shopping-list",
      search: (prev) => ({ ...prev, ...patch }),
      replace: true,
    });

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
            // The default maps to undefined so stripSearchParams keeps a plain
            // link clean, same convention as meals.index.tsx.
            updateSearch({ view: next === "list" ? undefined : next });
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
          // Empty maps to undefined so stripSearchParams keeps `?excluded=`
          // out of a link where nothing is hidden.
          updateSearch({
            excluded:
              next.size === 0 ? undefined : serializeExcludedMeals(next),
          })
        }
        onRangeChange={(range) =>
          updateSearch({ from: range.from, to: range.to })
        }
      />
    </Page>
  );
}
