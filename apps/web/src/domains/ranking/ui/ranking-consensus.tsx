import type {
  RankingConsensusEntryOut,
  rankingConsensusInput,
} from "@cubby/schemas/ranking";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { formatCount } from "~/lib/number-format";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { PersonAvatar } from "~/ui/domain/person-avatar";
import { Badge } from "~/ui/primitives/badge";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { SortableHead, type SortState } from "~/ui/primitives/sortable-head";
import {
  // oxlint-disable-next-line cubby/no-raw-table-primitive -- interactive sortable consensus headers
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  type ConsensusSortKey,
  formatTheta,
  nextSort,
  RANKING_ITEM_LABEL,
  sortConsensus,
  targetImage,
} from "./ranking-format";

function SufficiencyBadge({ sufficient }: { sufficient: boolean }) {
  return sufficient ? (
    <Badge variant="positive" size="sm">
      Sufficient
    </Badge>
  ) : (
    <Badge variant="warning" size="sm">
      Needs more votes
    </Badge>
  );
}

function ConsensusTarget({ entry }: { entry: RankingConsensusEntryOut }) {
  const { target } = entry;
  return (
    <div className="flex min-w-0 flex-col gap-0.5 py-1">
      <span className="min-w-0 truncate">
        {target.entityRef ? (
          <EntityRefLink
            entity={target.entityKind}
            id={target.entityRef}
            name={target.label}
            displayImage={targetImage(target)}
          />
        ) : (
          <span className="font-medium text-foreground">{target.label}</span>
        )}
      </span>
      {target.subtitle ? (
        <span className="truncate text-2xs text-muted-foreground">
          {target.subtitle}
        </span>
      ) : null}
    </div>
  );
}

/** Equal-weight household ranking over the targets every participant can rank. */
export function RankingConsensus({
  input,
  itemLabel,
}: {
  input: z.input<typeof rankingConsensusInput>;
  /** What the category calls its Products; defaults to the scope's noun. */
  itemLabel?: string;
}) {
  const [sort, setSort] = useState<SortState<ConsensusSortKey>>({
    key: "rank",
    direction: "asc",
  });
  const query = useQuery({
    ...ranking.consensus.queryOptions(input),
    placeholderData: keepPreviousData,
  });
  if (query.isPending)
    return <ListLoadingSkeleton count={6} label="Loading consensus…" />;
  if (query.isError)
    return <QueryError query={query} title="the household consensus" />;
  const { data } = query;
  const onSort = (key: ConsensusSortKey) =>
    setSort((current) => nextSort(current, key));
  const rows = sortConsensus(data.entries, sort);
  return (
    <Stack gap="md">
      <KeyNumbers
        layout="strip"
        label="Consensus coverage"
        items={[
          {
            id: "members",
            label: "Participating members",
            value: formatCount(data.participatingMembers.length),
            context:
              data.participatingMembers
                .map((member) => member.ledgerPartyName)
                .join(", ") || undefined,
          },
          {
            id: "shared",
            label: "Shared items",
            value: formatCount(data.sharedTargetCount),
          },
          {
            id: "sufficiency",
            label: "Status",
            value: <SufficiencyBadge sufficient={data.sufficient} />,
            context: `${formatCount(data.minComparisonsPerMember)}+ judgements each`,
          },
        ]}
      />
      <Section
        headingAs="h2"
        title="Household consensus"
        count={formatCount(data.entries.length)}
        ruled
      >
        {data.entries.length === 0 ? (
          <EmptyState size="inline">
            No shared targets yet. Each member needs at least one judgement on
            items everyone can rank.
          </EmptyState>
        ) : (
          <Table aria-label="Household consensus">
            <TableHeader>
              <TableRow>
                <SortableHead
                  column="rank"
                  label="Rank"
                  sort={sort}
                  onSort={onSort}
                />
                <TableHead>
                  {itemLabel ?? RANKING_ITEM_LABEL[data.scope]}
                </TableHead>
                <SortableHead
                  column="theta"
                  label="Joint strength"
                  sort={sort}
                  onSort={onSort}
                  align="end"
                />
                <SortableHead
                  column="comparisons"
                  label="Votes by member"
                  sort={sort}
                  onSort={onSort}
                />
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((entry) => (
                <TableRow key={entry.target.id}>
                  <TableCell className="font-medium text-foreground">
                    {formatCount(entry.rank)}
                  </TableCell>
                  <TableCell className="max-w-96 whitespace-normal">
                    <ConsensusTarget entry={entry} />
                  </TableCell>
                  <TableCell className="text-right font-mono text-2xs">
                    {formatTheta(entry.theta, entry.se)}
                  </TableCell>
                  <TableCell>
                    <Row gap="xs" wrap>
                      {entry.perMemberComparisons.map((member) => (
                        <span
                          key={member.ledgerPartyId}
                          className="inline-flex h-5 items-center gap-1 rounded-full bg-fill-2 pr-1.5 pl-0.5 text-2xs text-foreground-secondary"
                          title={`${member.ledgerPartyName}: ${formatCount(member.comparisons)} comparisons`}
                        >
                          <PersonAvatar
                            id={member.ledgerPartyId}
                            name={member.ledgerPartyName}
                            size="compact"
                          />
                          <span className="sr-only">
                            {member.ledgerPartyName}
                          </span>
                          {formatCount(member.comparisons)}
                        </span>
                      ))}
                    </Row>
                  </TableCell>
                  <TableCell>
                    <SufficiencyBadge sufficient={entry.sufficient} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>
    </Stack>
  );
}
