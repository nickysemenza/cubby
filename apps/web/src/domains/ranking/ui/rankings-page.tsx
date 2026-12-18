import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import {
  RANKING_SCOPE_LABELS,
  type RankingRecipePool,
  type RankingScope,
  rankingScopeValues,
} from "@cubby/schemas/ranking";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useId, useState } from "react";

import { entityListFor } from "~/entity/entity-list-query";
import { Page } from "~/entity/page/page";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { Picker } from "~/ui/forms/picker";
import { Label } from "~/ui/primitives/label";
import { Switch } from "~/ui/primitives/switch";
import { Tabs, TabsList, TabsTrigger } from "~/ui/primitives/tabs";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { RankingArena } from "./ranking-arena";
import { RankingConsensus } from "./ranking-consensus";
import { RankingLeaderboard } from "./ranking-leaderboard";
import type { RankingsSearch } from "./rankings-search";

const route = getRouteApi("/_authenticated/rankings");

const MINE = "mine";
const CONSENSUS = "consensus";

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

/** Household members who can own a ranking, by name. */
function useMemberParties() {
  const query = useQuery(
    entityListFor("ledgerParty").queryOptions({
      filters: {},
      pagination: { pageIndex: 0, pageSize: 50 },
    }),
  );
  return (query.data?.items ?? [])
    .filter((party) => party.kind === "member")
    .map((party) => ({ id: party.id, name: party.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function RankingsView({
  search,
  onSearchChange,
}: {
  search: RankingsSearch;
  onSearchChange: (next: RankingsSearch) => void;
}) {
  const scope: RankingScope = search.scope ?? "outing_sets:shows";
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

  // The signed-in member's board names its own party, which keeps that member
  // out of the "other members" choices; the board below shares this read.
  const myPartyId = useQuery({
    ...ranking.leaderboard.queryOptions(leaderboardInput),
    select: (data) => data.ledgerPartyId,
  }).data;
  const members = useMemberParties().filter(
    (member) => member.id !== myPartyId,
  );

  const viewingOther =
    search.view !== "consensus" &&
    search.member !== undefined &&
    search.member !== myPartyId;
  const viewValue =
    search.view === "consensus"
      ? CONSENSUS
      : viewingOther && search.member
        ? search.member
        : MINE;
  const otherMember = viewingOther
    ? members.find((member) => member.id === search.member)
    : undefined;

  const onViewChange = (value: string | null) => {
    if (!value) return;
    onSearchChange({
      scope: search.scope,
      view: value === CONSENSUS ? "consensus" : undefined,
      member:
        value === CONSENSUS || value === MINE
          ? undefined
          : (value as LedgerPartyShortcode),
    });
  };

  return (
    <Stack gap="md">
      <Stack gap="sm">
        <Tabs
          value={scope}
          onValueChange={(value: RankingScope) =>
            onSearchChange({
              ...search,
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
        <Row align="center" gap="md" wrap>
          <Picker
            mode="segmented"
            compact
            label="Whose ranking"
            value={viewValue}
            onValueChange={onViewChange}
            options={[
              { value: MINE, label: "My rankings" },
              ...members.map((member) => ({
                value: member.id,
                label: member.name,
              })),
              { value: CONSENSUS, label: "Household consensus" },
            ]}
          />
          {shows ? (
            <Row align="center" gap="md" wrap>
              {search.view !== "consensus" ? (
                <ToggleField
                  label="Recency"
                  checked={options.includeRecency}
                  onCheckedChange={(includeRecency) =>
                    patch({ includeRecency })
                  }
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
          )}
        </Row>
      </Stack>

      {search.view === "consensus" ? (
        <RankingConsensus input={{ ...shared, minComparisonsPerMember: 2 }} />
      ) : viewingOther && search.member ? (
        <Stack gap="md">
          <p className="text-sm text-muted-foreground">
            {otherMember ? `${otherMember.name}’s` : "This member’s"} rankings
            are read-only here.
          </p>
          <RankingLeaderboard
            input={{ ...leaderboardInput, ledgerPartyId: search.member }}
            readOnly
          />
        </Stack>
      ) : (
        <Stack gap="lg">
          <RankingArena
            input={{
              scope,
              recipePool: options.recipePool,
              includeComedy: shared.includeComedy,
            }}
          />
          <RankingLeaderboard input={leaderboardInput} readOnly={false} />
        </Stack>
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
        onSearchChange={(next) =>
          void navigate({ search: next, replace: true })
        }
      />
    </Page>
  );
}
