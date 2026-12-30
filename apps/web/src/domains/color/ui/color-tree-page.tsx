import type { ColorTreeOut, ProductColorFact } from "@cubby/schemas/color";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useDeferredValue, useMemo } from "react";

import { Page } from "~/entity/page/page";
import { color as colorOperations } from "~/integrations/tanstack-query/generated/domains/color.gen";
import { formatCount } from "~/lib/number-format";
import { AppearanceIcon } from "~/ui/icons/appearance.gen";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { ToggleGroup, ToggleGroupItem } from "~/ui/primitives/toggle-group";

import { ColorSwatch } from "./color-swatch";
import { ColorTree } from "./color-tree";
import {
  chosenFamilies,
  defaultFamily,
  type FamilyChoice,
  familyChoice,
} from "./color-tree-model";

const route = getRouteApi("/_authenticated/categories/colors");

export function ColorTreePage() {
  const { family } = route.useSearch();
  const navigate = route.useNavigate();
  const query = useQuery(colorOperations.colorTree.queryOptions({}));
  return (
    <Page variant="list" title="Colors" layout="full">
      <div className="mx-auto w-full max-w-7xl px-4 py-4 md:px-6">
        {query.isPending ? (
          <ListLoadingSkeleton label="Loading colors…" />
        ) : query.isError ? (
          <QueryError query={query} title="colors" />
        ) : (
          <ColorTreeView
            tree={query.data}
            choice={family}
            onChoose={(next) =>
              void navigate({ search: { family: next }, replace: true })
            }
          />
        )}
      </div>
    </Page>
  );
}

const UNPLACED: Pick<ProductColorFact, "pattern" | "hexes"> = {
  pattern: "unknown",
  hexes: [],
};

function FamilyPills({
  tree,
  choice,
  onChoose,
}: {
  tree: ColorTreeOut;
  choice: FamilyChoice;
  onChoose: (choice: FamilyChoice) => void;
}) {
  const unplaced = tree.colors
    .filter(({ shade }) => shade.families.length === 0)
    .reduce((sum, { productCount }) => sum + productCount, 0);
  const pills = [
    { value: "All" as const, label: "All", color: null, count: null },
    ...tree.families
      .filter(({ family, count }) => count > 0 || family === choice)
      .map(({ family, hex, count }) => ({
        value: family,
        label: family,
        color: { pattern: "solid" as const, hexes: [hex] },
        count,
      })),
    ...(unplaced > 0 || choice === "None"
      ? [
          {
            value: "None" as const,
            label: "No family",
            color: UNPLACED,
            count: unplaced,
          },
        ]
      : []),
  ];
  return (
    <ToggleGroup
      aria-label="Color family"
      spacing={1.5}
      value={[choice]}
      onValueChange={(values) => {
        const next = familyChoice.safeParse(values[0]).data;
        if (next) onChoose(next);
      }}
      className="flex-wrap overflow-visible"
    >
      {pills.map(({ value, label, color, count }) => (
        <ToggleGroupItem
          key={value}
          value={value}
          className="h-8 rounded-full bg-well px-3 text-foreground aria-pressed:bg-link-surface aria-pressed:text-link pointer-coarse:h-11"
        >
          {color ? <ColorSwatch color={color} size="sm" /> : null}
          {label}
          {count === null ? null : (
            <span className="font-normal text-muted-foreground tabular-nums in-aria-pressed:text-link">
              {formatCount(count)}
            </span>
          )}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

export function ColorTreeView({
  tree,
  choice,
  onChoose,
}: {
  tree: ColorTreeOut;
  /** Undefined opens on the family with the most products. */
  choice: FamilyChoice | undefined;
  onChoose: (choice: FamilyChoice) => void;
}) {
  const current = choice ?? defaultFamily(tree);
  // The pill answers at once; a few hundred rows may follow a beat later.
  const drawn = useDeferredValue(current);
  const families = useMemo(() => chosenFamilies(tree, drawn), [tree, drawn]);
  if (tree.colors.length === 0 && tree.words.length === 0)
    return (
      <EmptyState
        size="page"
        icon={AppearanceIcon}
        description="A color appears here once a product names one."
      >
        No colors yet.
      </EmptyState>
    );
  const own = tree.colors.some(({ ownCount }) => ownCount > 0);
  return (
    <div className="grid gap-4">
      <FamilyPills tree={tree} choice={current} onChoose={onChoose} />
      {families.length > 0 ? (
        <>
          <p className="text-xs text-muted-foreground">
            Choose a color to edit it.
            {own ? (
              <>
                {" "}
                <span
                  aria-hidden="true"
                  className="mx-0.5 inline-block size-2 rounded-full bg-primary"
                />{" "}
                A dot marks a product with its own shade.
              </>
            ) : null}
          </p>
          <ColorTree tree={tree} families={families} />
        </>
      ) : (
        <EmptyState
          size="page"
          icon={AppearanceIcon}
          action={
            <Button variant="outline" size="sm" onClick={() => onChoose("All")}>
              Show all colors
            </Button>
          }
        >
          {drawn === "None"
            ? "Every color has a family."
            : `No ${drawn.toLowerCase()} colors.`}
        </EmptyState>
      )}
    </div>
  );
}
