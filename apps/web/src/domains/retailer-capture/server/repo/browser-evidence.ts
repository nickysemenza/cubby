import {
  BROWSER_EVIDENCE_APPROVAL_MS,
  BROWSER_EVIDENCE_LEASE_MS,
  BROWSER_EVIDENCE_MAX_PAGE,
  BROWSER_EVIDENCE_VERSION,
  singleParcelExcerpt,
  browserEvidenceDestination,
  browserHistoryProfile,
  historyOrderNumber,
  browserEvidenceRunInput,
  browserEvidenceRefusal,
  browserEvidenceUrlMatches,
  type BrowserEvidenceApproval,
  type BrowserEvidenceRequest,
  type BrowserEvidenceResult,
  type HistoryBinding,
  type ParcelReviewAnswer,
  verifiedParcelStatus,
  type BrowserEvidenceResponse,
  type BrowserEvidenceRunInput,
  type BrowserEvidenceTarget,
  type BrowserEvidenceClaim,
} from "@cubby/schemas/browser-repair";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { runStatus } from "@cubby/schemas/run-fields";
import { SHARED_COMMERCE_PLATFORM_DOMAINS } from "@cubby/schemas/values/browser-domains";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { missingOrderWaits } from "~/domains/purchase-import/server/repo/mail-import-run";
import {
  carrierCandidates,
  readBrowserCarrierTarget,
  savedCarrierLink,
} from "~/domains/shipment/server/repo/browser-carrier-target";
import { prioritizeShippedOrders } from "~/domains/shipment/server/repo/recent-orders";
import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, run } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { quietHoursEndAt } from "~/server/machinery/cron-gate/policy";

import type { ActiveGrant } from "../operations/capture-endpoint";
import { isAllowedBrowserHost } from "../policy/browser-policy";
import {
  memberAccounts,
  withGrantFence,
  type AccountRow,
  type CaptureMember,
} from "./grants";
import { unattendedSwitchHint } from "./itemization-switch";
import { findMemberPurchasesByOrder, observedOrderKeys } from "./order-memory";
import { memberOwnsPurchase } from "./purchase-scope";
import { orderStatusOf, readPurchaseStates } from "./purchase-state";
import { lockMemberSettings } from "./settings";

const RETRY_MS = 5 * 60_000;
const ATTEMPT_LIMIT = 3;
const HOUR_MS = 60 * 60_000;
const KIND = "browser_evidence";
const isoAfter = (now: Date, ms: number) =>
  new Date(now.getTime() + ms).toISOString();
const elapsed = (time: string | null, now: Date) =>
  !time || Date.parse(time) <= now.getTime();
export const evidenceRuns = and(
  eq(run.purpose, "background"),
  sql`${run.input}->>'kind' = ${KIND}`,
  notDeleted(run),
  isNull(run.retiredAt),
);

/** The account's purchases. While unattended Runs are allowed, also those at
 * its store that name no account. Ownership is checked beside this. An empty
 * account then needs the member's own pin, and only a check that finds the
 * order shows whose login it is. */
export const atAccountStore = (account: AccountRow) =>
  or(
    eq(
      purchase.vendorAccountId,
      parseEntityId("vendorAccount", account.vendorAccountId),
    ),
    and(
      unattendedSwitchHint,
      isNull(purchase.vendorAccountId),
      eq(purchase.vendorId, parseEntityId("vendor", account.vendorId)),
    ),
  );

/** A store that asked this account for a sign-in or a check is left alone
 * until a later history check there finds an order. */
export function signedInSince(member: CaptureMember, account: AccountRow) {
  const check = alias(run, "found_check");
  const code = account.vendorAccountShortcode;
  const challenge = browserEvidenceRefusal.enum.challenge;
  const challengedAt = sql`(${run.input}->>'challengedAt')::timestamptz AT TIME ZONE 'UTC'`;
  return sql`NOT EXISTS (SELECT 1 FROM ${run} LEFT JOIN ${browserAgentCommand}
      ON ${browserAgentCommand.runId} = ${run.id}
      AND ${inArray(browserAgentCommand.errorCode, ["login_required", "captcha"])}
    WHERE ${notDeleted("Run")}
      AND ${eq(run.ledgerPartyId, parseEntityId("ledgerParty", member.ledgerPartyId))}
      AND ${or(
        eq(
          run.vendorAccountId,
          parseEntityId("vendorAccount", account.vendorAccountId),
        ),
        sql`${run.input}->'admission'->>'vendorAccount' = ${code}`,
        sql`${run.input}->'approval'->>'vendorAccount' = ${code}`,
      )}
      AND (${browserAgentCommand.id} IS NOT NULL
        OR ${run.input}->>'challengedAt' IS NOT NULL
        OR ${run.input}->'result'->>'reason' = ${challenge})
      AND coalesce(${browserAgentCommand.completedAt}, ${challengedAt}, ${run.endedAt}, ${run.updatedAt}) >= ALL (
        SELECT ${check.endedAt} FROM ${run} found_check
        WHERE ${notDeleted("found_check")} AND ${eq(check.ledgerPartyId, member.ledgerPartyId)}
          AND ${eq(check.status, runStatus.enum.completed)}
          AND ${check.input}->'approval'->>'vendorAccount' = ${code}
          AND ${check.input}->'result'->>'orderFound' = 'true'))`;
}

/** Ties a history check to its account, login, history and source record. */
export const orderCheckBinding = (
  account: AccountRow,
  {
    accountIdentityDigest,
    history,
  }: { accountIdentityDigest: string; history: HistoryBinding },
  source: string[],
) =>
  sha256Hex(
    JSON.stringify([
      account.vendorAccountId,
      account.vendorId,
      accountIdentityDigest,
      history.origin,
      history.key,
      ...source,
    ]),
  );

async function accountCoversHistory(
  account: AccountRow,
  history: HistoryBinding,
) {
  const page = new URL(history.origin);
  const covered =
    URL.parse(account.website ?? "")?.origin === page.origin ||
    account.browserDomains.some(
      (domain) => page.hostname === domain || page.hostname === "www." + domain,
    );
  if (!covered) return false;
  const host = page.hostname.replace(/^www\./u, "");
  if (!SHARED_COMMERCE_PLATFORM_DOMAINS.some((domain) => domain === host))
    return true;

  // One origin may serve unrelated stores. The Vendor bookmark can narrow
  // an existing grant, never add a host. Compare locally to Chrome's digest.
  const index = browserHistoryProfile.shape.historyUrl.safeParse(
    account.historyBookmark,
  );
  return (
    index.success &&
    new URL(index.data).origin === page.origin &&
    (await sha256Hex(index.data)) === history.key
  );
}

async function resolveTarget(
  db: Database,
  member: CaptureMember,
  approval: BrowserEvidenceApproval,
  nextPage: number,
  automatic = false,
): Promise<{
  target: BrowserEvidenceTarget;
  binding: string;
  covered: boolean;
} | null> {
  if (approval.kind === "carrier_tracking") {
    const parcel = await readBrowserCarrierTarget(
      db,
      member,
      approval.shipment,
      { origin: approval.origin },
      automatic,
    );
    return (
      parcel && {
        target: parcel.target,
        binding: await sha256Hex(JSON.stringify(parcel.row)),
        covered: parcel.covered,
      }
    );
  }
  if (!approval.history || !automatic) return null;
  const [account] = await memberAccounts(db, member, {
    shortcodes: [approval.vendorAccount],
  });
  if (!account || !(await accountCoversHistory(account, approval.history)))
    return null;

  const vendorId = parseEntityId("vendor", account.vendorId);
  const [purchases, observations] = await Promise.all([
    findMemberPurchasesByOrder(db, member, [vendorId], [approval.orderNumber]),
    observedOrderKeys(db, member, [vendorId], [approval.orderNumber]),
  ]);
  // The approval follows a specific source. Losing that source never
  // converts unattended work into an unscoped history search.
  let source: string[];
  const matches = [...purchases.values()].flat();
  const [match] = matches;
  if (match) {
    if (
      matches.length !== 1 ||
      orderStatusOf(match.state) !== "unitemized" ||
      !(
        await repositoryQueries(db)
          .select({ id: purchase.id })
          .from(purchase)
          .where(
            and(
              eq(purchase.id, parseEntityId("purchase", match.id)),
              atAccountStore(account),
              sql`${purchase.date} >= current_date - 30`,
            ),
          )
      ).length
    )
      return null;
    source = [match.id];
  } else {
    const [wait] = await missingOrderWaits(
      db,
      member,
      account,
      approval.orderNumber,
    );
    if (!wait || observations.size) return null;
    source = [wait.id, wait.checksum];
  }
  const covered =
    observations.size > 0 ||
    [...purchases.values()].some(
      (group) =>
        group.length !== 1 ||
        group.some(({ state }) => orderStatusOf(state) !== "unitemized"),
    );
  return {
    target: {
      kind: "missing_order",
      accountIdentityDigest: approval.accountIdentityDigest,
      orderNumber: approval.orderNumber,
      page: nextPage,
      history: approval.history,
      vendorAccount: approval.vendorAccount,
    },
    binding: await orderCheckBinding(
      account,
      { ...approval, history: approval.history },
      source,
    ),
    covered,
  };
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
  parcelLinks?: ClaimRequest["parcelLinks"],
) {
  const resolved = await resolveTarget(
    db,
    grant.member,
    input.approval,
    input.nextPage,
    input.automatic,
  );
  if (!resolved || resolved.covered || resolved.binding !== input.binding)
    return null;
  const destination = browserEvidenceDestination(resolved.target);
  const settings = await lockMemberSettings(db, grant.member, "share");
  if (!destination || !isAllowedBrowserHost(destination.hostname, settings))
    return null;
  const { target } = resolved;
  if (
    parcelLinks &&
    target.kind === "carrier_tracking" &&
    target.destinationUrl &&
    input.approval.kind === "carrier_tracking"
  ) {
    const sourceUrl = await savedCarrierLink(
      db,
      grant.member,
      input.approval.shipment,
      target.destinationUrl,
      target.trackingNumber,
      parcelLinks === "paths",
    );
    if (sourceUrl) return { ...target, sourceUrl };
  }
  return target;
}

function validHistoryContinuation(
  target: Extract<BrowserEvidenceTarget, { kind: "missing_order" }>,
  result: Extract<BrowserEvidenceResult, { kind: "missing_order" }>,
) {
  if (result.hasNextPage && result.orderFound) return false;
  return (
    result.nextPage ===
    (result.hasNextPage && target.page < BROWSER_EVIDENCE_MAX_PAGE
      ? target.page + 1
      : undefined)
  );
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
}

async function parcelReviewDue(
  db: Database,
  prior: RunRow,
  input: BrowserEvidenceRunInput,
  grant: ActiveGrant,
  now: Date,
) {
  if (input.approval.kind !== "carrier_tracking") return false;
  const result = input.result;
  let hours: number;
  if (prior.status === "completed" && result?.kind === "carrier_tracking") {
    if (result.status === "delivered") return false;
    hours = result.status === "out_for_delivery" ? 1 : 4;
  } else if (prior.status === "failed" && result?.kind === "refused") {
    // Discovery has revalidated this exact binding. A new scan can make an
    // aged-out parcel current again without changing its tracking number.
    if (result.reason === "scope_changed") return true;
    if (result.reason === "permission" || result.reason === "challenge") {
      // A freshly opted-in replacement browser can resume on its own grant.
      if (input.grantId !== grant.grantId || !input.parcelReview) return true;
      hours = 24;
    } else if (result.reason === "redirect" && !input.parcelReview) {
      // A path-only refusal from an older reader can be evaluated immediately.
      return (
        input.grantId === grant.grantId ||
        (prior.endedAt?.getTime() ?? now.getTime()) + HOUR_MS <= now.getTime()
      );
    } else if (
      result.reason === "timeout" ||
      result.reason === "unavailable" ||
      result.reason === "redirect"
    ) {
      // Only consecutive failures of the current reader earn the longer backoff.
      const [previous] =
        input.parcelReview && prior.predecessorRunId
          ? await repositoryQueries(db)
              .select({ id: run.id })
              .from(run)
              .where(
                and(
                  eq(run.id, prior.predecessorRunId),
                  sql`${run.input}->>'parcelReview' = 'true'`,
                  eq(run.status, "failed"),
                  sql`${run.input}->'result'->>'reason' in (${browserEvidenceRefusal.enum.timeout}, ${browserEvidenceRefusal.enum.unavailable}, ${browserEvidenceRefusal.enum.redirect})`,
                ),
              )
              .limit(1)
          : [];
      hours = previous ? 12 : 1;
    } else {
      return false;
    }
  } else if (
    !result &&
    (prior.status === "failed" ||
      (prior.status === "paused_offline" && elapsed(input.approvedUntil, now)))
  ) {
    // Expiry or revocation can finish a Run without a carrier response.
    hours = 1;
  } else {
    return false;
  }
  const finished = prior.endedAt?.getTime() ?? Date.parse(input.approvedUntil);
  return finished + hours * HOUR_MS <= now.getTime();
}

// A newly retained original or purchase, or an expired result-less prior Run,
// can supersede an exhausted load. Safety refusals never reset retries.
async function freshOrderSource(
  tx: Database,
  prior: RunRow,
  input: BrowserEvidenceRunInput,
  grant: ActiveGrant,
  approval: BrowserEvidenceApproval,
  binding: string,
) {
  const before = input.approval;
  if (
    approval.kind !== "missing_order" ||
    before.kind !== "missing_order" ||
    !input.automatic ||
    prior.status !== "failed"
  )
    return false;
  // An expired Run that never recorded a result (e.g. legacy enrollment retired)
  // may be rediscovered under a current history enrollment.
  if (input.result === null) return true;
  if (
    input.result.kind !== "refused" ||
    !["timeout", "unavailable"].includes(input.result.reason) ||
    input.binding === binding ||
    input.grantId !== grant.grantId ||
    before.vendorAccount !== approval.vendorAccount ||
    before.orderNumber !== approval.orderNumber ||
    before.accountIdentityDigest !== approval.accountIdentityDigest ||
    before.history?.origin !== approval.history?.origin ||
    before.history?.key !== approval.history?.key
  )
    return false;
  // A source can become current again after a later source disappears.
  // Its original budget remains spent, including across predecessor Runs.
  const [seen] = await repositoryQueries(tx)
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        eq(run.actorUserId, grant.member.userId),
        eq(run.ledgerPartyId, grant.member.ledgerPartyId),
        sql`${run.input}->>'kind'=${KIND}`,
        sql`${run.input}->'approval'->>'vendorAccount'=${approval.vendorAccount}`,
        sql`${run.input}->'approval'->>'orderNumber'=${approval.orderNumber}`,
        sql`${run.input}->>'binding'=${binding}`,
      ),
    )
    .limit(1);
  return !seen;
}

async function approveBrowserEvidence(
  tx: Database,
  grant: ActiveGrant,
  approval: BrowserEvidenceApproval,
  now: Date,
  parcelReview = false,
  claim?: ClaimRequest,
  again = false,
): Promise<{
  run: BrowserEvidenceClaim["run"] | null;
  state: "waiting" | "already_covered" | "unavailable";
}> {
  const version = BROWSER_EVIDENCE_VERSION;
  const q = repositoryQueries(tx);
  const owner = and(
    eq(run.actorUserId, grant.member.userId),
    eq(run.ledgerPartyId, grant.member.ledgerPartyId),
  );
  const resumeParcel = claim?.resumeParcel;
  const reviewingParcel = parcelReview && approval.kind === "carrier_tracking";
  const target = await resolveTarget(tx, grant.member, approval, 1, true);
  const destination = target && browserEvidenceDestination(target.target);
  if (
    !destination ||
    !target ||
    !isAllowedBrowserHost(
      destination.hostname,
      await lockMemberSettings(tx, grant.member, "share"),
    )
  ) {
    return { run: null, state: "unavailable" };
  }
  if (target.covered) return { run: null, state: "already_covered" };
  const key = await sha256Hex(
    JSON.stringify([
      grant.member.ledgerPartyId,
      approval.kind === "missing_order"
        ? [approval.kind, approval.vendorAccount, approval.orderNumber]
        : [approval.kind, approval.shipment, target.binding],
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
    const shouldRevisit = async () => {
      if (!input.success) return false;
      if (approval.kind === "missing_order") {
        const { result } = input.data;
        const settled =
          result?.kind === "refused"
            ? result.reason === browserEvidenceRefusal.enum.challenge
            : result?.kind === "missing_order" && result.orderFound;
        return (
          (again && settled) ||
          freshOrderSource(
            tx,
            prior,
            input.data,
            grant,
            approval,
            target.binding,
          )
        );
      }
      if (input.data.binding !== target.binding) return false;
      return (
        reviewingParcel && parcelReviewDue(tx, prior, input.data, grant, now)
      );
    };
    const originChanged =
      input.success &&
      prior.status === "paused_offline" &&
      !input.data.leaseUntil &&
      input.data.approval.kind === "carrier_tracking" &&
      approval.kind === "carrier_tracking" &&
      input.data.approval.origin !== approval.origin;
    const repeatReview =
      !!resumeParcel || originChanged || (await shouldRevisit());
    if (repeatReview) predecessorRunId = prior.id;
    // Changing profiles alone cannot reopen an automatic order search.
    if (
      !predecessorRunId &&
      (approval.kind === "missing_order" ||
        (input.success && input.data.binding === target.binding))
    )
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
    status: "paused_offline",
    trigger: "scheduled",
    cause: "scheduled",
    routine: true,
    clientKey,
    predecessorRunId,
    notes:
      approval.kind === "missing_order"
        ? "Browser order discovery"
        : "Browser carrier evidence",
    input: {
      kind: KIND,
      automatic: true,
      ...(reviewingParcel && { parcelReview: true }),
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

type EvidenceSelection = "parcel" | "history";

// Give Chrome a random v4 lease. Persist a v8 UUID derived from the
// lease and the exact saved link when one was used. The dispatch ID
// cannot itself authorize a report.
async function evidenceDispatchId(
  lease: string,
  target?: BrowserEvidenceTarget,
  selection?: EvidenceSelection,
) {
  const source =
    target?.kind === "carrier_tracking" ? target.sourceUrl : undefined;
  const hash = await sha256Hex(
    JSON.stringify([
      lease,
      selection === "history"
        ? "selected-history"
        : selection === "parcel"
          ? ["selected-parcel", source ?? null]
          : (source ?? null),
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
  input: BrowserEvidenceRunInput,
  target?: BrowserEvidenceTarget,
): Promise<EvidenceSelection | "ordinary" | null> {
  if (dispatchId[14] === "4") return dispatchId === lease ? "ordinary" : null;
  if ((await evidenceDispatchId(lease, target)) === dispatchId)
    return "ordinary";
  if (!input.automatic) return null;
  const selection =
    input.approval.kind === "carrier_tracking"
      ? "parcel"
      : input.approval.history
        ? "history"
        : null;
  if (
    selection &&
    (await evidenceDispatchId(lease, target, selection)) === dispatchId
  )
    return selection;
  return null;
}

// The grant lock spans discovery and leasing. Use the same live scope
// for both so a busy profile cannot block the next eligible account.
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

export async function busyEvidenceScopes(
  tx: Database,
  grant: ActiveGrant,
  now: Date,
) {
  const rows = await repositoryQueries(tx)
    .select({
      digest: sql<string | null>`${activeApproval}->>'accountIdentityDigest'`,
      origin: sql<string | null>`${activeApproval}->>'origin'`,
    })
    .from(active)
    .where(activeLease(grant, now));
  return {
    profile: (digest: string) => rows.some((row) => row.digest === digest),
    tracking: (origin: string) =>
      rows.some((row) => row.origin !== null && row.origin === origin),
  };
}

async function claimBrowserEvidence(
  tx: Database,
  grant: ActiveGrant,
  scope: SQL | undefined,
  now: Date,
  parcelReview: boolean,
  parcelLinks?: ClaimRequest["parcelLinks"],
  selection?: EvidenceSelection,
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
        sql`(
          (${activeApproval}->>'origin' is not null and ${activeApproval}->>'origin' = ${approval}->>'origin')
          or ${activeApproval}->>'accountIdentityDigest' = ${approval}->>'accountIdentityDigest'
        )`,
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
    const input =
      parcelReview && parsed.data.approval.kind === "carrier_tracking"
        ? { ...parsed.data, parcelReview: true as const }
        : parsed.data;
    const target = await authorizedTarget(
      tx,
      grant,
      input,
      input.attempts === 0 ? parcelLinks : undefined,
    );
    if (!target || input.attempts >= ATTEMPT_LIMIT) {
      await endAttempt(tx, row, input, now, {
        kind: "refused",
        reason: target ? "timeout" : "scope_changed",
      });
      continue;
    }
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
        ...(input.automatic && { automatic: true as const }),
        run: parseShortcodeFor("run", row.shortcode),
        lease,
        expiresAt,
        target,
      },
    };
  }
  return { action, version, claim: null };
}

type OrderDiscovery = {
  account: AccountRow;
  digest: string;
  history: HistoryBinding;
};

export async function orderDiscoveries(
  tx: Database,
  member: CaptureMember,
  request: Pick<ClaimRequest, "histories">,
): Promise<OrderDiscovery[]> {
  const histories = request.histories ?? [];
  if (!histories.length) return [];
  const rows = await memberAccounts(tx, member, {
    shortcodes: histories.map((profile) => profile.vendorAccount),
  });
  const result: OrderDiscovery[] = [];
  const seen = new Set<string>();
  for (const { vendorAccount, history, accountIdentityDigest } of histories) {
    const account = rows.find(
      (row) => row.vendorAccountShortcode === vendorAccount,
    );
    if (
      !account ||
      seen.has(vendorAccount) ||
      !(await accountCoversHistory(account, history))
    )
      continue;
    seen.add(vendorAccount);
    result.push({ account, history, digest: accountIdentityDigest });
  }
  return result;
}

async function discoverOrders(
  { account, digest, history }: OrderDiscovery,
  tx: Database,
  grant: ActiveGrant,
  now: Date,
  asked = false,
) {
  const vendorAccount = parseShortcodeFor(
    "vendorAccount",
    account.vendorAccountShortcode,
  );
  // A sign-in or a check holds back every Run Cubby would start here. The
  // member's own check may look for an order again to show it is over.
  const again = asked
    ? sql`(${unattendedSwitchHint} and not (${signedInSince(grant.member, account)})
        and coalesce(${run.input}->'result'->>'orderFound' = 'true'
          or ${run.input}->'result'->>'reason' = ${browserEvidenceRefusal.enum.challenge}, false))`
    : sql`false`;
  const candidates = await repositoryQueries(tx)
    .select({ id: purchase.id, orderNumber: purchase.orderId })
    .from(purchase)
    .where(
      and(
        memberOwnsPurchase(grant.member),
        notDeleted(purchase),
        atAccountStore(account),
        sql`${purchase.date} >= current_date - 30`,
        sql`${purchase.orderId} is not null`,
        sql`not exists (select 1 from ${run} where ${run.actorUserId}=${grant.member.userId}
        and ${run.ledgerPartyId}=${grant.member.ledgerPartyId}
        and ${run.input}->>'kind'='browser_evidence'
        and ${run.input}->'approval'->>'vendorAccount'=${account.vendorAccountShortcode}
        and ${run.input}->'approval'->>'orderNumber'=${purchase.orderId}
        and not coalesce((${eq(run.status, "failed")}
          and ${run.input}->>'automatic'='true'
          and (${run.input}->>'result' is null
            or ${run.input}->'result'->>'reason' in (${browserEvidenceRefusal.enum.timeout},${browserEvidenceRefusal.enum.unavailable}))),false)
        and not ${again})`,
      ),
    )
    .orderBy(sql`${purchase.date} desc`, asc(purchase.id));
  const accepts = (number: string) =>
    historyOrderNumber.safeParse(number).success;
  const eligible = candidates.flatMap(({ id, orderNumber }) =>
    orderNumber && accepts(orderNumber) ? [{ id, orderNumber }] : [],
  );
  const states = await readPurchaseStates(
    tx,
    eligible.map(({ id }) => id),
  );
  const incomplete = eligible.flatMap(({ id, orderNumber }) => {
    const state = states.get(id);
    return state && orderStatusOf(state) === "unitemized" ? [orderNumber] : [];
  });
  const waits = await missingOrderWaits(tx, grant.member, account);
  const orders = await prioritizeShippedOrders(tx, [
    ...incomplete,
    ...waits.map(({ orderNumber }) => orderNumber).filter(accepts),
  ]);
  for (const orderNumber of orders)
    if (await requestOrder(orderNumber)) return true;
  return false;
  async function requestOrder(orderNumber: string) {
    const approved = await approveBrowserEvidence(
      tx,
      grant,
      {
        kind: "missing_order",
        orderNumber,
        accountIdentityDigest: digest,
        history,
        vendorAccount,
      },
      now,
      false,
      undefined,
      asked && incomplete.includes(orderNumber),
    );
    return approved.state === "waiting";
  }
}

async function resumeParcelClaim(
  tx: Database,
  grant: ActiveGrant,
  request: Extract<BrowserEvidenceRequest, { action: "claim" }>,
  now: Date,
  owner: SQL | undefined,
  grantScope: SQL,
  parcelReview: boolean,
  trackingOrigins: readonly string[],
): Promise<BrowserEvidenceResponse> {
  const none = {
    action: request.action,
    version: request.version,
    claim: null,
  };
  if (!parcelReview || !request.resumeParcel) return none;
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
        eq(run.shortcode, request.resumeParcel),
        eq(run.status, "failed"),
      ),
    )
    .limit(1);
  const parsed = browserEvidenceRunInput.safeParse(prior?.input);
  if (!parsed.success) return none;
  const { approval, automatic, result } = parsed.data;
  if (
    !automatic ||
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
    true,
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
  if (latest?.code !== request.resumeParcel) return none;
  // Creating a successor retires the retry button's Run. Keep it
  // current if the tracking origin cannot take a lease under this grant lock.
  if ((await busyEvidenceScopes(tx, grant, now)).tracking(resolved.origin))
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
    true,
    request,
  );
  if (resumed.state !== "waiting" || !resumed.run) return none;
  return claimBrowserEvidence(
    tx,
    grant,
    and(owner, grantScope, eq(run.shortcode, resumed.run)),
    now,
    true,
    request.parcelLinks,
    "parcel",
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
  parcelReview: boolean,
): Promise<BrowserEvidenceResponse> {
  const trackingOrigins = request.trackingOrigins ?? [];

  if (request.checkHistory) {
    // No fallback to a different profile or a carrier when this account is
    // idle. Reuse the automatic source and grant checks.
    const { resume, ...profile } = request.checkHistory;
    const none = {
      action: request.action,
      version: request.version,
      claim: null,
    };
    if (request.resumeParcel || request.pendingOnly) return none;
    const scope = and(
      owner,
      grantScope,
      sql`${run.input}->>'automatic' = 'true'`,
      sql`${run.input}->'approval' @> ${JSON.stringify(profile)}::jsonb`,
      resume ? eq(run.shortcode, resume) : undefined,
    );
    const claim = () =>
      claimBrowserEvidence(tx, grant, scope, now, false, undefined, "history");
    const pending = await claim();
    if (resume || pending.claim) return pending;
    if (
      (await busyEvidenceScopes(tx, grant, now)).profile(
        profile.accountIdentityDigest,
      )
    )
      return none;
    const [selected] = await orderDiscoveries(tx, grant.member, {
      histories: [profile],
    });
    return selected && (await discoverOrders(selected, tx, grant, now, true))
      ? claim()
      : none;
  }
  if (request.pendingOnly && request.resumeParcel)
    return { action: request.action, version: request.version, claim: null };
  if (request.resumeParcel)
    return resumeParcelClaim(
      tx,
      grant,
      request,
      now,
      owner,
      grantScope,
      parcelReview,
      trackingOrigins,
    );
  // Never discover new work or lease an unattended case during quiet hours.
  if (quiet)
    return { action: request.action, version: request.version, claim: null };

  const scope = and(
    owner,
    grantScope,
    parcelReview ? undefined : sql`${run.input}->>'parcelReview' is null`,
    sql`(
      (${run.input}->'approval'->>'history' is not null
        and exists (select 1 from jsonb_array_elements(${JSON.stringify(request.histories ?? [])}::jsonb) h where ${run.input}->'approval' @> h))
      or (${run.input}->'approval'->>'origin' in (select jsonb_array_elements_text(${JSON.stringify(trackingOrigins)}::jsonb)))
    )`,
  );
  const pending = await claimBrowserEvidence(
    tx,
    grant,
    scope,
    now,
    parcelReview,
    request.parcelLinks,
  );
  if (pending.claim || request.pendingOnly) return pending;
  const discoveries = await orderDiscoveries(tx, grant.member, request);
  if (!discoveries.length && !trackingOrigins.length) return pending;
  const busy = await busyEvidenceScopes(tx, grant, now);
  const settings = await lockMemberSettings(tx, grant.member, "share");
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
        parcelReview,
        request.parcelLinks,
      ),
    );
  for (const discovery of discoveries) {
    const host = new URL(discovery.history.origin).hostname;
    if (busy.profile(discovery.digest)) {
      if (isAllowedBrowserHost(host, settings)) skippedBusy = true;
      continue;
    }
    if (await discoverOrders(discovery, tx, grant, now)) return claimNext();
  }
  if (!trackingOrigins.length) return finishClaim(pending);
  const allowedOrigins = trackingOrigins.filter((origin) =>
    isAllowedBrowserHost(new URL(origin).hostname, settings),
  );
  const candidates = await carrierCandidates(
    tx,
    grant.member,
    { origins: allowedOrigins },
    parcelReview,
  );
  for (const { code, origin } of candidates) {
    if (!isAllowedBrowserHost(new URL(origin).hostname, settings)) continue;
    if (busy.tracking(origin)) {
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
      parcelReview,
      request,
    );
    if (approved.state === "waiting") return claimNext();
  }
  return finishClaim(pending);
}

/** Direct member authorization or the exact capability advertised by this worker.
 * All state transitions serialize with revocation and with rival tabs/profiles.
 */
export async function handleBrowserEvidence(
  db: Database,
  grant: ActiveGrant,
  request: BrowserEvidenceRequest,
  clock?: Date,
  parcelReview = false,
  review?: (
    id: string,
    number: string,
    excerpt: string,
  ) => Promise<ParcelReviewAnswer>,
): Promise<BrowserEvidenceResponse> {
  if (request.action !== "report" || request.result.kind !== "parcel_page")
    return transition(db, grant, request, clock, parcelReview);
  const { result, version } = request;
  const lease = crypto.randomUUID();
  // Consume the extension lease before inference. Keep network calls outside
  // the transaction and fence the answer again against the live grant.
  const reserved: { id?: string } = {};
  const admitted = await transition(db, grant, request, clock, false, {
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
    false,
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
  parcelReview: boolean,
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
        parcelReview,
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
    // Every outcome below keeps it, also a retry or a source that is gone, and
    // also while these Runs are off.
    const challenged =
      action === "report" &&
      request.result.kind === "refused" &&
      request.result.reason === browserEvidenceRefusal.enum.challenge &&
      parsed.data.approval.kind === "missing_order";
    const input = {
      ...parsed.data,
      ...(challenged && { challengedAt: now.toISOString() }),
    };

    if (
      row.status !== "paused_offline" ||
      !row.dispatchEventId ||
      request.lease[14] !== "4" ||
      !eligibleState(input, now) ||
      elapsed(input.leaseUntil, now)
    )
      return { action, version, accepted: false };
    // Only a source-bound lease needs to look up the exact saved link.
    const direct = await matchEvidenceLease(
      request.lease,
      row.dispatchEventId,
      input,
    );
    if (
      !direct &&
      (row.dispatchEventId[14] === "4" ||
        input.approval.kind !== "carrier_tracking")
    )
      return { action, version, accepted: false };
    const target = await authorizedTarget(
      tx,
      grant,
      input,
      direct ? undefined : "paths",
    );
    const binding =
      direct ??
      (target?.kind === "carrier_tracking" && target.sourceUrl
        ? await matchEvidenceLease(
            request.lease,
            row.dispatchEventId,
            input,
            target,
          )
        : null);
    if (!binding || (quiet && input.automatic && binding === "ordinary"))
      return { action, version, accepted: false };
    if (!target) {
      await endAttempt(tx, row, input, now, {
        kind: "refused",
        reason: "scope_changed",
      });
      return { action, version, accepted: false };
    }
    if (action === "check") return { action, version, accepted: true };

    const saveReport = async (): Promise<BrowserEvidenceResponse> => {
      const result = request.result;
      if (result.kind === "refused") {
        // Try a different saved link only on the first attempt. An empty
        // tracking page can then recover on the carrier's usual route.
        // Keep the same approval, profile, scope and finite retry budget.
        const transient =
          result.reason === "timeout" ||
          ((result.reason === "unavailable" || result.reason === "redirect") &&
            target.kind === "carrier_tracking" &&
            target.sourceUrl !== undefined &&
            target.sourceUrl !== target.destinationUrl) ||
          (input.automatic &&
            target.kind === "missing_order" &&
            (result.reason === "unavailable" ||
              // The client persisted a pause before reporting. Its polls omit
              // this exact profile until the member verifies it again. Keep
              // the current page and spend the existing retry budget.
              (request.profilePaused &&
                ["challenge", "permission", "identity"].includes(
                  result.reason,
                ))));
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
          if (
            request.profilePaused &&
            target.kind === "missing_order" &&
            input.automatic
          )
            return { action, version, accepted: true, retryAfter };
        } else {
          await endAttempt(tx, row, input, now, result);
        }
        return { action, version, accepted: true };
      }

      if (result.kind === "parcel_page") {
        if (
          !internal?.reserved ||
          !input.parcelReview ||
          target.kind !== "carrier_tracking" ||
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
      if (
        (input.parcelReview && !internal) ||
        result.kind !== target.kind ||
        !browserEvidenceUrlMatches(target, result.finalUrl)
      )
        return { action, version, accepted: false };
      if (
        result.kind === "carrier_tracking" &&
        target.kind === "carrier_tracking" &&
        result.trackingNumber === target.trackingNumber
      ) {
        await endAttempt(tx, row, input, now, {
          kind: result.kind,
          status: result.status,
        });
        return { action, version, accepted: true };
      }
      if (
        result.kind === "missing_order" &&
        target.kind === "missing_order" &&
        result.accountIdentityDigest === target.accountIdentityDigest
      ) {
        if (!validHistoryContinuation(target, result))
          return { action, version, accepted: false };
        if (
          !result.orderFound &&
          result.hasNextPage &&
          input.nextPage < BROWSER_EVIDENCE_MAX_PAGE
        ) {
          await q
            .update(run)
            .set({
              dispatchEventId: null,
              input: {
                ...input,
                nextPage: input.nextPage + 1,
                attempts: 0,
                leaseUntil: null,
              },
              updatedAt: now,
            })
            .where(eq(run.id, row.id));
        } else {
          await endAttempt(
            tx,
            row,
            input,
            now,
            result.hasNextPage && !result.orderFound
              ? { kind: "refused", reason: "scan_limit" }
              : {
                  kind: result.kind,
                  orderFound: result.orderFound,
                  pagesRead: input.nextPage,
                },
          );
        }
        return { action, version, accepted: true };
      }
      return { action, version, accepted: false };
    };
    return saveReport();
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
