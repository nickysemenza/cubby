import { type ActorContext, buildActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  userId,
} from "@cubby/schemas/identifiers";
import type {
  FetchShipmentTrackingLinksInput,
  FetchShipmentTrackingLinksOut,
  RecordShipmentEvidenceInput,
  ShipmentTrackingLinkOutcome,
} from "@cubby/schemas/shipment-evidence";
import { fetchShipmentTrackingLinksInput } from "@cubby/schemas/shipment-evidence";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type {
  WebFetchAttempt,
  WebFetchProbeOut,
} from "@cubby/schemas/web-fetch";

import { readRetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { retainedTrackingLinks } from "~/domains/purchase-import/server/repo/mail-rule-evidence";
import { datedDeliveryEstimate } from "~/domains/shipment/server/repo/estimate";
import { recordTrackingPageEvidence } from "~/domains/shipment/server/repo/evidence";
import {
  claimDueTrackingLinks,
  readTrackingMessage,
  readDiscoveredTrackingMessage,
  storeResolvedTracking,
  purchaseCode,
  emailShipmentAnchor,
  getTrackingLink,
  listTrackingLinks,
  recordTrackingLinkCheck,
  registerTrackingLinks,
  shipmentForTrackingNumbers,
  shipmentIdForShortcode,
  trackingLinkScope,
  trackingLinkNumbers,
  trackingReferences,
  pageParcelTarget,
  trackingFetchAttribution,
  trackingLinkOut,
  trackingLinkOwnerUser,
  type TrackingLinkRow,
} from "~/domains/shipment/server/repo/tracking-links";
import {
  isBrandedSendgrid,
  redactTrackingUrl,
  TRACKING_LINK_LIFETIME_MS,
} from "~/domains/shipment/server/repo/tracking-portals";
import { merchantTracking } from "~/domains/shipment/server/service/merchant-tracking";
import {
  resolveTrackingLink,
  type TrackingLinkResolverPorts,
} from "~/domains/shipment/server/service/tracking-link-resolver";
import {
  readTrackingPage,
  type TrackingPageParcel,
  type TrackingPageScraperPorts,
} from "~/domains/shipment/server/service/tracking-page-scraper";
import { householdLocalDate } from "~/lib/household-date";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { createLogger } from "~/server/observability/log";

/**
 * Public tracking pages linked from retained Emails: unwrap and register them,
 * then poll each on its decaying schedule and record what the page states
 * through shipment evidence intake as a `tracking_page` capture.
 */

const log = createLogger("shipment.tracking_links");

const MAX_EMAIL_LINKS = 3;
const MAX_CAPTURE_CHARS = 200_000;

type TrackingLinkPorts = TrackingLinkResolverPorts &
  Omit<TrackingPageScraperPorts, "usage"> & {
    /** False disables the model fallback (and its usage). */
    modelFallback?: boolean;
  };

type Unwrapped = FetchShipmentTrackingLinksOut["unwrapped"][number];
type Polled = FetchShipmentTrackingLinksOut["polled"][number];

/**
 * Unwraps an Email's tracking links and registers the allowlisted public
 * pages they open. Carrier pages and anything outside the allowlist are
 * reported but never registered.
 */
async function registerEmailTrackingLinks(
  db: Database,
  emailId: string,
  ports: TrackingLinkPorts = {},
): Promise<Unwrapped[]> {
  const message = await readTrackingMessage(db, emailId);
  if (!message?.orderMailId) return [];
  const [mail] = await readRetainedMail(db, {
    ledgerPartyIds: [message.ledgerPartyId],
    orderMailIds: [message.orderMailId],
  });
  if (!mail) return [];
  const unwrapped: Unwrapped[] = [];
  type Registration = Parameters<typeof registerTrackingLinks>[1][number];
  type TrackingAnchor = Awaited<ReturnType<typeof shipmentForTrackingNumbers>>;
  const register = new Map<
    string,
    {
      portalKind: Registration["portalKind"];
      matched: NonNullable<TrackingAnchor>[];
    }
  >();
  const anchor = await emailShipmentAnchor(db, emailId);
  const proofs = new Map(
    (message.signals?.resolvedTracking ?? []).map((proof) => [
      proof.order + ":" + proof.number,
      proof,
    ]),
  );

  let checked = true;
  for (const candidate of retainedTrackingLinks(mail).slice(
    0,
    MAX_EMAIL_LINKS,
  )) {
    const resolved = await resolveTrackingLink(candidate, {
      ...ports,
      attribution: {
        entityType: "email",
        entityId: parseShortcodeFor("email", message.shortcode),
      },
    });
    if (resolved.outcome === "failed") checked = false;
    const wrapper = resolved.wrapped ? new URL(candidate.href) : null;
    if (
      wrapper &&
      isBrandedSendgrid(wrapper) &&
      resolved.finalUrl &&
      message.signals &&
      ((wrapper.hostname === "link.order.homedepot.com" &&
        new URL(resolved.finalUrl).hostname.endsWith(".homedepot.com")) ||
        (wrapper.hostname.endsWith(".sendcutsend.com") &&
          new URL(resolved.finalUrl).hostname === "app.sendcutsend.com"))
    ) {
      const found = await merchantTracking(
        resolved.finalUrl,
        message.sender ?? "",
        message.orderKeys ?? [],
        ports.fetcher,
      );
      if (found === null) checked = false;
      for (const proof of found ?? []) {
        proofs.set(proof.order + ":" + proof.number, proof);
        if (!resolved.trackingNumbers.includes(proof.number))
          resolved.trackingNumbers.push(proof.number);
      }
    }
    unwrapped.push({
      href: redactTrackingUrl(resolved.href),
      outcome: resolved.outcome,
      finalUrl: resolved.finalUrl ? redactTrackingUrl(resolved.finalUrl) : null,
      portalKind: resolved.portalKind,
      trackingNumbers: resolved.trackingNumbers,
      detail: resolved.detail,
    });
    if (resolved.finalUrl && resolved.portalKind) {
      // A number the unwrap reveals names its Shipment outright.
      const tracked = await shipmentForTrackingNumbers(
        db,
        resolved.trackingNumbers,
      );
      const page = register.get(resolved.finalUrl) ?? {
        portalKind: resolved.portalKind,
        matched: [],
      };
      if (tracked) page.matched.push(tracked);
      register.set(resolved.finalUrl, page);
    }
  }
  await registerTrackingLinks(
    db,
    [...register].map(([url, { portalKind, matched }]) => {
      const [first] = matched;
      return {
        url,
        portalKind,
        emailId,
        shipmentId: first
          ? matched.every((match) => match.shipmentId === first.shipmentId)
            ? first.shipmentId
            : null
          : anchor.shipmentId,
        purchaseId: first
          ? matched.every((match) => match.purchaseId === first.purchaseId)
            ? first.purchaseId
            : null
          : anchor.purchaseId,
      };
    }),
  );
  if (message.signals && proofs.size <= 50) {
    await storeResolvedTracking(
      db,
      emailId,
      mail.rawChecksum,
      message.signals,
      [...proofs.values()],
      checked,
    );
  }
  return unwrapped;
}

/**
 * Discovery's best-effort registration for one newly retained related Email:
 * only an Email whose structured signals list tracking links is unwrapped,
 * and no failure ever reaches the discovery page.
 */
export async function registerDiscoveredTrackingLinks(
  db: Database,
  input: { ledgerPartyId: string; orderMailId: string },
  ports: TrackingLinkPorts = {},
): Promise<void> {
  try {
    const row = await readDiscoveredTrackingMessage(db, input);
    if (
      !row?.signals?.trackingLinks.length ||
      row.signals.trackingLinksChecked ||
      !row.receivedAt ||
      Date.now() - row.receivedAt.getTime() > TRACKING_LINK_LIFETIME_MS
    )
      return;
    await registerEmailTrackingLinks(db, row.id, ports);
  } catch {
    // SILENT: tracking pages are an optional enrichment; the Email imports without them.
  }
}

/** One page parcel as an evidence packet, or null when it states nothing dated. */
function parcelEvidence(
  parcel: TrackingPageParcel,
  shipmentCode: string | null,
): RecordShipmentEvidenceInput["shipments"][number] | null {
  const { trackingNumber } = parcel;
  const observations: RecordShipmentEvidenceInput["shipments"][number]["observations"] =
    [];
  const base = {
    location: null,
    carrierId: null,
    carrierName: parcel.carrierName,
    trackingNumber,
  };
  if (parcel.status && parcel.eventDay)
    observations.push({
      ...base,
      sourceEventKey: `${parcel.status}:${parcel.eventDay}`,
      kind: parcel.status,
      time: { kind: "date", value: parcel.eventDay },
      timeBasis: "stated_event",
      rawStatus: parcel.rawStatus,
    });
  const expected = datedDeliveryEstimate(
    parcel.expectedFrom,
    parcel.expectedUntil,
  );
  if (expected && parcel.status !== "delivered")
    observations.push({
      ...base,
      ...expected,
      rawStatus: parcel.expectedText ?? parcel.rawStatus,
    });
  if (!observations.length) return null;
  if (!trackingNumber && !shipmentCode) return null;
  return {
    shipmentId: trackingNumber
      ? null
      : parseShortcodeFor("shipment", shipmentCode!),
    sourceShipmentKey: null,
    distinctPackageEvidence: null,
    carrierId: null,
    carrierName: parcel.carrierName,
    trackingNumber,
    extraTrackingNumbers: [],
    purpose: "incoming",
    observations,
  };
}

/** Fetches one registered page now, records its parcels and reschedules it. */
async function pollTrackingLink(
  db: Database,
  link: TrackingLinkRow,
  ports: TrackingLinkPorts & {
    actor?: ActorContext;
    /** An admin replay ignores the daily Browser Run budget and cooldowns. */
    bypassBudget?: boolean;
  } = {},
  now = new Date(),
): Promise<Polled> {
  const started = Date.now();
  const scoped = await trackingLinkScope(db, link);
  const owner = await trackingLinkOwnerUser(db, link.emailId);
  const attribution = await trackingFetchAttribution(db, {
    shipmentId: scoped.shipmentId,
    emailId: link.emailId,
  });
  const actor =
    ports.actor ??
    (owner ? buildActorContext(userId.parse(owner.userId), "system") : null);
  const finish = async (
    outcome: ShipmentTrackingLinkOutcome,
    detail: string | null,
    recorded: {
      shipmentIds: Polled["shipmentIds"];
      insertedObservations: number;
      delivered: boolean;
    } = {
      shipmentIds: [],
      insertedObservations: 0,
      delivered: false,
    },
  ): Promise<Polled> => {
    const durationMs = Date.now() - started;
    detail = detail?.replaceAll(link.url, redactTrackingUrl(link.url)) ?? null;
    let shipmentId = scoped.shipmentId;
    if (!link.shipmentId && shipmentId && !recorded.shipmentIds.length) {
      const fresh = await trackingLinkScope(db, link);
      if (
        fresh.shipmentId !== shipmentId ||
        fresh.purchaseId !== scoped.purchaseId
      )
        shipmentId = null;
    }
    const updated = await recordTrackingLinkCheck(
      db,
      link,
      {
        outcome,
        delivered: recorded.delivered,
        error:
          outcome === "observed" || outcome === "no_change" ? null : detail,
        durationMs,
        shipmentId,
      },
      now,
    );
    return {
      url: redactTrackingUrl(link.url),
      outcome,
      shipmentIds: recorded.shipmentIds,
      insertedObservations: recorded.insertedObservations,
      durationMs,
      detail: updated
        ? detail
        : "The link changed. Its newer check schedule was preserved.",
    };
  };
  if (!actor)
    return finish("error", "The link has no owning member to record as.");
  const readOutcome = async (): Promise<Parameters<typeof finish>> => {
    try {
      const known = await trackingLinkNumbers(db, scoped);
      const target = scoped.shipmentId
        ? known.find((row) => row.id === scoped.shipmentId)
        : null;
      if (
        scoped.shipmentId &&
        (!target ||
          (scoped.purchaseId && scoped.purchaseId !== target.purchaseId))
      )
        return [
          "no_match",
          "The linked shipment is no longer on this purchase.",
        ];
      const today = householdLocalDate(now);
      const reading = await readTrackingPage(
        {
          url: link.url,
          expectedNumbers: known.flatMap(trackingReferences),
          trackingless: !!target && !trackingReferences(target).length,
          today,
          entityType: attribution?.entityType ?? null,
          entityId: attribution?.entityId ?? null,
          bypassBudget: ports.bypassBudget,
          replayTarget: { kind: "tracking_link", trackingLinkId: link.id },
        },
        {
          ...ports,
          usage:
            ports.modelFallback === false
              ? null
              : {
                  db,
                  ...aiCallOwner(actor),
                  operation: "tracking-page-extraction",
                },
        },
      );
      if (reading.outcome !== "read") {
        return [reading.outcome, reading.detail];
      }
      // A single URL can show several boxes. Require dated evidence for
      // the linked box before accepting any separately identified sibling.
      const rows = reading.parcels.flatMap((parcel) => {
        const destination = target
          ? pageParcelTarget(known, target, parcel)
          : null;
        if (target && !destination) return [];
        const packet = parcelEvidence(
          parcel,
          target && reading.parcels.length === 1 ? target.shortcode : null,
        );
        return packet ? [{ packet, destination }] : [];
      });
      if (target && !rows.some((row) => row.destination?.id === target.id))
        return [
          "no_match",
          "No dated update uniquely identifies the linked parcel. Check its tracking numbers and any shared references.",
        ];
      const packets = rows.map((row) => row.packet);
      if (!packets.length) {
        return [
          "no_match",
          "The page states no dated status or estimate for a known parcel.",
        ];
      }
      const purchase = scoped.purchaseId
        ? await purchaseCode(db, scoped.purchaseId)
        : null;
      if (scoped.purchaseId && !purchase)
        return ["no_match", "The linked purchase is no longer available."];
      const result = await recordTrackingPageEvidence(
        db,
        {
          source: {
            kind: "tracking_page",
            url: redactTrackingUrl(reading.finalUrl),
            externalKey: `tracking-link:${link.id}`,
            capturedAt: now.toISOString(),
            content: reading.content.slice(0, MAX_CAPTURE_CHARS),
          },
          purchaseId: purchase,
          shipments: packets,
        },
        // A tracking-page capture is never a Run's write; the member records it.
        { ...actor, runId: null },
        {
          link,
          scope: { ...scoped },
          target: target ?? null,
          destinations: rows.map((row) => row.destination),
        },
      );
      if (!result.shipmentIds.length)
        return ["no_match", "The page did not resolve to a current parcel."];
      const delivered =
        !result.unresolvedPackages.length &&
        rows.length === reading.parcels.length &&
        reading.parcels.every(
          (parcel) => parcel.status === "delivered" && parcel.eventDay !== null,
        );
      // The one Shipment the page's evidence landed on now owns the link.
      if (!scoped.shipmentId && result.shipmentIds.length === 1) {
        const recorded = await shipmentIdForShortcode(
          db,
          result.shipmentIds[0]!,
        );
        if (recorded) scoped.shipmentId = parseEntityId("shipment", recorded);
      }
      return [
        result.insertedObservations ? "observed" : "no_change",
        `Read via ${reading.via}.`,
        {
          shipmentIds: result.shipmentIds,
          insertedObservations: result.insertedObservations,
          delivered,
        },
      ];
    } catch (error) {
      // SILENT: the redacted failure is retained on the link as lastError.
      return ["error", getErrorMessage(error).slice(0, 500)];
    }
  };
  return finish(...(await readOutcome()));
}

/**
 * Polls due links for the hourly worker, bounded by count and wall time.
 * A failed link check leaves its schedule intact and the batch continues.
 */
export async function pollDueTrackingLinks(
  db: Database,
  options: { limit?: number; budgetMs?: number; now?: Date } = {},
  ports: TrackingLinkPorts = {},
): Promise<Polled[]> {
  const now = options.now ?? new Date();
  const deadline = Date.now() + (options.budgetMs ?? 90_000);
  const due = await claimDueTrackingLinks(db, now, options.limit ?? 6);
  const polled: Polled[] = [];
  for (const link of due) {
    if (Date.now() > deadline) break;
    const started = Date.now();
    try {
      polled.push(await pollTrackingLink(db, link, ports, now));
    } catch (error) {
      const url = redactTrackingUrl(link.url);
      const durationMs = Date.now() - started;
      const detail = getErrorMessage(error)
        .replaceAll(link.url, url)
        .slice(0, 500);
      log.warn("tracking_link_poll_failed", {
        linkId: link.id,
        errorName: error instanceof Error ? error.name : "Unknown",
      });
      try {
        await recordTrackingLinkCheck(
          db,
          link,
          {
            outcome: "error",
            delivered: false,
            error: detail,
            durationMs,
            shipmentId: null,
          },
          now,
        );
      } catch (recordError) {
        log.warn("tracking_link_poll_failure_record_failed", {
          linkId: link.id,
          errorName:
            recordError instanceof Error ? recordError.name : "Unknown",
        });
      }
      polled.push({
        url,
        outcome: "error",
        shipmentIds: [],
        insertedObservations: 0,
        durationMs,
        detail,
      });
    }
  }
  return polled;
}

/**
 * An admin replay of one registered tracking link: re-reads its URL from the
 * row (never from the attempt log) and polls it now, outside the schedule and
 * the daily Browser Run budget. A closed link is not reopened.
 */
async function replayTrackingLink(
  db: Database,
  trackingLinkId: string,
  actor: ActorContext,
  ports: TrackingLinkPorts = {},
): Promise<Polled | null> {
  const link = await getTrackingLink(db, trackingLinkId);
  if (!link || link.status !== "active") return null;
  return pollTrackingLink(db, link, {
    ...ports,
    bypassBudget: true,
    ...(!link.emailId && { actor }),
  });
}

/** The console's replay: the poll's outcome with the fetch attempt it made. */
export async function replayTrackingLinkProbe(
  db: Database,
  trackingLinkId: string,
  actor: ActorContext,
): Promise<WebFetchProbeOut> {
  let attempt: WebFetchAttempt | null = null;
  const polled = await replayTrackingLink(db, trackingLinkId, actor, {
    onFetchAttempt: (seen) => {
      attempt = seen;
    },
  });
  if (!polled)
    throw createAppError(
      "WEB_FETCH_REFUSED",
      "The tracking link is gone or closed, so it is not polled again.",
    );
  return {
    attempt,
    trackingPoll: {
      outcome: polled.outcome,
      insertedObservations: polled.insertedObservations,
      detail: polled.detail,
    },
  };
}

/**
 * On-demand unwrap and poll for one Email or Shipment, ignoring the schedule
 * but never reopening a closed link.
 */
export async function fetchShipmentTrackingLinks(
  db: Database,
  raw: FetchShipmentTrackingLinksInput,
  actor: ActorContext,
  ports: TrackingLinkPorts = {},
): Promise<FetchShipmentTrackingLinksOut> {
  const input = fetchShipmentTrackingLinksInput.parse(raw);
  let unwrapped: Unwrapped[] = [];
  let where: Parameters<typeof listTrackingLinks>[1];
  if (input.emailId) {
    const emailId = await resolveOrThrow(db, "email", input.emailId);
    unwrapped = await registerEmailTrackingLinks(db, emailId, ports);
    where = { emailId };
  } else {
    where = {
      shipmentId: await resolveOrThrow(db, "shipment", input.shipmentId!),
    };
  }
  const rows = await listTrackingLinks(db, where);
  const polled: Polled[] = [];
  if (input.poll)
    for (const link of rows.filter((row) => row.status === "active"))
      polled.push(
        await pollTrackingLink(db, link, {
          ...ports,
          ...(!link.emailId && { actor }),
        }),
      );
  return {
    unwrapped,
    links: await trackingLinkOut(
      db,
      polled.length ? await listTrackingLinks(db, where) : rows,
    ),
    polled,
  };
}
