import {
  RANKING_SCOPE_LABELS,
  type RankingRecipePool,
  type RankingScope,
  rankingScopeValues,
} from "@cubby/schemas/ranking";
import { getRouteApi } from "@tanstack/react-router";
import { useId, useState } from "react";

import { Page } from "~/entity/page/page";
import { Picker } from "~/ui/forms/picker";
import { Label } from "~/ui/primitives/label";
import { Switch } from "~/ui/primitives/switch";
import { Tabs, TabsList, TabsTrigger } from "~/ui/primitives/tabs";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { ProductRankings } from "./products/product-rankings";
import { RankingArena } from "./ranking-arena";
import { RankingLeaderboard } from "./ranking-leaderboard";
import { RankingStandings } from "./ranking-standings";
import type { RankingsSearch } from "./rankings-search";

const route = getRouteApi("/_authenticated/rankings");

interface ScopeOptions {
  includeRecency: boolean;
  includeComedy: boolean;
  recipePool: RankingRecipePool;
}

function ToggleField({
  label,
  checked,
  onCheckedChange,
}: {
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <Row align="center" gap="xs" className="max-md:min-h-11">
      <Switch
        id={id}
        size="sm"
        checked={checked}
        onCheckedChange={onCheckedChange}
      />
      <Label htmlFor={id} className="text-xs font-normal">
        {label}
      </Label>
    </Row>
  );
}

/** Shows and recipes: the arena above the signed-in member's own board. */
function SharedRankings({
  scope,
  search,
  onSearchChange,
}: {
  scope: Exclude<RankingScope, "products">;
  search: RankingsSearch;
  onSearchChange: (next: RankingsSearch) => void;
}) {
  const [options, setOptions] = useState<ScopeOptions>({
    includeRecency: true,
    includeComedy: false,
    recipePool: "tried",
  });
  const patch = (next: Partial<ScopeOptions>) =>
    setOptions((current) => ({ ...current, ...next }));

  const shows = scope === "outing_sets:shows";
  const shared = {
    scope,
    recipePool: options.recipePool,
    includeComedy: shows && options.includeComedy,
  };
  const leaderboardInput = {
    ...shared,
    includeRecency: shows && options.includeRecency,
  };

  const filters = shows ? (
    <Row align="center" gap="md" wrap>
      {search.view !== "consensus" ? (
        <ToggleField
          label="Recency"
          checked={options.includeRecency}
          onCheckedChange={(includeRecency) => patch({ includeRecency })}
        />
      ) : null}
      <ToggleField
        label="Include comedy"
        checked={options.includeComedy}
        onCheckedChange={(includeComedy) => patch({ includeComedy })}
      />
    </Row>
  ) : (
    <Picker
      mode="segmented"
      compact
      label="Recipe pool"
      value={options.recipePool}
      onValueChange={(value) =>
        value && patch({ recipePool: value as RankingRecipePool })
      }
      options={[
        { value: "tried", label: "Tried by me" },
        { value: "all", label: "All recipes" },
      ]}
    />
  );

  return (
    <RankingStandings
      input={leaderboardInput}
      view={search.view}
      member={search.member}
      onAudienceChange={(next) =>
        onSearchChange({ scope: search.scope, ...next })
      }
      filters={filters}
    >
      <Stack gap="lg">
        <RankingArena input={shared} />
        <RankingLeaderboard input={leaderboardInput} readOnly={false} />
      </Stack>
    </RankingStandings>
  );
}

export function RankingsView({
  search,
  onSearchChange,
}: {
  search: RankingsSearch;
  onSearchChange: (next: RankingsSearch, options?: { push?: boolean }) => void;
}) {
  const scope: RankingScope = search.scope ?? "outing_sets:shows";
  return (
    <Stack gap="sm">
      <Tabs
        value={scope}
        onValueChange={(value: RankingScope) =>
          onSearchChange({
            view: search.view,
            member: search.member,
            scope: value === "outing_sets:shows" ? undefined : value,
          })
        }
      >
        <TabsList variant="line" aria-label="Ranking scope">
          {rankingScopeValues.map((value) => (
            <TabsTrigger key={value} value={value}>
              {RANKING_SCOPE_LABELS[value]}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {scope === "products" ? (
        <ProductRankings search={search} onSearchChange={onSearchChange} />
      ) : (
        <SharedRankings
          // One scope's matchup and boards never stand in for another's.
          key={scope}
          scope={scope}
          search={search}
          onSearchChange={onSearchChange}
        />
      )}
    </Stack>
  );
}

export function RankingsPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  return (
    <Page variant="list" title="Rankings" layout="contained">
      <RankingsView
        search={search}
        onSearchChange={(next, options) =>
          void navigate({ search: next, replace: !options?.push })
        }
      />
    </Page>
  );
}
