import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { work } from "~/integrations/tanstack-query/generated/domains/work.gen";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/load-failure";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  liveGrants,
  missingPermissions,
  useBrowserCompanionOverview,
} from "./browser-companion-data";
import { ConnectBrowserForm } from "./connected-browsers";
import { SignInHandoffList } from "./sign-in-handoffs";

/** Order captures held for a person to check, from the Extraction review lane. */
function useExtractionReviewCount() {
  const read = useQuery(
    work.retailerShortlist.queryOptions({
      lane: "engineering",
      offset: 0,
      limit: 1,
      order: "unitemized_amount",
      ordersPerRetailer: 1,
      orderOffset: 0,
      includeReceiptOnly: false,
    }),
  );
  return read.data?.totalSessions ?? 0;
}

/**
 * Work → Laptop: whether a browser is connected, the sign-ins background work
 * is waiting on, and order captures held for review. Everything else about
 * the companion lives in Settings.
 */
export function BrowserCompanionStatus({
  onReviewExtractions,
}: {
  /** Switch Work to the lane that lists captures held for review. */
  onReviewExtractions?: () => void;
}) {
  const overview = useBrowserCompanionOverview();
  const reviewCount = useExtractionReviewCount();
  const now = useDisplayNow();
  const settingsLink = (
    <Link
      to="/settings"
      hash="browser-companion"
      className="text-xs underline underline-offset-2"
    >
      Browser Companion settings
    </Link>
  );
  const data = overview.data;
  const live = data ? liveGrants(data.grants) : [];
  const lastSeen = live
    .map((grant) => grant.lastSeenAt)
    .filter((value): value is string => value !== null)
    .sort()
    .at(-1);
  const missing = new Set(
    data
      ? live.flatMap((grant) =>
          missingPermissions(grant, data.vendorAccounts).map(
            (policy) => policy.vendorAccountId,
          ),
        )
      : [],
  );
  return (
    <Section
      headingAs="h2"
      title="Browser Companion"
      count={data?.handoffs.length || undefined}
      actions={settingsLink}
    >
      {overview.isError ? (
        <InlineLoadFailure
          error={overview.error}
          onRetry={() => void overview.refetch()}
        />
      ) : !data ? (
        <StatusText>Loading Browser Companion…</StatusText>
      ) : (
        <Stack gap="md">
          <Row align="center" gap="sm" wrap className="text-sm">
            {live.length === 0 ? (
              <Badge variant="slate" size="sm">
                Not connected
              </Badge>
            ) : (
              <Badge variant="positive" size="sm">
                {live.length} {live.length === 1 ? "browser" : "browsers"}{" "}
                connected
              </Badge>
            )}
            {lastSeen ? (
              <span className="text-xs text-muted-foreground">
                Last synced{" "}
                {now === undefined
                  ? formatInstant(lastSeen, "monthDayTime")
                  : formatRelative(lastSeen, now)}
              </span>
            ) : null}
            {missing.size > 0 ? (
              <Badge variant="warning" size="sm">
                {missing.size} {missing.size === 1 ? "store" : "stores"} missing
                Chrome access
              </Badge>
            ) : null}
            {reviewCount > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={!onReviewExtractions}
                onClick={onReviewExtractions}
              >
                {reviewCount} {reviewCount === 1 ? "store has" : "stores have"}{" "}
                captures to review
              </Button>
            ) : null}
          </Row>
          {live.length === 0 ? <ConnectBrowserForm compact /> : null}
          <SignInHandoffList handoffs={data.handoffs} />
        </Stack>
      )}
    </Section>
  );
}
