import {
  BROWSER_EVIDENCE_APPROVAL_MS,
  BROWSER_EVIDENCE_LEASE_MS,
  BROWSER_EVIDENCE_MAX_PAGE,
  BROWSER_EVIDENCE_VERSION,
  browserEvidenceDestination,
  browserEvidenceRunInput,
  browserEvidenceUrlMatches,
  type BrowserEvidenceApproval,
  type BrowserEvidenceRequest,
  type BrowserEvidenceResponse,
  type BrowserEvidenceRunInput,
  type BrowserEvidenceTarget,
} from "@cubby/schemas/browser-repair";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { browserHostMatchesDomain } from "@cubby/shared/browser-domains";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, asc, eq, isNull, sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db";
import { browserCompanionGrant } from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/schema";
import { readBrowserCarrierTarget } from "~/server/domains/shipment/repo/browser-carrier-target";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { quietHoursEndAt } from "~/server/machinery/cron-gate/policy";

import type { ActiveGrant } from "../operations/capture-endpoint";
import { isAllowedBrowserHost } from "../policy/browser-policy";
import { memberAccounts, withGrantFence, type CaptureMember } from "./grants";
import { findMemberPurchasesByOrder, observedOrderKeys } from "./order-memory";
import { lockMemberSettings } from "./settings";

const RETRY_MS = 5 * 60_000;
const ATTEMPT_LIMIT = 3;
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

async function resolveTarget(
  db: Database,
  member: CaptureMember,
  approval: BrowserEvidenceApproval,
  nextPage: number,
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
      approval.carrier,
    );
    return (
      parcel && {
        target: parcel.target,
        binding: await sha256Hex(JSON.stringify(parcel.row)),
        covered: parcel.covered,
      }
    );
  }
  const [account] = await memberAccounts(db, member, {
    shortcodes: [approval.vendorAccount],
  });
  if (!account) return null;
  const hosts = [
    ...account.browserDomains,
    URL.parse(account.website ?? "")?.hostname.replace(/^www\./u, ""),
  ];
  if (
    !hosts.some(
      (host) =>
        host &&
        browserHostMatchesDomain("www.ebay.com", host) &&
        browserHostMatchesDomain(host, "ebay.com"),
    )
  )
    return null;
  const vendorId = parseEntityId("vendor", account.vendorId);
  const [purchases, observations] = await Promise.all([
    findMemberPurchasesByOrder(db, member, [vendorId], [approval.orderNumber]),
    observedOrderKeys(db, member, [vendorId], [approval.orderNumber]),
  ]);
  return {
    target: {
      kind: "missing_order",
      accountIdentityDigest: approval.accountIdentityDigest,
      orderNumber: approval.orderNumber,
      page: nextPage,
    },
    binding: await sha256Hex(
      JSON.stringify([
        account.vendorAccountId,
        account.vendorId,
        approval.accountIdentityDigest,
      ]),
    ),
    covered: purchases.size > 0 || observations.size > 0,
  };
}

type RunRow = typeof run.$inferSelect;

function eligibleState(input: BrowserEvidenceRunInput, now: Date) {
  return !input.result && !elapsed(input.approvedUntil, now);
}

/** The same authorization and current source check at claim, before tab work, and before retention. */
async function authorizedTarget(
  db: Database,
  grant: ActiveGrant,
  input: BrowserEvidenceRunInput,
) {
  const resolved = await resolveTarget(
    db,
    grant.member,
    input.approval,
    input.nextPage,
  );
  if (!resolved || resolved.covered || resolved.binding !== input.binding)
    return null;
  const destination = browserEvidenceDestination(resolved.target);
  const settings = await lockMemberSettings(db, grant.member, "share");
  return destination && isAllowedBrowserHost(destination.hostname, settings)
    ? resolved.target
    : null;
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

async function approveBrowserEvidence(
  tx: Database,
  grant: ActiveGrant,
  approval: BrowserEvidenceApproval,
  now: Date,
): Promise<Extract<BrowserEvidenceResponse, { action: "approve" }>> {
  const action = "approve";
  const version = BROWSER_EVIDENCE_VERSION;
  const q = repositoryQueries(tx);
  const owner = and(
    eq(run.actorUserId, grant.member.userId),
    eq(run.ledgerPartyId, grant.member.ledgerPartyId),
  );
  const target = await resolveTarget(tx, grant.member, approval, 1);
  const destination = target && browserEvidenceDestination(target.target);
  if (
    !destination ||
    !target ||
    !isAllowedBrowserHost(
      destination.hostname,
      await lockMemberSettings(tx, grant.member, "share"),
    )
  ) {
    return { action, version, run: null, state: "unavailable" };
  }
  if (target.covered)
    return { action, version, run: null, state: "already_covered" };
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
  if (prior) {
    const input = browserEvidenceRunInput.safeParse(prior.input);
    const active = ["running", "paused", "paused_offline"].includes(
      prior.status,
    );
    const expired =
      input.success &&
      prior.status === "paused_offline" &&
      elapsed(input.data.approvedUntil, now);
    if (
      input.success &&
      input.data.grantId === grant.grantId &&
      input.data.binding === target.binding &&
      ((active && !expired) || prior.status === "completed")
    ) {
      return {
        action,
        version,
        run: parseShortcodeFor("run", prior.shortcode),
        state: prior.status === "completed" ? "already_covered" : "waiting",
      };
    }
    if (!expired && !["cancelled", "failed"].includes(prior.status))
      return { action, version, run: null, state: "unavailable" };
    await q
      .update(run)
      .set({
        clientKey: null,
        ...(expired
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
    notes:
      approval.kind === "missing_order"
        ? "Browser order discovery"
        : "Browser carrier evidence",
    input: {
      kind: KIND,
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
    action,
    version,
    run: parseShortcodeFor("run", created.shortcode),
    state: "waiting",
  };
}

async function claimBrowserEvidence(
  tx: Database,
  grant: ActiveGrant,
  scope: SQL | undefined,
  now: Date,
): Promise<Extract<BrowserEvidenceResponse, { action: "claim" }>> {
  const action = "claim";
  const version = BROWSER_EVIDENCE_VERSION;
  const q = repositoryQueries(tx);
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
      ),
    )
    .orderBy(asc(run.updatedAt), asc(run.id))
    .for("update", { skipLocked: true })
    .limit(10);
  for (const row of rows) {
    const parsed = browserEvidenceRunInput.safeParse(row.input);
    if (!parsed.success || !eligibleState(parsed.data, now)) continue;
    const input = parsed.data;
    const target = await authorizedTarget(tx, grant, input);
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
        dispatchEventId: lease,
        updatedAt: now,
      })
      .where(eq(run.id, row.id));
    return {
      action,
      version,
      claim: {
        run: parseShortcodeFor("run", row.shortcode),
        lease,
        expiresAt,
        target,
      },
    };
  }
  return { action, version, claim: null };
}

/** Direct member authorization or the exact capability advertised by this worker.
 * All state transitions serialize with revocation and with rival tabs/profiles.
 */
export async function handleBrowserEvidence(
  db: Database,
  grant: ActiveGrant,
  request: BrowserEvidenceRequest,
  clock?: Date,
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

    if (action === "approve")
      return approveBrowserEvidence(tx, grant, request.approval, now);

    const grantScope = sql`${run.input}->>'grantId' = ${grant.grantId}`;
    const quiet = quietHoursEndAt(now.getTime()) !== null;
    if (action === "claim")
      return quiet
        ? { action, version, claim: null }
        : claimBrowserEvidence(tx, grant, and(owner, grantScope), now);

    const [row] = await q
      .select()
      .from(run)
      .where(
        and(
          eq(run.shortcode, request.run),
          owner,
          evidenceRuns,
          action === "cancel" || action === "preview" ? undefined : grantScope,
        ),
      )
      .for("update")
      .limit(1);
    const parsed = browserEvidenceRunInput.safeParse(row?.input);
    if (action === "preview") {
      if (!row || !parsed.success) return { action, version, preview: null };
      const input = parsed.data;
      const state =
        row.status === "cancelled"
          ? "cancelled"
          : input.result?.kind === "refused"
            ? "refused"
            : input.result
              ? "finished"
              : elapsed(input.approvedUntil, now)
                ? "expired"
                : row.status === "failed"
                  ? "refused"
                  : row.status === "paused"
                    ? "paused"
                    : "waiting";
      return {
        action,
        version,
        preview: { kind: input.approval.kind, state, result: input.result },
      };
    }
    if (!row || !parsed.success) return { action, version, accepted: false };
    const input = parsed.data;

    if (action === "pause") {
      const from = request.paused ? "paused_offline" : "paused";
      if (row.status !== from || !eligibleState(input, now))
        return { action, version, accepted: false };
      if (!request.paused && !(await authorizedTarget(tx, grant, input)))
        return { action, version, accepted: false };
      await q
        .update(run)
        .set({
          status: request.paused ? "paused" : "paused_offline",
          dispatchEventId: null,
          input: { ...input, attempts: 0, leaseUntil: null, retryAfter: null },
          updatedAt: now,
        })
        .where(eq(run.id, row.id));
      return { action, version, accepted: true };
    }

    if (action === "cancel") {
      if (
        input.result ||
        !["paused_offline", "running", "paused"].includes(row.status)
      )
        return { action, version, accepted: false };
      await q
        .update(run)
        .set({
          status: "cancelled",
          dispatchEventId: null,
          input: { ...input, leaseUntil: null, retryAfter: null },
          updatedAt: now,
          endedAt: now,
        })
        .where(eq(run.id, row.id));
      return { action, version, accepted: true };
    }

    if (
      quiet ||
      row.status !== "paused_offline" ||
      row.dispatchEventId !== request.lease ||
      !eligibleState(input, now) ||
      elapsed(input.leaseUntil, now)
    )
      return { action, version, accepted: false };
    const target = await authorizedTarget(tx, grant, input);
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
      if (result.reason === "timeout" && input.attempts < ATTEMPT_LIMIT) {
        await q
          .update(run)
          .set({
            dispatchEventId: null,
            input: {
              ...input,
              leaseUntil: null,
              retryAfter: isoAfter(now, RETRY_MS * input.attempts),
            },
            updatedAt: now,
          })
          .where(eq(run.id, row.id));
      } else {
        await endAttempt(tx, row, input, now, result);
      }
      return { action, version, accepted: true };
    }

    if (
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
