import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { work } from "~/integrations/tanstack-query/generated/domains/work.gen";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  grantMissingAllSitesAccess,
  liveGrants,
  useBrowserCompanionOverview,
} from "./browser-companion-data";
import { BrowserInstallHint } from "./connected-browsers";

/** Order captures held for a person to check, from the Extraction review lane. */
function useExtractionReview() {
  return useQuery(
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
}

/**
 * Work → Laptop: browser connection, site access, and order captures held
 * for review. Everything else about
 * the companion lives in Settings.
 */
export function BrowserCompanionStatus({
  onReviewExtractions,
}: {
  /** Switch Work to the lane that lists captures held for review. */
  onReviewExtractions?: () => void;
}) {
  const overview = useBrowserCompanionOverview();
  const review = useExtractionReview();
  const reviewCount = review.data?.totalSessions;
  const [mountedAt] = useState(Date.now);
  const now = useDisplayNow();
  const settingsLink = (
    <Link
      to="/settings/connections"
      hash="browser-companion"
      className="text-xs underline underline-offset-2"
    >
      Browser Companion settings
    </Link>
  );
  const data = overview.data;
  const live = data ? liveGrants(data.grants, now ?? mountedAt) : [];
  const lastSeen = live
    .map((grant) => grant.lastSeenAt)
    .filter((value): value is string => value !== null)
    .sort()
    .at(-1);
  const missingAccess = live.some(grantMissingAllSitesAccess);
  return (
    <Section headingAs="h2" title="Browser Companion" actions={settingsLink}>
      {overview.isError ? (
        <QueryError
          query={overview}
          title={data ? "browser status refresh" : "browser status"}
        />
      ) : null}
      {review.isError ? (
        <QueryError query={review} title="extraction review" />
      ) : null}
      {overview.isPending ? (
        <StatusText>Loading Browser Companion…</StatusText>
      ) : null}
      {data ? (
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
            {missingAccess ? (
              <Badge variant="warning" size="sm">
                Chrome missing all-sites access
              </Badge>
            ) : null}
            {reviewCount !== undefined && reviewCount > 0 ? (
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
          {live.length === 0 ? <BrowserInstallHint compact /> : null}
        </Stack>
      ) : null}
    </Section>
  );
}
