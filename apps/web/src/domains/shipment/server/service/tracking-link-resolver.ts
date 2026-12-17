import type { ShipmentTrackingPortalKind } from "@cubby/schemas/shipment-evidence";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { WebFetchAttempt } from "@cubby/schemas/web-fetch";

import {
  isBrandedSendgrid,
  isClickWrapper,
  isUnsafeTrackingTarget,
  redactTrackingUrl,
  shopifyOrderToken,
  TRACKING_ANCHOR_CUE,
  trackingNumbersInUrl,
  trackingPortalKind,
} from "~/domains/shipment/server/repo/tracking-portals";
import { validateExternalHttpUrl } from "~/server/external-fetch";
import type { WebFetchEgressClient } from "~/server/generic/web-fetch/repo/egress-client";
import { traceRedirects } from "~/server/generic/web-fetch/service/gateway";

/**
 * Follows an Email's tracking link through its click-tracking wrapper to the
 * page it opens, without ever opening that page. Each hop is a single GET with
 * `redirect: "manual"` through the web-fetch gateway's redirect trace (a
 * same-site cookie jar, no credentials); every target passes the SSRF guard
 * and the action-link blocklist before it is requested. Only a
 * redacted form of any URL leaves this module through `detail` or a log.
 */

const MAX_HOPS = 5;
const HOP_TIMEOUT_MS = 6_000;

export type TrackingLinkCandidate = {
  /** The href exactly as the Email links it. */
  href: string;
  /** The anchor text. */
  text: string;
};

export type ResolvedTrackingLink = {
  href: string;
  /** Whether a click wrapper was followed. */
  wrapped: boolean;
  outcome: "resolved" | "refused" | "failed";
  /** The unwrapped target; secret. Null unless resolved. */
  finalUrl: string | null;
  portalKind: ShipmentTrackingPortalKind | null;
  /** Tracking numbers any hop's URL names, including a skipped carrier page. */
  trackingNumbers: string[];
  /** The Shopify order-status token the target names, or null. */
  orderStatusToken: string | null;
  /** Redacted explanation; never contains a secret. */
  detail: string | null;
};

export type TrackingLinkResolverPorts = {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  /** Undefined reads the Worker binding; null disables fetch telemetry. */
  egress?: WebFetchEgressClient | null;
  /** The record the fetch serves, for the web-fetch attempt log. */
  attribution?: {
    entityType?: string | null;
    entityId?: string | null;
    runId?: string | null;
  };
  onFetchAttempt?: (attempt: WebFetchAttempt) => void;
};

/** Whether an anchor's wording is a tracking cue Cubby may follow. */
function hasTrackingCue(candidate: TrackingLinkCandidate): boolean {
  return (
    TRACKING_ANCHOR_CUE.test(candidate.text) &&
    !isUnsafeTrackingTarget(candidate.href) &&
    !/un-?subscribe|cancel|review|survey|log-?in|sign-?in|edit/iu.test(
      candidate.text,
    )
  );
}

function finish(
  candidate: TrackingLinkCandidate,
  wrapped: boolean,
  seen: readonly URL[],
  target: URL | null,
  outcome: ResolvedTrackingLink["outcome"],
  detail: string | null,
): ResolvedTrackingLink {
  const trackingNumbers = new Set<string>();
  for (const url of seen)
    for (const number of trackingNumbersInUrl(url.toString()))
      trackingNumbers.add(number);
  const finalUrl = outcome === "resolved" && target ? target.toString() : null;
  return {
    href: candidate.href,
    wrapped,
    outcome,
    finalUrl,
    portalKind: finalUrl ? trackingPortalKind(finalUrl) : null,
    trackingNumbers: [...trackingNumbers],
    orderStatusToken: finalUrl ? shopifyOrderToken(finalUrl) : null,
    detail,
  };
}

/**
 * Unwraps one tracking link. A link that is not a click wrapper is returned
 * as its own target without a request. The resolver stops at the first hop
 * that leaves the wrapper hosts, so it never fetches the merchant or carrier
 * page itself.
 */
export async function resolveTrackingLink(
  candidate: TrackingLinkCandidate,
  ports: TrackingLinkResolverPorts = {},
): Promise<ResolvedTrackingLink> {
  let current: URL;
  try {
    current = validateExternalHttpUrl(candidate.href);
  } catch (error) {
    return finish(
      candidate,
      false,
      [],
      null,
      "refused",
      getErrorMessage(error),
    );
  }
  if (!hasTrackingCue(candidate))
    return finish(
      candidate,
      false,
      [current],
      null,
      "refused",
      "The link is not a tracking link, or names an action Cubby never opens.",
    );
  if (!isClickWrapper(candidate.href))
    return finish(candidate, false, [current], current, "resolved", null);

  // Branded wrappers are often printed as HTTP. Never send their secret over plaintext.
  if (isBrandedSendgrid(current)) current.protocol = "https:";
  const trace = await traceRedirects(
    {
      url: current,
      caller: "link_unwrap",
      entityType: ports.attribution?.entityType,
      entityId: ports.attribution?.entityId,
      runId: ports.attribution?.runId,
      maxHops: MAX_HOPS,
      timeoutMs: ports.timeoutMs ?? HOP_TIMEOUT_MS,
      step: (next) =>
        isUnsafeTrackingTarget(next.toString())
          ? {
              kind: "refuse",
              detail: `The wrapper leads to an action link (${redactTrackingUrl(next.toString())}).`,
            }
          : isClickWrapper(next.toString())
            ? { kind: "follow" }
            : { kind: "stop" },
    },
    { fetcher: ports.fetcher, egress: ports.egress },
  );
  if (trace.attempt) ports.onFetchAttempt?.(trace.attempt);
  return finish(
    candidate,
    true,
    trace.seen,
    trace.target,
    trace.outcome,
    trace.failure,
  );
}
