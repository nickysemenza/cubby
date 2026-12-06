import { entitySchema } from "@cubby/schemas/entity";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { entityPluralLabel } from "~/entity/entities";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCount } from "~/lib/number-format";
import { QuerySection } from "~/ui/feedback/query-section";
import { Section } from "~/ui/layout/section";
import { RecordList, RecordRow } from "~/ui/records/record-list";

import { HomeCard, HomeRowsLoading } from "./home-list";

const needsYouSummaryQueryOptions = () =>
  machinery.needsYou.queryOptions({ summary: true });

export function useNeedsYou() {
  return useQuery(needsYouSummaryQueryOptions());
}

function NeedsYouCard({
  count,
  children,
}: {
  count?: string;
  children: ReactNode;
}) {
  return (
    <HomeCard>
      <Section
        headingAs="h2"
        title="Needs you"
        count={count}
        actions={
          <Link to="/work" className="text-link hover:underline">
            Open Work
          </Link>
        }
      >
        {children}
      </Section>
    </HomeCard>
  );
}

export function NeedsYouDigest() {
  return (
    <QuerySection
      title="Needs you"
      fallback={
        <NeedsYouCard>
          <HomeRowsLoading label="Loading Needs you" rows={2} />
        </NeedsYouCard>
      }
      errorFallback={(display) => <NeedsYouCard>{display}</NeedsYouCard>}
    >
      <NeedsYouGroups />
    </QuerySection>
  );
}

function NeedsYouGroups() {
  const { data } = useSuspenseQuery(needsYouSummaryQueryOptions());
  return (
    <NeedsYouCard count={formatCount(data.count)}>
      {data.groups?.length ? (
        <RecordList aria-label="Needs you groups">
          {data.groups.map((group) => {
            // Gap labels repeat across kinds ("approval of the change…"), so
            // the record kind leads each row to tell the groups apart.
            const entity = entitySchema.safeParse(group.entity).data;
            return (
              <RecordRow
                key={group.key}
                primary={
                  <Link
                    to="/work"
                    search={{ cluster: group.key }}
                    className="text-link hover:underline"
                  >
                    {entity ? entityPluralLabel(entity) : group.entity}
                  </Link>
                }
                secondary={
                  group.firstGap.charAt(0).toUpperCase() +
                  group.firstGap.slice(1)
                }
                trailing={formatCount(group.count)}
              />
            );
          })}
        </RecordList>
      ) : (
        <p className="text-sm text-muted-foreground">Nothing needs you.</p>
      )}
    </NeedsYouCard>
  );
}
