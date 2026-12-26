import { countLabel } from "@cubby/schemas/values/pluralize";
import { Link } from "@tanstack/react-router";

import { formatCount } from "~/lib/number-format";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { Button } from "~/ui/primitives/button";
import { Section } from "~/ui/surfaces/section";

import { HomeRowsLoading } from "./home-list";
import {
  type PulseData,
  useHouseholdPulse,
  useMarkActivitySeen,
} from "./household-pulse";

type Item = PulseData["handledDigest"]["items"][number];

/** "Filed orders" with 4 reads "Filed 4 orders"; one reads "Filed 1 order". */
function receiptText(item: Pick<Item, "verbLabel" | "count">) {
  const [verb = "", ...noun] = item.verbLabel.split(" ");
  return noun.length
    ? `${verb} ${countLabel(item.count, noun.join(" "), { formatted: true })}`
    : `${item.verbLabel} ${formatCount(item.count)}`;
}

function MarkCaughtUp({ since }: { since: string | null }) {
  const mark = useMarkActivitySeen();
  return (
    <>
      <Link
        to="/work/handled"
        search={{ since: since ?? undefined, orders: "everyone" }}
      >
        View all
      </Link>
      <Button
        variant="ghost"
        size="sm"
        disabled={mark.isPending}
        onClick={() => mark.mutate()}
      >
        {mark.isPending ? "Marking…" : "Mark caught up"}
      </Button>
    </>
  );
}

/**
 * What Cubby did for the household this week, one outcome verb a line
 * ("Filed 4 orders"), each with how many arrived since the member last
 * looked. Mark caught up moves that point to now.
 */
export function CubbyHandled() {
  const pulse = useHouseholdPulse();
  const digest = pulse.data?.data?.handledDigest;
  const fresh =
    digest?.items.reduce((sum, item) => sum + item.sinceLastSeenCount, 0) ?? 0;
  return (
    <Section
      headingAs="h2"
      title="Cubby handled"
      count={fresh > 0 ? `${formatCount(fresh)} new` : undefined}
      caption={
        digest ? `The last ${countLabel(digest.windowDays, "day")}` : undefined
      }
      actions={
        digest && fresh > 0 ? (
          <MarkCaughtUp since={digest.sinceAt} />
        ) : (
          <Link to="/work/handled" search={{ orders: "everyone" }}>
            View all
          </Link>
        )
      }
    >
      {pulse.isPending ? (
        <HomeRowsLoading label="Loading what Cubby handled" rows={2} />
      ) : !digest ? (
        <p className="text-sm text-muted-foreground">
          Not available right now.
        </p>
      ) : digest.items.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nothing handled this week.
        </p>
      ) : (
        <RecordList aria-label="Cubby handled">
          {digest.items.map((item) => (
            <RecordRow
              key={item.key}
              primary={
                <Link
                  to={item.link}
                  // These count everyone's, so the list opens on everyone, not Mine.
                  search={{ filters: "none" }}
                  className="text-foreground hover:underline"
                >
                  {receiptText(item)}
                </Link>
              }
              trailing={
                item.sinceLastSeenCount > 0 ? (
                  <span
                    data-testid="since-last-seen"
                    className="inline-flex items-center gap-1 font-mono text-xs text-info tabular-nums"
                    title="Since you last looked"
                  >
                    <span
                      aria-hidden
                      className="size-1.5 shrink-0 rounded-full bg-info"
                    />
                    {formatCount(item.sinceLastSeenCount)}
                    <span className="font-sans text-muted-foreground">
                      {" "}
                      since you last looked
                    </span>
                  </span>
                ) : undefined
              }
            />
          ))}
        </RecordList>
      )}
    </Section>
  );
}
