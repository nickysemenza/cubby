import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCount } from "~/lib/number-format";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Section } from "~/ui/layout/section";
import { RecordList, RecordRow } from "~/ui/records/record-list";

import { HomeCard, HomeRowsLoading } from "./home-list";

export function useNeedsYou() {
  return useQuery(machinery.needsYou.queryOptions({ summary: true }));
}

export function NeedsYouDigest() {
  const read = useNeedsYou();
  return (
    <HomeCard>
      <Section
        headingAs="h2"
        title="Needs you"
        count={read.data ? formatCount(read.data.count) : undefined}
        actions={
          <Link to="/work" className="text-link hover:underline">
            Open Work
          </Link>
        }
      >
        {read.isPending ? (
          <HomeRowsLoading label="Loading Needs you" rows={2} />
        ) : read.isError ? (
          <ErrorDisplay
            error={read.error}
            title="Needs you"
            onRetry={() => void read.refetch()}
          />
        ) : read.data.groups?.length ? (
          <RecordList aria-label="Needs you groups">
            {read.data.groups.map((group) => (
              <RecordRow
                key={group.key}
                primary={
                  <Link
                    to="/work"
                    search={{ cluster: group.key }}
                    className="text-link hover:underline"
                  >
                    {group.firstGap.charAt(0).toUpperCase() +
                      group.firstGap.slice(1)}
                  </Link>
                }
                trailing={formatCount(group.count)}
              />
            ))}
          </RecordList>
        ) : (
          <p className="text-sm text-muted-foreground">Nothing needs you.</p>
        )}
      </Section>
    </HomeCard>
  );
}
