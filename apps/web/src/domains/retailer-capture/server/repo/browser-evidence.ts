import {
  BROWSER_EVIDENCE_APPROVAL_MS,
  BROWSER_EVIDENCE_LEASE_MS,
  BROWSER_EVIDENCE_VERSION,
  singleParcelExcerpt,
  browserEvidenceDestination,
  browserEvidenceRunInput,
  browserTrackingRefreshIntervalMs,
  browserTrackingStatus,
  browserEvidenceRefusal,
  browserEvidenceUrlMatches,
  type BrowserEvidenceApproval,
  type BrowserEvidenceRequest,
  type ParcelReviewAnswer,
  verifiedParcelStatus,
  type BrowserEvidenceResponse,
  type BrowserEvidenceRunInput,
  type BrowserEvidenceTarget,
  type BrowserEvidenceClaim,
} from "@cubby/schemas/browser-repair";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, asc, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  CARRIER_TRACKING_CHECK,
  carrierCandidates,
  carrierTargetBinding,
  readBrowserCarrierTarget,
  rankCarrierCandidates,
  savedCarrierLink,
} from "~/domains/shipment/server/repo/browser-carrier-target";
import {
  readWorkPriorities,
  verifyBrowserTrackingPriority,
} from "~/domains/work/server/repo/work-priority";
import type { Database } from "~/server/db";
import { browserCompanionGrant } from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { quietHoursEndAt } from "~/server/machinery/cron-gate/policy";

import type { ActiveGrant } from "../operations/capture-endpoint";
import { isForbiddenBrowserHost } from "../policy/browser-policy";
import { withGrantFence, type AccountRow, type CaptureMember } from "./grants";
import { stoppedAccounts } from "./store-stops";

const RETRY_MS = 5 * 60_000;
const ATTEMPT_LIMIT = 3;
const HOUR_MS = 60 * 60_000;
const KIND = "browser_evidence";
const isoAfter = (now: Date, ms: number) =>
  new Date(now.getTime() + ms).toISOString();
const elapsed = (time: string | null, now: Date) =>
  !time || Date.parse(time) <= now.getTime();
const evidenceRuns = and(
  eq(run.purpose, "background"),
  sql`${run.input}->>'kind' = ${KIND}`,
  notDeleted(run),
  isNull(run.retiredAt),
);

/** The store has not asked this account for a sign-in or a check, or has shown
 * since that it is over. */
export const signedInSince = (
  account: Pick<AccountRow, "vendorAccountId"> &
    Partial<Pick<AccountRow, "ledgerPartyId">>,
  forListings = false,
) =>
  sql`NOT EXISTS (SELECT 1 FROM ${stoppedAccounts(forListings, {
    accountId: account.vendorAccountId,
    ledgerPartyId: account.ledgerPartyId,
  })} stopped)`;

async function resolveTarget(
  db: Database,
  member: CaptureMember,
  approval: BrowserEvidenceApproval,
  inspect?: true,
) {
  // Only parcels are checked. An order search from an older browser ends here.
  if (approval.kind !== "carrier_tracking") return null;
  const parcel = await readBrowserCarrierTarget(db, member, approval.shipment, {
    origin: approval.origin,
    inspect,
  });
  return (
    parcel && {
      target: parcel.target,
      eligible: parcel.eligible,
      shipment: approval.shipment,
      lastEventDay: parcel.lastEventDay,
      binding: await carrierTargetBinding(parcel.row),
    }
  );
}

type RunRow = typeof run.$inferSelect;
type ClaimRequest = Extract<BrowserEvidenceRequest, { action: "claim" }>;

function eligibleState(input: BrowserEvidenceRunInput, now: Date) {
  return !input.result && !elapsed(input.approvedUntil, now);
}

/** The same authorization and current source check at claim, before tab work, and before retention. */
async function authorizedTarget(
  db: Database,
  grant: ActiveGrant,
  input: BrowserEvidenceRunInput,
  savedLink = false,
) {
  const resolved = await resolveTarget(db, grant.member, input.approval);
  if (!resolved || resolved.binding !== input.binding) return null;
  const destination = browserEvidenceDestination(resolved.target);
  if (!destination || isForbiddenBrowserHost(destination.hostname)) return null;
  const { target, shipment, lastEventDay } = resolved;
  const diagnostics = { shortcode: shipment, lastEventDay };
  if (savedLink) {
    const sourceUrl = await savedCarrierLink(
      db,
      grant.member,
      shipment,
      target.destinationUrl,
      target.trackingNumber,
    );
    if (sourceUrl) return { target: { ...target, sourceUrl }, diagnostics };
  }
  return {
    target: target as typeof target & { sourceUrl?: string },
    diagnostics,
  };
}

async function endAttempt(
  db: Database,
  row: RunRow,
  input: BrowserEvidenceRunInput,
  now: Date,
  result: NonNullable<BrowserEvidenceRunInput["result"]>,
) {
  await repositoryQueries(db)
    .update(run)
    .set({
      status: result.kind === "refused" ? "failed" : "completed",
      input: { ...input, result, leaseUntil: null, retryAfter: null },
      dispatchEventId: null,
      endedAt: now,
      updatedAt: now,
    })
    .where(eq(run.id, row.id));
  if (
    result.kind === "carrier_tracking" &&
    result.status === browserTrackingStatus.enum.delivered &&
    input.approval.kind === "carrier_tracking" &&
    row.ledgerPartyId
  ) {
    await verifyBrowserTrackingPriority(
      repositoryQueries(db),
      row.ledgerPartyId,
      input.approval.shipment,
    );
  }
}

async function parcelReviewNextAt(
  db: Database,
  prior: RunRow,
  input: BrowserEvidenceRunInput,
  grantId: string | undefined,
  now: Date,
) {
  if (input.approval.kind !== "carrier_tracking") return null;
  const result = input.result;
  let hours: number;
  if (prior.status === "completed" && result?.kind === "carrier_tracking") {
    const interval = browserTrackingRefreshIntervalMs(result.status);
    if (interval === null) return null;
    hours = interval / HOUR_MS;
  } else if (prior.status === "failed" && result?.kind === "refused") {
    // Discovery has revalidated this exact binding. A new scan can make an
    // aged-out parcel current again without changing its tracking number.
    if (result.reason === "scope_changed") return now;
    if (result.reason === "permission" || result.reason === "challenge") {
      // A freshly opted-in replacement browser can resume on its own grant.
      if (grantId && input.grantId !== grantId) return now;
      hours = 24;
    } else if (
      result.reason === "timeout" ||
      result.reason === "unavailable" ||
      result.reason === "redirect"
    ) {
      // Only consecutive failures earn the longer backoff.
      const [previous] = prior.predecessorRunId
        ? await repositoryQueries(db)
            .select({ id: run.id })
            .from(run)
            .where(
              and(
                eq(run.id, prior.predecessorRunId),
                eq(run.status, "failed"),
                sql`${run.input}->'result'->>'reason' in (${browserEvidenceRefusal.enum.timeout}, ${browserEvidenceRefusal.enum.unavailable}, ${browserEvidenceRefusal.enum.redirect})`,
              ),
            )
            .limit(1)
        : [];
      hours = previous ? 12 : 1;
    } else {
      return null;
    }
  } else if (
    !result &&
    (prior.status === "failed" ||
      (prior.status === "paused_offline" && elapsed(input.approvedUntil, now)))
  ) {
    // Expiry or revocation can finish a Run without a carrier response.
    hours = 1;
  } else {
    return null;
  }
  const finished = prior.endedAt?.getTime() ?? Date.parse(input.approvedUntil);
  return new Date(finished + hours * HOUR_MS);
}

async function approveBrowserEvidence(
  tx: Database,
  grant: ActiveGrant,
  approval: Extract<BrowserEvidenceApproval, { kind: "carrier_tracking" }>,
  now: Date,
  selection: { resumeParcel?: ClaimRequest["resumeParcel"]; reason: string },
): Promise<{
  run: BrowserEvidenceClaim["run"] | null;
  state: "waiting" | "already_covered" | "unavailable";
}> {
  const version = BROWSER_EVIDENCE_VERSION;
  const { resumeParcel, reason } = selection;
  const q = repositoryQueries(tx);
  const owner = and(
    eq(run.actorUserId, grant.member.userId),
    eq(run.ledgerPartyId, grant.member.ledgerPartyId),
  );
  const target = await resolveTarget(tx, grant.member, approval);
  const destination = target && browserEvidenceDestination(target.target);
  if (!destination || !target || isForbiddenBrowserHost(destination.hostname)) {
    return { run: null, state: "unavailable" };
  }
  const key = await sha256Hex(
    JSON.stringify([
      grant.member.ledgerPartyId,
      [approval.kind, approval.shipment, target.binding],
    ]),
  );
  const clientKey = `browser-evidence:${key}`;
  const [prior] = await q
    .select()
    .from(run)
    .where(and(eq(run.clientKey, clientKey), owner, evidenceRuns))
    .limit(1);
  if (resumeParcel && prior?.shortcode !== resumeParcel)
    return { run: null, state: "unavailable" };
  let predecessorRunId = null;
  if (prior) {
    const input = browserEvidenceRunInput.safeParse(prior.input);
    const sameParcel = input.success && input.data.binding === target.binding;
    const originChanged =
      input.success &&
      prior.status === "paused_offline" &&
      !input.data.leaseUntil &&
      input.data.approval.kind === "carrier_tracking" &&
      input.data.approval.origin !== approval.origin;
    const nextAt =
      !resumeParcel && !originChanged && sameParcel
        ? await parcelReviewNextAt(tx, prior, input.data, grant.grantId, now)
        : null;
    const repeatReview =
      !!resumeParcel || originChanged || (nextAt !== null && nextAt <= now);
    if (repeatReview) predecessorRunId = prior.id;
    if (!predecessorRunId && sameParcel)
      return { run: null, state: "already_covered" };
    const expired =
      input.success &&
      prior.status === "paused_offline" &&
      elapsed(input.data.approvedUntil, now);
    if (
      !repeatReview &&
      !expired &&
      !["cancelled", "failed"].includes(prior.status)
    )
      return { run: null, state: "unavailable" };
    await q
      .update(run)
      .set({
        clientKey: null,
        ...(originChanged
          ? {
              status: "cancelled" as const,
              dispatchEventId: null,
              endedAt: now,
            }
          : expired
            ? { status: "failed" as const, dispatchEventId: null, endedAt: now }
            : {}),
      })
      .where(eq(run.id, prior.id));
  }
  const created = await insertWithShortcode(tx, "run", {
    actorUserId: grant.member.userId,
    ledgerPartyId: grant.member.ledgerPartyId,
    actorName: grant.memberName,
    actorEmail: "",
    purpose: "background",
    coordinatorModel: null,
    status: "paused_offline",
    trigger: "scheduled",
    cause: "scheduled",
    routine: true,
    clientKey,
    predecessorRunId,
    notes: `Browser carrier evidence. ${reason}`,
    input: {
      kind: KIND,
      automatic: true,
      version,
      grantId: grant.grantId,
      approval,
      binding: target.binding,
      approvedUntil: isoAfter(now, BROWSER_EVIDENCE_APPROVAL_MS),
      attempts: 0,
      nextPage: 1,
      leaseUntil: null,
      retryAfter: null,
      result: null,
    },
  });
  return {
    run: parseShortcodeFor("run", created.shortcode),
    state: "waiting",
  };
}

// Give Chrome a random v4 lease. Persist a v8 UUID derived from the
// lease and the exact saved link when one was used. The dispatch ID
// cannot itself authorize a report.
async function evidenceDispatchId(
  lease: string,
  target?: BrowserEvidenceTarget,
  selection?: "parcel",
) {
  const source = target?.sourceUrl;
  const hash = await sha256Hex(
    JSON.stringify([
      lease,
      selection ? ["selected-parcel", source ?? null] : (source ?? null),
    ]),
  );
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    "8" + hash.slice(13, 16),
    "a" + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join("-");
}

// A member click applies only to its own lease, including the handoff to
// parcel inference. Background retries must still observe quiet hours.
async function matchEvidenceLease(
  lease: string,
  dispatchId: string,
  target?: BrowserEvidenceTarget,
): Promise<"parcel" | "ordinary" | null> {
  if (dispatchId[14] === "4") return dispatchId === lease ? "ordinary" : null;
  if ((await evidenceDispatchId(lease, target)) === dispatchId)
    return "ordinary";
  return (await evidenceDispatchId(lease, target, "parcel")) === dispatchId
    ? "parcel"
    : null;
}

// The grant lock spans discovery and leasing. Use the same live scope
// for both so a busy carrier cannot block the next eligible parcel.
const active = alias(run, "active_evidence");
const activeApproval = sql`${active.input}->'approval'`;
const activeLease = (grant: ActiveGrant, now: Date) =>
  and(
    eq(active.purpose, "background"),
    eq(active.status, "paused_offline"),
    notDeleted(active),
    isNull(active.retiredAt),
    sql`${active.input}->>'kind' = ${KIND}`,
    sql`${active.input}->>'grantId' = ${grant.grantId}`,
    sql`${active.input}->>'leaseUntil' > ${now.toISOString()}`,
  );

async function busyEvidenceOrigins(
  tx: Database,
  grant: ActiveGrant,
  now: Date,
): Promise<ReadonlySet<string>> {
  const rows = await repositoryQueries(tx)
    .select({
      origin: sql<string | null>`${activeApproval}->>'origin'`,
    })
    .from(active)
    .where(activeLease(grant, now));
  return new Set(rows.flatMap((row) => (row.origin ? [row.origin] : [])));
}

async function claimBrowserEvidence(
  tx: Database,
  grant: ActiveGrant,
  scope: SQL | undefined,
  now: Date,
  selection?: "parcel",
  includeShipment?: true,
): Promise<Extract<BrowserEvidenceResponse, { action: "claim" }>> {
  const action = "claim";
  const version = BROWSER_EVIDENCE_VERSION;
  const q = repositoryQueries(tx);
  const approval = sql`${run.input}->'approval'`;
  // The grant is locked for this transaction. A concurrent poll sees its
  // predecessor's lease before it can take another job for that scope.
  const activeScope = q
    .select({ id: active.id })
    .from(active)
    .where(
      and(
        activeLease(grant, now),
        sql`${activeApproval}->>'origin' = ${approval}->>'origin'`,
      ),
    );
  const rows = await q
    .select()
    .from(run)
    .where(
      and(
        scope,
        evidenceRuns,
        eq(run.status, "paused_offline"),
        sql`coalesce(${run.input}->>'leaseUntil', '') <= ${now.toISOString()}`,
        sql`coalesce(${run.input}->>'retryAfter', '') <= ${now.toISOString()}`,
        sql`${run.input}->>'approvedUntil' > ${now.toISOString()}`,
        sql`not exists (${activeScope})`,
      ),
    )
    .orderBy(asc(run.updatedAt), asc(run.id))
    .for("update", { skipLocked: true })
    .limit(10);
  for (const row of rows) {
    const parsed = browserEvidenceRunInput.safeParse(row.input);
    if (!parsed.success || !eligibleState(parsed.data, now)) continue;
    const input = parsed.data;
    const authorized = await authorizedTarget(
      tx,
      grant,
      input,
      input.attempts === 0,
    );
    if (!authorized || input.attempts >= ATTEMPT_LIMIT) {
      await endAttempt(tx, row, input, now, {
        kind: "refused",
        reason: authorized ? "timeout" : "scope_changed",
      });
      continue;
    }
    const { target, diagnostics } = authorized;
    const lease = crypto.randomUUID();
    const expiresAt = isoAfter(now, BROWSER_EVIDENCE_LEASE_MS);
    await q
      .update(run)
      .set({
        input: {
          ...input,
          attempts: input.attempts + 1,
          leaseUntil: expiresAt,
          retryAfter: null,
        },
        dispatchEventId: await evidenceDispatchId(lease, target, selection),
        updatedAt: now,
      })
      .where(eq(run.id, row.id));
    return {
      action,
      version,
      claim: {
        automatic: true,
        run: parseShortcodeFor("run", row.shortcode),
        lease,
        expiresAt,
        target,
        ...(includeShipment && { shipment: diagnostics }),
      },
    };
  }
  return { action, version, claim: null };
}

async function resumeParcelClaim(
  tx: Database,
  grant: ActiveGrant,
  request: Extract<BrowserEvidenceRequest, { action: "claim" }>,
  resumeParcel: NonNullable<ClaimRequest["resumeParcel"]>,
  now: Date,
  owner: SQL | undefined,
  grantScope: SQL,
  trackingOrigins: readonly string[],
): Promise<BrowserEvidenceResponse> {
  const none = {
    action: request.action,
    version: request.version,
    claim: null,
  };
  // An explicit retry is bound to the failed attempt, never the next item in
  // discovery. Re-resolve the current parcel and require its original client key.
  const [prior] = await repositoryQueries(tx)
    .select({ input: run.input })
    .from(run)
    .where(
      and(
        owner,
        grantScope,
        evidenceRuns,
        eq(run.shortcode, resumeParcel),
        eq(run.status, "failed"),
      ),
    )
    .limit(1);
  const parsed = browserEvidenceRunInput.safeParse(prior?.input);
  if (!parsed.success) return none;
  const { approval, result } = parsed.data;
  if (
    approval.kind !== "carrier_tracking" ||
    result?.kind !== "refused" ||
    !["challenge", "permission", "unavailable"].includes(result.reason)
  )
    return none;
  const resolved = await readBrowserCarrierTarget(
    tx,
    grant.member,
    approval.shipment,
    { origin: approval.origin },
  );
  if (!resolved || !trackingOrigins.includes(resolved.origin)) return none;
  const [latest] = await repositoryQueries(tx)
    .select({ code: run.shortcode })
    .from(run)
    .where(
      and(
        owner,
        evidenceRuns,
        sql`${run.input}->'approval'->>'shipment' = ${approval.shipment}`,
      ),
    )
    .orderBy(desc(run.createdAt), desc(run.id))
    .limit(1);
  if (latest?.code !== resumeParcel) return none;
  // Creating a successor retires the retry button's Run. Keep it
  // current if the tracking origin cannot take a lease under this grant lock.
  if ((await busyEvidenceOrigins(tx, grant, now)).has(resolved.origin))
    return none;
  const resumed = await approveBrowserEvidence(
    tx,
    grant,
    {
      kind: "carrier_tracking",
      shipment: approval.shipment,
      origin: resolved.origin,
    },
    now,
    { resumeParcel, reason: "The member retried this parcel." },
  );
  if (resumed.state !== "waiting" || !resumed.run) return none;
  return claimBrowserEvidence(
    tx,
    grant,
    and(owner, grantScope, eq(run.shortcode, resumed.run)),
    now,
    "parcel",
    request.includeShipment,
  );
}

async function discoverEvidence(
  tx: Database,
  grant: ActiveGrant,
  request: Extract<BrowserEvidenceRequest, { action: "claim" }>,
  now: Date,
  owner: SQL | undefined,
  grantScope: SQL,
  quiet: boolean,
): Promise<BrowserEvidenceResponse> {
  const trackingOrigins = request.trackingOrigins ?? [];

  if (request.pendingOnly && request.resumeParcel)
    return { action: request.action, version: request.version, claim: null };
  if (request.resumeParcel)
    return resumeParcelClaim(
      tx,
      grant,
      request,
      request.resumeParcel,
      now,
      owner,
      grantScope,
      trackingOrigins,
    );
  // Never discover new work or lease an unattended case during quiet hours.
  if (quiet)
    return { action: request.action, version: request.version, claim: null };

  const scope = and(
    owner,
    grantScope,
    sql`${run.input}->'approval'->>'origin' in (select jsonb_array_elements_text(${JSON.stringify(trackingOrigins)}::jsonb))`,
  );
  const pending = await claimBrowserEvidence(
    tx,
    grant,
    scope,
    now,
    undefined,
    request.includeShipment,
  );
  if (pending.claim || request.pendingOnly || !trackingOrigins.length)
    return pending;
  const busyOrigins = await busyEvidenceOrigins(tx, grant, now);
  let skippedBusy = false;
  const finishClaim = (result: typeof pending) =>
    skippedBusy && !result.claim ? { ...result, busy: true as const } : result;
  const claimNext = async () =>
    finishClaim(
      await claimBrowserEvidence(
        tx,
        grant,
        scope,
        now,
        undefined,
        request.includeShipment,
      ),
    );
  // A verified browser check may be newer than the shipment's dated scans.
  // Use only the current review's status to rank the parcel. Approval still
  // checks the exact current binding, ownership and cooldown under this lock.
  const deliveryReviews = await repositoryQueries(tx)
    .select({ binding: sql<string>`${run.input}->>'binding'` })
    .from(run)
    .where(
      and(
        owner,
        evidenceRuns,
        eq(run.status, "completed"),
        sql`${run.clientKey} is not null`,
        sql`${run.input}->'approval'->>'kind' = 'carrier_tracking'`,
        sql`${run.input}->'result'->>'status' = ${browserTrackingStatus.enum.out_for_delivery}`,
      ),
    );
  const candidates = await carrierCandidates(tx, grant.member, {
    origins: trackingOrigins,
  });
  const priorities = await readWorkPriorities(
    tx,
    grant.member.ledgerPartyId,
    candidates.map(({ code }) => ({ id: code, check: CARRIER_TRACKING_CHECK })),
    { now },
  );
  const ranked = rankCarrierCandidates(
    candidates,
    new Set(deliveryReviews.map(({ binding }) => binding)),
    priorities,
  );
  for (const { code, origin, outForDelivery, dueEta, boosted } of ranked) {
    if (busyOrigins.has(origin)) {
      skippedBusy = true;
      continue;
    }
    const approved = await approveBrowserEvidence(
      tx,
      grant,
      {
        kind: "carrier_tracking",
        origin,
        shipment: parseShortcodeFor("shipment", code),
      },
      now,
      {
        reason: outForDelivery
          ? "The parcel is out for delivery."
          : dueEta
            ? "The delivery estimate is due or overdue."
            : boosted
              ? "The member moved this check up."
              : "The parcel is recent and still open.",
      },
    );
    if (approved.state === "waiting") return claimNext();
  }
  return finishClaim(pending);
}

/** Read the actual check receipt and its server timing. Chrome-local settings
 * and permission remain device-specific. This never creates or claims work. */
export async function readParcelBrowserChecks(
  db: Database,
  member: CaptureMember,
  code: string,
  now = new Date(),
) {
  const q = repositoryQueries(db);
  const scope = and(
    evidenceRuns,
    eq(run.actorUserId, member.userId),
    eq(run.ledgerPartyId, member.ledgerPartyId),
    sql`${run.input}->'approval'->>'kind' = 'carrier_tracking'`,
    sql`${run.input}->'approval'->>'shipment' = ${code}`,
  );
  const [latest] = await q
    .select()
    .from(run)
    .where(scope)
    .orderBy(desc(run.createdAt), desc(run.id))
    .limit(1);
  const input = browserEvidenceRunInput.safeParse(latest?.input).data;
  if (!latest || !input) return null;
  const resolved = await resolveTarget(db, member, input.approval, true);
  if (!resolved || resolved.binding !== input.binding) return null;
  const result = input.result;
  const [lastSuccess] =
    result?.kind === "carrier_tracking"
      ? [latest]
      : await q
          .select()
          .from(run)
          .where(
            and(
              scope,
              eq(run.status, "completed"),
              sql`${run.input}->>'binding' = ${input.binding}`,
              sql`${run.input}->'result'->>'kind' = 'carrier_tracking'`,
            ),
          )
          .orderBy(desc(run.endedAt), desc(run.id))
          .limit(1);
  const verified = browserEvidenceRunInput.safeParse(lastSuccess?.input).data
    ?.result;
  const pending =
    latest.status === "paused_offline" && !elapsed(input.approvedUntil, now);
  const dueAt = !resolved.eligible
    ? null
    : pending
      ? new Date(
          Math.max(
            now.getTime(),
            Date.parse(input.retryAfter ?? "") || 0,
            Date.parse(input.leaseUntil ?? "") || 0,
          ),
        )
      : await parcelReviewNextAt(db, latest, input, undefined, now);
  const nextPollMs = dueAt ? Math.max(now.getTime(), dueAt.getTime()) : null;
  const quietEnd = nextPollMs === null ? null : quietHoursEndAt(nextPollMs);
  return {
    latest: {
      run: latest.shortcode,
      at: latest.endedAt ?? latest.updatedAt,
      result,
    },
    lastSuccess:
      lastSuccess?.endedAt && verified?.kind === "carrier_tracking"
        ? {
            run: lastSuccess.shortcode,
            at: lastSuccess.endedAt,
            status: verified.status,
          }
        : null,
    nextAt: nextPollMs === null ? null : new Date(quietEnd ?? nextPollMs),
    quietHours: quietEnd !== null,
    pending,
    eligible: resolved.eligible,
  };
}

/** Direct member authorization or the exact capability advertised by this worker.
 * All state transitions serialize with revocation and with rival tabs/profiles.
 */
export async function handleBrowserEvidence(
  db: Database,
  grant: ActiveGrant,
  request: BrowserEvidenceRequest,
  clock?: Date,
  review?: (
    id: string,
    number: string,
    excerpt: string,
  ) => Promise<ParcelReviewAnswer>,
): Promise<BrowserEvidenceResponse> {
  if (request.action !== "report" || request.result.kind !== "parcel_page")
    return transition(db, grant, request, clock);
  const { result, version } = request;
  const lease = crypto.randomUUID();
  // Consume the extension lease before inference. Keep network calls outside
  // the transaction and fence the answer again against the live grant.
  const reserved: { id?: string } = {};
  const admitted = await transition(db, grant, request, clock, {
    lease,
    reserved,
  });
  if (admitted.action !== "report" || !admitted.accepted || !reserved.id)
    return admitted;
  const answer = await review?.(
    reserved.id,
    result.trackingNumber,
    result.excerpt,
  ).catch(() => null);
  const status = verifiedParcelStatus(result, answer);
  const saved = await transition(
    db,
    grant,
    {
      action: "report",
      version,
      lease,
      run: request.run,
      result: status
        ? {
            kind: "carrier_tracking",
            trackingNumber: result.trackingNumber,
            finalUrl: result.finalUrl,
            status,
          }
        : { kind: "refused", reason: "unavailable" },
    },
    clock,
    { lease },
  );
  return saved.action === "report" && saved.accepted
    ? { ...saved, verifiedStatus: status }
    : saved;
}

async function transition(
  db: Database,
  grant: ActiveGrant,
  request: BrowserEvidenceRequest,
  clock: Date | undefined,
  internal?: { lease: string; reserved?: { id?: string } },
): Promise<BrowserEvidenceResponse> {
  const { action, version } = request;
  return withGrantFence(db, grant, async (tx) => {
    const q = repositoryQueries(tx);
    // Grant fencing serializes this installation. This also serializes approvals
    // for the same member and target across different installations.
    await q.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${"browser-evidence:" + grant.member.ledgerPartyId}, 0))`,
    );
    const now = clock ?? new Date();
    const owner = and(
      eq(run.actorUserId, grant.member.userId),
      eq(run.ledgerPartyId, grant.member.ledgerPartyId),
    );
    const grantScope = sql`${run.input}->>'grantId' = ${grant.grantId}`;
    const quiet = quietHoursEndAt(now.getTime()) !== null;
    if (action === "claim")
      return discoverEvidence(
        tx,
        grant,
        request,
        now,
        owner,
        grantScope,
        quiet,
      );
    const [row] = await q
      .select()
      .from(run)
      .where(
        and(eq(run.shortcode, request.run), owner, evidenceRuns, grantScope),
      )
      .for("update")
      .limit(1);
    const parsed = browserEvidenceRunInput.safeParse(row?.input);
    if (!row || !parsed.success) return { action, version, accepted: false };
    const input = parsed.data;
    if (
      row.status !== "paused_offline" ||
      !row.dispatchEventId ||
      request.lease[14] !== "4" ||
      !eligibleState(input, now) ||
      elapsed(input.leaseUntil, now)
    )
      return { action, version, accepted: false };
    // Only a source-bound lease needs to look up the exact saved link.
    const direct = await matchEvidenceLease(request.lease, row.dispatchEventId);
    if (
      !direct &&
      (row.dispatchEventId[14] === "4" ||
        input.approval.kind !== "carrier_tracking")
    )
      return { action, version, accepted: false };
    const target = (await authorizedTarget(tx, grant, input, !direct))?.target;
    const binding =
      direct ??
      (target?.sourceUrl
        ? await matchEvidenceLease(request.lease, row.dispatchEventId, target)
        : null);
    if (!binding || (quiet && binding === "ordinary"))
      return { action, version, accepted: false };
    if (!target) {
      await endAttempt(tx, row, input, now, {
        kind: "refused",
        reason: "scope_changed",
      });
      return { action, version, accepted: false };
    }
    if (action === "check") return { action, version, accepted: true };

    const result = request.result;
    if (result.kind === "refused") {
      // Try a different saved link only on the first attempt. An empty
      // tracking page can then recover on the carrier's usual route.
      // Keep the same approval, profile, scope and finite retry budget.
      const transient =
        result.reason === "timeout" ||
        ((result.reason === "unavailable" || result.reason === "redirect") &&
          target.sourceUrl !== undefined &&
          target.sourceUrl !== target.destinationUrl);
      if (transient && input.attempts < ATTEMPT_LIMIT) {
        const retryAfter = isoAfter(now, RETRY_MS * input.attempts);
        await q
          .update(run)
          .set({
            dispatchEventId: null,
            input: {
              ...input,
              leaseUntil: null,
              retryAfter,
            },
            updatedAt: now,
          })
          .where(eq(run.id, row.id));
      } else {
        await endAttempt(tx, row, input, now, result);
      }
      return { action, version, accepted: true };
    }

    if (result.kind === "parcel_page") {
      if (
        !internal?.reserved ||
        target.trackingNumber !== result.trackingNumber ||
        !singleParcelExcerpt(result.excerpt, result.trackingNumber) ||
        !browserEvidenceUrlMatches(target, result.finalUrl)
      )
        return { action, version, accepted: false };
      await q
        .update(run)
        .set({
          dispatchEventId: await evidenceDispatchId(
            internal.lease,
            target,
            binding === "ordinary" ? undefined : binding,
          ),
          updatedAt: now,
        })
        .where(eq(run.id, row.id));
      internal.reserved.id = row.id;
      return { action, version, accepted: true };
    }
    if (!internal || !browserEvidenceUrlMatches(target, result.finalUrl))
      return { action, version, accepted: false };
    if (result.trackingNumber === target.trackingNumber) {
      await endAttempt(tx, row, input, now, {
        kind: result.kind,
        status: result.status,
      });
      return { action, version, accepted: true };
    }
    return { action, version, accepted: false };
  });
}

/** Clear expired approvals during existing catch-up. Reconnect claims live work directly. */
export async function expireBrowserEvidenceApprovals(
  db: Database,
  now = new Date(),
) {
  const q = repositoryQueries(db);
  const stale = and(
    evidenceRuns,
    eq(run.status, "paused_offline"),
    sql`(
      ${run.input}->>'approvedUntil' <= ${now.toISOString()}
      OR NOT EXISTS (
        SELECT 1 FROM ${browserCompanionGrant}
        WHERE ${browserCompanionGrant.id}::text = ${run.input}->>'grantId'
        AND ${browserCompanionGrant.revokedAt} IS NULL
      )
    )`,
  );
  const expired = await q
    .select({ id: run.id })
    .from(run)
    .where(stale)
    .orderBy(asc(run.updatedAt))
    .limit(50);
  if (!expired.length) return;
  await q
    .update(run)
    .set({
      status: "failed",
      dispatchEventId: null,
      endedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        stale,
        sql`${run.id} = ANY(${uuidArrayParam(expired.map(({ id }) => id))})`,
      ),
    );
}
