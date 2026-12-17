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
import { and, eq, sql } from "drizzle-orm";

import { readRetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { retainedTrackingLinks } from "~/domains/purchase-import/server/repo/mail-rule-evidence";
import { datedDeliveryEstimate } from "~/domains/shipment/server/repo/estimate";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import {
  claimDueTrackingLinks,
  TRACKING_LINK_LIFETIME_MS,
  emailShipmentAnchor,
  getTrackingLink,
  listTrackingLinks,
  recordTrackingLinkCheck,
  registerTrackingLinks,
  shipmentForTrackingNumbers,
  shipmentIdForShortcode,
  trackingLinkNumbers,
  trackingFetchAttribution,
  trackingLinkOut,
  trackingLinkOwnerUser,
  type TrackingLinkRow,
} from "~/domains/shipment/server/repo/tracking-links";
import { redactTrackingUrl } from "~/domains/shipment/server/repo/tracking-portals";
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
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email as emailTable,
  purchase as purchaseTable,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/**
 * Public tracking pages linked from retained Emails: unwrap and register them,
 * then poll each on its decaying schedule and record what the page states
 * through shipment evidence intake as a `tracking_page` capture.
 */

const MAX_EMAIL_LINKS = 3;
const MAX_CAPTURE_CHARS = 200_000;

export type TrackingLinkPorts = TrackingLinkResolverPorts &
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
): Promise<{ unwrapped: Unwrapped[]; links: TrackingLinkRow[] }> {
  const [message] = await getDb(db)
    .select({
      shortcode: emailTable.shortcode,
      sender: emailTable.sender,
      orderKeys: emailTable.orderKeys,
      signals: emailTable.structuredSignals,
      orderMailId: emailTable.orderMailId,
      ledgerPartyId: emailTable.ledgerPartyId,
    })
    .from(emailTable)
    .where(
      and(
        eq(emailTable.id, parseEntityId("email", emailId)),
        notDeleted(emailTable),
      ),
    )
    .limit(1);
  if (!message?.orderMailId) return { unwrapped: [], links: [] };
  const [mail] = await readRetainedMail(db, {
    ledgerPartyIds: [message.ledgerPartyId],
    orderMailIds: [message.orderMailId],
  });
  if (!mail) return { unwrapped: [], links: [] };
  const unwrapped: Unwrapped[] = [];
  const register: Parameters<typeof registerTrackingLinks>[1][number][] = [];
  const anchor = await emailShipmentAnchor(db, emailId);
  const proofs = new Map(
    (message.signals?.resolvedTracking ?? []).map((proof) => [
      proof.order + ":" + proof.number,
      proof,
    ]),
  );
  const initialSize = proofs.size;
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
    if (resolved.wrapped && resolved.finalUrl && message.signals) {
      for (const proof of await merchantTracking(
        resolved.finalUrl,
        message.sender ?? "",
        message.orderKeys ?? [],
        ports.fetcher,
      )) {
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
      register.push({
        url: resolved.finalUrl,
        portalKind: resolved.portalKind,
        emailId,
        shipmentId: tracked?.shipmentId ?? anchor.shipmentId,
        purchaseId: tracked?.purchaseId ?? anchor.purchaseId,
      });
    }
  }
  if (message.signals && proofs.size > initialSize && proofs.size <= 50) {
    await getDb(db)
      .update(emailTable)
      .set({
        structuredSignals: {
          ...message.signals,
          resolvedTracking: [...proofs.values()],
        },
        updatedAt: sql`${emailTable.updatedAt}`,
      })
      .where(
        and(
          eq(emailTable.id, parseEntityId("email", emailId)),
          eq(emailTable.checksum, mail.rawChecksum),
          eq(emailTable.mailKeysChecksum, mail.rawChecksum),
          eq(emailTable.structuredSignals, message.signals),
          notDeleted(emailTable),
        ),
      );
  }
  const links = await registerTrackingLinks(db, register);
  return { unwrapped, links };
}

/**
 * Discovery's best-effort registration for one newly retained related Email:
 * only an Email whose structured signals list tracking links is unwrapped,
 * and no failure ever reaches the discovery page.
 */
export async function registerDiscoveredTrackingLinks(
  db: Database,
  input: { ledgerPartyId: string; orderMailId: string },
): Promise<void> {
  try {
    const [row] = await getDb(db)
      .select({
        id: emailTable.id,
        signals: emailTable.structuredSignals,
        receivedAt: emailTable.receivedAt,
      })
      .from(emailTable)
      .where(
        and(
          eq(emailTable.orderMailId, input.orderMailId),
          eq(
            emailTable.ledgerPartyId,
            parseEntityId("ledgerParty", input.ledgerPartyId),
          ),
          notDeleted(emailTable),
        ),
      )
      .limit(1);
    if (
      !row?.signals?.trackingLinks.length ||
      (row.receivedAt &&
        Date.now() - row.receivedAt.getTime() > TRACKING_LINK_LIFETIME_MS)
    )
      return;
    await registerEmailTrackingLinks(db, row.id);
  } catch {
    // SILENT: tracking pages are an optional enrichment; the Email imports without them.
  }
}

/** One page parcel as an evidence packet, or null when it states nothing dated. */
function parcelEvidence(
  parcel: TrackingPageParcel,
  target: { trackingNumber: string | null; shipmentCode: string | null },
): RecordShipmentEvidenceInput["shipments"][number] | null {
  const trackingNumber = parcel.trackingNumber ?? target.trackingNumber;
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
  if (!trackingNumber && !target.shipmentCode) return null;
  return {
    shipmentId: trackingNumber
      ? null
      : parseShortcodeFor("shipment", target.shipmentCode!),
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
  const anchor =
    link.emailId && (!link.shipmentId || !link.purchaseId)
      ? await emailShipmentAnchor(db, link.emailId)
      : { shipmentId: null, purchaseId: null };
  const scoped = {
    ...link,
    shipmentId:
      link.shipmentId ??
      (anchor.shipmentId ? parseEntityId("shipment", anchor.shipmentId) : null),
    purchaseId:
      link.purchaseId ??
      (anchor.purchaseId ? parseEntityId("purchase", anchor.purchaseId) : null),
  };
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
    await recordTrackingLinkCheck(
      db,
      link,
      {
        outcome,
        delivered: recorded.delivered,
        error:
          outcome === "observed" || outcome === "no_change" ? null : detail,
        durationMs,
        shipmentId: scoped.shipmentId,
      },
      now,
    );
    return {
      url: redactTrackingUrl(link.url),
      outcome,
      shipmentIds: recorded.shipmentIds,
      insertedObservations: recorded.insertedObservations,
      durationMs,
      detail,
    };
  };
  if (!actor)
    return finish("error", "The link has no owning member to record as.");
  try {
    const known = await trackingLinkNumbers(db, scoped);
    const today = householdLocalDate(now);
    const reading = await readTrackingPage(
      {
        url: link.url,
        expectedNumbers: known.flatMap((row) => row.trackingNumber ?? []),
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
    if (reading.outcome !== "read")
      return finish(reading.outcome, reading.detail);
    const only = known.length === 1 ? known[0]! : null;
    const packets = reading.parcels.flatMap(
      (parcel) =>
        parcelEvidence(parcel, {
          trackingNumber:
            reading.parcels.length === 1
              ? (only?.trackingNumber ?? null)
              : null,
          shipmentCode:
            reading.parcels.length === 1 ? (only?.shortcode ?? null) : null,
        }) ?? [],
    );
    if (!packets.length)
      return finish(
        "no_match",
        "The page states no dated status or estimate for a known parcel.",
      );
    const purchase = scoped.purchaseId
      ? await purchaseCode(db, scoped.purchaseId)
      : null;
    const result = await recordShipmentEvidence(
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
      capturingActor(actor),
    );
    const delivered = reading.parcels.every(
      (parcel) => parcel.status === "delivered" && parcel.eventDay !== null,
    );
    // The one Shipment the page's evidence landed on now owns the link.
    if (!scoped.shipmentId && result.shipmentIds.length === 1) {
      const recorded = await shipmentIdForShortcode(db, result.shipmentIds[0]!);
      if (recorded) scoped.shipmentId = parseEntityId("shipment", recorded);
    }
    return finish(
      result.insertedObservations ? "observed" : "no_change",
      `Read via ${reading.via}.`,
      {
        shipmentIds: result.shipmentIds,
        insertedObservations: result.insertedObservations,
        delivered,
      },
    );
  } catch (error) {
    // SILENT: the redacted failure is retained on the link as lastError.
    return finish("error", getErrorMessage(error).slice(0, 500));
  }
}

/** A tracking-page capture is never a Run's write; the member records it. */
function capturingActor(actor: ActorContext): ActorContext {
  return { ...actor, runId: null };
}

async function purchaseCode(db: Database, purchaseId: string) {
  const [row] = await getDb(db)
    .select({ shortcode: purchaseTable.shortcode })
    .from(purchaseTable)
    .where(
      and(
        eq(purchaseTable.id, parseEntityId("purchase", purchaseId)),
        notDeleted(purchaseTable),
      ),
    )
    .limit(1);
  return row ? parseShortcodeFor("purchase", row.shortcode) : null;
}

/**
 * Polls due links for the hourly worker, bounded by count and wall time.
 * Never throws: one failing page only reschedules that link.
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
    polled.push(await pollTrackingLink(db, link, ports, now));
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
    unwrapped = (await registerEmailTrackingLinks(db, emailId, ports))
      .unwrapped;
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
