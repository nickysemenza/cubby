import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { rankingLeaderboardInput } from "@cubby/schemas/ranking";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { z } from "zod";

import { useMemberParties } from "~/entity/components/use-member-parties";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { Picker } from "~/ui/forms/picker";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { RankingConsensus } from "./ranking-consensus";
import { RankingLeaderboard } from "./ranking-leaderboard";
import type { RankingsSearch } from "./rankings-search";

const MINE = "mine";
const CONSENSUS = "consensus";

type Audience = Pick<RankingsSearch, "view" | "member">;

/** One scope's standings: the signed-in member's, another member's, or everyone's. */
export function RankingStandings({
  input,
  view,
  member,
  onAudienceChange,
  filters,
  itemLabel,
  emptyAction,
  children,
}: Audience & {
  input: Omit<z.input<typeof rankingLeaderboardInput>, "ledgerPartyId">;
  onAudienceChange: (next: Audience) => void;
  filters?: ReactNode;
  itemLabel?: string;
  emptyAction?: ReactNode;
  /** The signed-in member's own view; defaults to their leaderboard. */
  children?: ReactNode;
}) {
  // The signed-in member's board names its own party, which keeps that member
  // out of the "other members" choices; the board below shares this read.
  const myPartyId = useQuery({
    ...ranking.leaderboard.queryOptions(input),
    select: (data) => data.ledgerPartyId,
    placeholderData: keepPreviousData,
  }).data;
  const members = useMemberParties().filter((party) => party.id !== myPartyId);

  const consensus = view === "consensus";
  const other = !consensus && member !== myPartyId ? member : undefined;
  const otherName = members.find((party) => party.id === other)?.name;

  const onValueChange = (value: string | null) => {
    if (!value) return;
    onAudienceChange({
      view: value === CONSENSUS ? "consensus" : undefined,
      member:
        value === CONSENSUS || value === MINE
          ? undefined
          : (value as LedgerPartyShortcode),
    });
  };

  return (
    <Stack gap="md">
      <Row align="center" gap="md" wrap>
        <Picker
          mode="segmented"
          compact
          label="Whose ranking"
          value={consensus ? CONSENSUS : (other ?? MINE)}
          onValueChange={onValueChange}
          options={[
            { value: MINE, label: "My rankings" },
            ...members.map((party) => ({ value: party.id, label: party.name })),
            { value: CONSENSUS, label: "Household consensus" },
          ]}
        />
        {filters}
      </Row>

      {consensus ? (
        <RankingConsensus
          itemLabel={itemLabel}
          input={{
            scope: input.scope,
            categoryId: input.categoryId,
            recipePool: input.recipePool,
            includeComedy: input.includeComedy,
            minComparisonsPerMember: 2,
          }}
        />
      ) : other ? (
        <Stack gap="md">
          <p className="text-sm text-muted-foreground">
            {otherName ? `${otherName}’s` : "This member’s"} rankings are
            read-only here.
          </p>
          <RankingLeaderboard
            // Another member's board never stands in for this one while it loads.
            key={other}
            input={{ ...input, ledgerPartyId: other }}
            itemLabel={itemLabel}
            readOnly
          />
        </Stack>
      ) : (
        (children ?? (
          <RankingLeaderboard
            input={input}
            readOnly={false}
            itemLabel={itemLabel}
            emptyAction={emptyAction}
          />
        ))
      )}
    </Stack>
  );
}
