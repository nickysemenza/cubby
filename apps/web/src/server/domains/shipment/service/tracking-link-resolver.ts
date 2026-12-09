import type { ShipmentTrackingPortalKind } from "@cubby/schemas/shipment-evidence";
import { getErrorMessage } from "@cubby/shared";
import {
  ExternalFetchError,
  readResponseWithLimit,
  validateExternalHttpUrl,
} from "@cubby/shared/external-fetch";

import {
  isClickWrapper,
  isUnsafeTrackingTarget,
  redactTrackingUrl,
  shopifyOrderToken,
  TRACKING_ANCHOR_CUE,
  trackingNumbersInUrl,
  trackingPortalKind,
} from "~/server/domains/shipment/repo/tracking-portals";

/**
 * Follows an Email's tracking link through its click-tracking wrapper to the
 * page it opens, without ever opening that page. Each hop is a single GET with
 * `redirect: "manual"`, no cookies and no credentials; every target passes the
 * SSRF guard and the action-link blocklist before it is requested. Only a
 * redacted form of any URL leaves this module through `detail` or a log.
 */

const MAX_HOPS = 5;
const HOP_TIMEOUT_MS = 6_000;
const META_REFRESH_BYTES = 64 * 1024;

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
};

/** Whether an anchor's wording is a tracking cue Cubby may follow. */
export function hasTrackingCue(candidate: TrackingLinkCandidate): boolean {
  return (
    TRACKING_ANCHOR_CUE.test(candidate.text) &&
    !isUnsafeTrackingTarget(candidate.href) &&
    !/un-?subscribe|cancel|review|survey|log-?in|sign-?in|edit/iu.test(
      candidate.text,
    )
  );
}

const META_REFRESH =
  /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["']?\s*\d+\s*;\s*url=([^"'>\s]+)/iu;

/** The next hop a wrapper response names, from Location or a meta refresh. */
async function nextHop(response: Response, current: URL): Promise<URL | null> {
  const location = response.headers.get("location");
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    return location ? new URL(location, current) : null;
  }
  if (
    !response.ok ||
    !/html/iu.test(response.headers.get("content-type") ?? "")
  ) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const body = new TextDecoder().decode(
    await readResponseWithLimit(response, META_REFRESH_BYTES).catch(
      () => new Uint8Array(),
    ),
  );
  const refresh = META_REFRESH.exec(body)?.[1]?.replaceAll("&amp;", "&");
  return refresh ? new URL(refresh, current) : null;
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

  const fetcher = ports.fetcher ?? fetch;
  const seen: URL[] = [current];
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    let response: Response;
    try {
      response = await fetcher(current, {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        headers: { Accept: "text/html;q=0.9, */*;q=0.1" },
        signal: AbortSignal.timeout(ports.timeoutMs ?? HOP_TIMEOUT_MS),
      });
    } catch (error) {
      return finish(
        candidate,
        true,
        seen,
        null,
        "failed",
        `Hop ${hop + 1} to ${redactTrackingUrl(current.toString())} failed: ${getErrorMessage(error)}`,
      );
    }
    let next: URL | null;
    try {
      next = await nextHop(response, current);
      if (next) next = validateExternalHttpUrl(next);
    } catch (error) {
      return finish(
        candidate,
        true,
        seen,
        null,
        error instanceof ExternalFetchError ? "refused" : "failed",
        getErrorMessage(error),
      );
    }
    if (!next)
      return finish(
        candidate,
        true,
        seen,
        null,
        "failed",
        `The wrapper answered HTTP ${response.status} without a redirect.`,
      );
    seen.push(next);
    if (isUnsafeTrackingTarget(next.toString()))
      return finish(
        candidate,
        true,
        seen,
        null,
        "refused",
        `The wrapper leads to an action link (${redactTrackingUrl(next.toString())}).`,
      );
    if (!isClickWrapper(next.toString()))
      return finish(candidate, true, seen, next, "resolved", null);
    current = next;
  }
  return finish(
    candidate,
    true,
    seen,
    null,
    "failed",
    `The wrapper exceeded ${MAX_HOPS} redirects.`,
  );
}
