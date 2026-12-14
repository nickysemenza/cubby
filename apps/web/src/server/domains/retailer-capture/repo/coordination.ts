import type {
  BrowserHandoff,
  BrowserTaskFailureReason,
  BrowserTaskKind,
  BrowserTaskReportInput,
  BrowserTaskReportOut,
} from "@cubby/schemas/browser-companion";
import {
  parseShortcodeFor,
  type VendorAccountId,
} from "@cubby/schemas/identifiers";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from "drizzle-orm";

import type { Database } from "~/server/db";
import { browserCaptureCoordination } from "~/server/db/browser-companion-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { vendorAccount } from "~/server/generated/entity-table-definitions.gen";
import { vendor } from "~/server/generated/identity-storage-tables.gen";

import { vendorDomainsOf } from "../policy/browser-policy";
import type { CaptureMember } from "./grants";

/** How long one browser holds a claim before another may take the target. */
const CLAIM_TTL_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A completed task whose gap is still open waits this long before retrying. */
const STILL_OPEN_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const SKIPPED_COOLDOWN_MS = DAY_MS;
const MAX_FAILURE_COOLDOWN_MS = DAY_MS;
/** Runner rows with nothing pending are dropped after this long. */
const STALE_ROW_MS = 7 * DAY_MS;

export type TaskCandidate = {
  kind: BrowserTaskKind;
  targetEntityId: string;
  targetKey: string;
  targetShortcode: string;
  url: string;
  /** The host the landed page must still be on. */
  expectedHost: string;
  /** For `order_detail`: the order number the landed page must show. */
  expectedOrderId: string | null;
  vendorAccountId: VendorAccountId | null;
  /** What a sign-in hold on this target pauses; see {@link accountPauseScope}. */
  pauseScopeKey: string;
};

/**
 * A sign-in or CAPTCHA hold pauses everything behind the same login: the
 * member's VendorAccount when the target has one, otherwise the retailer's
 * registrable domain (an accountless Product page).
 */
export const accountPauseScope = (vendorAccountId: string) =>
  `account:${vendorAccountId}`;
export const domainPauseScope = (domain: string) => `domain:${domain}`;

type CoordinationRow = typeof browserCaptureCoordination.$inferSelect;

const memberScope = (member: CaptureMember) =>
  eq(browserCaptureCoordination.ledgerPartyId, member.ledgerPartyId);

/** Serializes one member's claims across every connected browser. */
async function lockMemberRunner(db: Database, member: CaptureMember) {
  await repositoryQueries(db).execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${"browser-runner:" + member.ledgerPartyId}::text, 0))`,
  );
}

/**
 * Page loads issued to this member across all of its browsers in the rolling
 * last day. Each claim appends to its target's `claimHistory`, which outlives
 * the claim, so a settled or abandoned task still counts and re-issuing the
 * same target counts every time.
 */
async function claimsInLastDay(
  db: Database,
  member: CaptureMember,
  now: Date,
): Promise<number> {
  const since = new Date(now.getTime() - DAY_MS);
  const [row] = await repositoryQueries(db)
    .select({
      count: sql<number>`coalesce(sum((SELECT count(*) FROM unnest(${browserCaptureCoordination.claimHistory}) AS issued WHERE issued > ${since.toISOString()}::timestamp)), 0)::int`,
    })
    .from(browserCaptureCoordination)
    .where(memberScope(member));
  return row?.count ?? 0;
}

/** Scopes (accounts or domains) paused by a sign-in hold. */
async function pausedScopes(
  db: Database,
  member: CaptureMember,
): Promise<Set<string>> {
  const rows = await repositoryQueries(db)
    .selectDistinct({ key: browserCaptureCoordination.pauseScopeKey })
    .from(browserCaptureCoordination)
    .where(
      and(
        memberScope(member),
        eq(browserCaptureCoordination.status, "needs_human"),
      ),
    );
  return new Set(rows.map((row) => row.key));
}

export type ClaimResult =
  | { kind: "claimed"; row: CoordinationRow; candidate: TaskCandidate }
  | { kind: "daily_cap" }
  | { kind: "no_gaps" }
  | { kind: "paused" };

/**
 * Issue one expiring claim on the first eligible candidate: never a target
 * another browser holds, one in cooldown, or one whose account waits on a
 * sign-in. Runs inside the caller's transaction.
 */
export async function claimNextTask(
  db: Database,
  member: CaptureMember,
  grantId: string,
  candidates: readonly TaskCandidate[],
  dailyCap: number,
  now = new Date(),
): Promise<ClaimResult & { claimsToday: number }> {
  await lockMemberRunner(db, member);
  const q = repositoryQueries(db);
  await q
    .delete(browserCaptureCoordination)
    .where(
      and(
        memberScope(member),
        eq(browserCaptureCoordination.status, "active"),
        lt(
          browserCaptureCoordination.updatedAt,
          new Date(now.getTime() - STALE_ROW_MS),
        ),
      ),
    );
  const claimsToday = await claimsInLastDay(db, member, now);
  if (claimsToday >= dailyCap) return { kind: "daily_cap", claimsToday };
  if (!candidates.length) return { kind: "no_gaps", claimsToday };
  const paused = await pausedScopes(db, member);
  const open = candidates.filter(
    (candidate) => !paused.has(candidate.pauseScopeKey),
  );
  if (!open.length) return { kind: "paused", claimsToday };
  const existing = await q
    .select()
    .from(browserCaptureCoordination)
    .where(
      and(
        memberScope(member),
        inArray(
          browserCaptureCoordination.targetKey,
          open.map((candidate) => candidate.targetKey),
        ),
      ),
    );
  const byKey = new Map(
    existing.map((row) => [`${row.targetKind}:${row.targetKey}`, row]),
  );
  for (const candidate of open) {
    const row = byKey.get(`${candidate.kind}:${candidate.targetKey}`);
    if (row) {
      if (row.status === "needs_human") continue;
      if (row.claimExpiresAt && row.claimExpiresAt > now) continue;
      if (row.cooldownUntil && row.cooldownUntil > now) continue;
    }
    const claimExpiresAt = new Date(now.getTime() + CLAIM_TTL_MS);
    const since = new Date(now.getTime() - DAY_MS);
    const [claimed] = await q
      .insert(browserCaptureCoordination)
      .values({
        ledgerPartyId: member.ledgerPartyId,
        vendorAccountId: candidate.vendorAccountId,
        targetKind: candidate.kind,
        targetEntityId: candidate.targetEntityId,
        targetKey: candidate.targetKey,
        claimedByGrantId: grantId,
        claimExpiresAt,
        lastClaimedAt: now,
        claimHistory: [now],
        pauseScopeKey: candidate.pauseScopeKey,
        expectedHost: candidate.expectedHost,
        expectedUrl: candidate.url,
        expectedOrderId: candidate.expectedOrderId,
        status: "active",
        attemptCount: 1,
      })
      .onConflictDoUpdate({
        target: [
          browserCaptureCoordination.ledgerPartyId,
          browserCaptureCoordination.targetKind,
          browserCaptureCoordination.targetKey,
        ],
        set: {
          vendorAccountId: candidate.vendorAccountId,
          claimedByGrantId: grantId,
          claimExpiresAt,
          lastClaimedAt: now,
          // Drop loads older than the window, then record this one.
          claimHistory: sql`array_append(ARRAY(SELECT issued FROM unnest(${browserCaptureCoordination.claimHistory}) AS issued WHERE issued > ${since.toISOString()}::timestamp), ${now.toISOString()}::timestamp)`,
          pauseScopeKey: candidate.pauseScopeKey,
          // The claim records exactly the page it issues: a clip answering
          // it is revalidated against these, server-side.
          expectedHost: candidate.expectedHost,
          expectedUrl: candidate.url,
          expectedOrderId: candidate.expectedOrderId,
          status: "active",
          reason: null,
          cooldownUntil: null,
          attemptCount: sql`${browserCaptureCoordination.attemptCount} + 1`,
          updatedAt: now,
        },
      })
      .returning();
    return { kind: "claimed", row: claimed!, candidate, claimsToday };
  }
  return { kind: "no_gaps", claimsToday };
}

/** The claim this browser holds, if it is still live. */
export async function readHeldClaim(
  db: Database,
  member: CaptureMember,
  grantId: string,
  coordinationId: string,
  now = new Date(),
): Promise<CoordinationRow | null> {
  const [row] = await repositoryQueries(db)
    .select()
    .from(browserCaptureCoordination)
    .where(
      and(
        memberScope(member),
        eq(browserCaptureCoordination.id, coordinationId),
        eq(browserCaptureCoordination.claimedByGrantId, grantId),
        gt(browserCaptureCoordination.claimExpiresAt, now),
      ),
    )
    .for("update");
  return row ?? null;
}

/**
 * Mark this browser's live claim as answered by a page held for review (or
 * not the claimed page): reporting it completed then parks it as held.
 */
export async function markClaimHeld(
  db: Database,
  member: CaptureMember,
  grantId: string,
  coordinationId: string,
  now = new Date(),
): Promise<void> {
  await repositoryQueries(db)
    .update(browserCaptureCoordination)
    .set({ reason: "held_for_review", updatedAt: now })
    .where(
      and(
        memberScope(member),
        eq(browserCaptureCoordination.id, coordinationId),
        eq(browserCaptureCoordination.claimedByGrantId, grantId),
        eq(browserCaptureCoordination.status, "active"),
        gt(browserCaptureCoordination.claimExpiresAt, now),
      ),
    );
}

const failureCooldown = (attempts: number) =>
  Math.min(
    60 * 60 * 1000 * 2 ** Math.max(0, attempts - 1),
    MAX_FAILURE_COOLDOWN_MS,
  );

/**
 * Settle a held claim. A completion is accepted only after the caller
 * re-derived whether the gap is still open; a sign-in hold pauses its whole
 * scope (the account, or the retailer domain of an accountless target) and is
 * announced once per scope. The member's runner lock serializes the check
 * against concurrent holds; a unique index is the backstop.
 */
export async function settleClaim(
  db: Database,
  member: CaptureMember,
  row: CoordinationRow,
  report: BrowserTaskReportInput,
  stillEligible: boolean,
  now = new Date(),
  options: { heldForReview?: boolean } = {},
): Promise<BrowserTaskReportOut> {
  const q = repositoryQueries(db);
  const released = {
    claimedByGrantId: null,
    claimExpiresAt: null,
    updatedAt: now,
  } as const;
  const where = eq(browserCaptureCoordination.id, row.id);
  // A page that read back as a receipt Cubby held for the member's review
  // parks the target with that reason until the member decides, whether the
  // browser reported it completed or (as it does) failed `held_for_review`.
  if (
    options.heldForReview &&
    (report.outcome === "completed" || report.outcome === "failed")
  ) {
    await q
      .update(browserCaptureCoordination)
      .set({
        ...released,
        status: "cooldown",
        reason: "held_for_review",
        cooldownUntil: new Date(now.getTime() + SKIPPED_COOLDOWN_MS),
      })
      .where(where);
    return {
      accepted: true,
      stillEligible: false,
      status: "cooldown",
      heldForReview: true,
    };
  }
  switch (report.outcome) {
    case "completed": {
      if (!stillEligible) {
        await q
          .update(browserCaptureCoordination)
          .set({
            ...released,
            status: "active",
            reason: null,
            cooldownUntil: null,
          })
          .where(where);
        // Only this target closes. Another browser's sign-in or CAPTCHA
        // hold on the same account or domain stays until the member resumes
        // that scope or captures the held target by hand: a completion
        // racing in from a page loaded before the hold proves nothing about
        // the login now.
        return {
          accepted: true,
          stillEligible: false,
          status: "closed",
          heldForReview: false,
        };
      }
      await q
        .update(browserCaptureCoordination)
        .set({
          ...released,
          status: "cooldown",
          reason: null,
          cooldownUntil: new Date(now.getTime() + STILL_OPEN_COOLDOWN_MS),
        })
        .where(where);
      return {
        accepted: true,
        stillEligible: true,
        status: "cooldown",
        heldForReview: false,
      };
    }
    case "needs_human": {
      await lockMemberRunner(db, member);
      const alreadyAnnounced =
        (
          await q
            .select({ id: browserCaptureCoordination.id })
            .from(browserCaptureCoordination)
            .where(
              and(
                memberScope(member),
                eq(browserCaptureCoordination.pauseScopeKey, row.pauseScopeKey),
                eq(browserCaptureCoordination.status, "needs_human"),
                isNotNull(browserCaptureCoordination.notifiedAt),
              ),
            )
            .limit(1)
        ).length > 0;
      await q
        .update(browserCaptureCoordination)
        .set({
          ...released,
          status: "needs_human",
          reason: report.reason ?? "login_required",
          notifiedAt: alreadyAnnounced ? null : now,
          cooldownUntil: null,
        })
        .where(where);
      return {
        accepted: true,
        stillEligible,
        status: "needs_human",
        heldForReview: false,
      };
    }
    case "failed":
    case "skipped": {
      const wait =
        report.outcome === "skipped"
          ? SKIPPED_COOLDOWN_MS
          : failureCooldown(row.attemptCount);
      await q
        .update(browserCaptureCoordination)
        .set({
          ...released,
          status: "cooldown",
          reason:
            report.reason ?? (report.outcome === "failed" ? "other" : null),
          cooldownUntil: new Date(now.getTime() + wait),
        })
        .where(where);
      return {
        accepted: true,
        stillEligible,
        status: "cooldown",
        heldForReview: false,
      };
    }
  }
}

/** A member's capture or explicit resume lifts a scope's holds. */
async function clearScopeHolds(
  db: Database,
  member: CaptureMember,
  scopeKey: string,
) {
  await repositoryQueries(db)
    .update(browserCaptureCoordination)
    .set({
      status: "active",
      reason: null,
      notifiedAt: null,
      cooldownUntil: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        memberScope(member),
        eq(browserCaptureCoordination.pauseScopeKey, scopeKey),
        eq(browserCaptureCoordination.status, "needs_human"),
      ),
    );
}

/** Resume the account or domain behind one handoff. */
export async function resumeHandoff(
  db: Database,
  member: CaptureMember,
  coordinationId: string,
): Promise<boolean> {
  const [row] = await repositoryQueries(db)
    .select()
    .from(browserCaptureCoordination)
    .where(
      and(
        memberScope(member),
        eq(browserCaptureCoordination.id, coordinationId),
        eq(browserCaptureCoordination.status, "needs_human"),
      ),
    )
    .limit(1);
  if (!row) return false;
  await clearScopeHolds(db, member, row.pauseScopeKey);
  return true;
}

/**
 * The member's open sign-in handoffs, one per paused scope (the announced
 * hold represents its account or domain).
 */
export async function listHandoffs(
  db: Database,
  member: CaptureMember,
): Promise<BrowserHandoff[]> {
  const rows = await repositoryQueries(db)
    .select({
      id: browserCaptureCoordination.id,
      vendorAccountId: browserCaptureCoordination.vendorAccountId,
      targetKind: browserCaptureCoordination.targetKind,
      pauseScopeKey: browserCaptureCoordination.pauseScopeKey,
      reason: browserCaptureCoordination.reason,
      createdAt: browserCaptureCoordination.updatedAt,
      notifiedAt: browserCaptureCoordination.notifiedAt,
      vendorAccountShortcode: vendorAccount.shortcode,
      vendorName: vendor.name,
      website: vendor.website,
      browserDomains: vendor.browserDomains,
    })
    .from(browserCaptureCoordination)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, browserCaptureCoordination.vendorAccountId),
        isNull(vendorAccount.deletedAt),
      ),
    )
    .leftJoin(vendor, eq(vendor.id, vendorAccount.vendorId))
    .where(
      and(
        memberScope(member),
        eq(browserCaptureCoordination.status, "needs_human"),
      ),
    )
    .orderBy(
      sql`${browserCaptureCoordination.notifiedAt} IS NULL`,
      desc(browserCaptureCoordination.updatedAt),
    );
  const seen = new Set<string>();
  const handoffs: BrowserHandoff[] = [];
  for (const row of rows) {
    if (seen.has(row.pauseScopeKey)) continue;
    seen.add(row.pauseScopeKey);
    const domain = row.pauseScopeKey.startsWith("domain:")
      ? row.pauseScopeKey.slice("domain:".length)
      : row.website !== null || row.browserDomains !== null
        ? vendorDomainsOf({
            website: row.website ?? null,
            browserDomains: row.browserDomains ?? null,
          })[0]
        : undefined;
    handoffs.push({
      id: row.id,
      vendorAccountId: row.vendorAccountShortcode
        ? parseShortcodeFor("vendorAccount", row.vendorAccountShortcode)
        : null,
      vendorName: row.vendorName ?? null,
      accountLabel: row.vendorName ?? null,
      targetKind: row.targetKind,
      reason: (row.reason as BrowserTaskFailureReason | null) ?? null,
      resumeUrl: domain ? `https://${domain}/` : null,
      createdAt: row.createdAt.toISOString(),
      notifiedAt: row.notifiedAt?.toISOString() ?? null,
    });
  }
  return handoffs;
}
