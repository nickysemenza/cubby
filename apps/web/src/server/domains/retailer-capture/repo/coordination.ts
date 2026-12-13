import type {
  BrowserHandoff,
  BrowserTaskFailureReason,
  BrowserTaskKind,
  BrowserTaskReportInput,
  BrowserTaskReportOut,
} from "@cubby/schemas/browser-companion";
import {
  parseEntityId,
  parseShortcodeFor,
  type VendorAccountId,
} from "@cubby/schemas/identifiers";
import { and, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";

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
  vendorAccountId: VendorAccountId | null;
};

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
 * Targets issued to this member within the last day. `lastClaimedAt` outlives
 * the claim, so a settled or abandoned task still counts; re-issuing the same
 * target counts once.
 */
async function claimsInLastDay(
  db: Database,
  member: CaptureMember,
  now: Date,
): Promise<number> {
  const since = new Date(now.getTime() - DAY_MS);
  const [row] = await repositoryQueries(db)
    .select({ count: sql<number>`count(*)::int` })
    .from(browserCaptureCoordination)
    .where(
      and(
        memberScope(member),
        gt(browserCaptureCoordination.lastClaimedAt, since),
      ),
    );
  return row?.count ?? 0;
}

/** VendorAccounts paused by a sign-in hold. */
async function pausedAccounts(
  db: Database,
  member: CaptureMember,
): Promise<Set<string>> {
  const rows = await repositoryQueries(db)
    .selectDistinct({ id: browserCaptureCoordination.vendorAccountId })
    .from(browserCaptureCoordination)
    .where(
      and(
        memberScope(member),
        eq(browserCaptureCoordination.status, "needs_human"),
      ),
    );
  return new Set(rows.flatMap((row) => (row.id ? [row.id] : [])));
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
  const paused = await pausedAccounts(db, member);
  const open = candidates.filter(
    (candidate) =>
      !candidate.vendorAccountId || !paused.has(candidate.vendorAccountId),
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

const failureCooldown = (attempts: number) =>
  Math.min(
    60 * 60 * 1000 * 2 ** Math.max(0, attempts - 1),
    MAX_FAILURE_COOLDOWN_MS,
  );

/**
 * Settle a held claim. A completion is accepted only after the caller
 * re-derived whether the gap is still open; a sign-in hold pauses the whole
 * account and is announced once per account.
 */
export async function settleClaim(
  db: Database,
  member: CaptureMember,
  row: CoordinationRow,
  report: BrowserTaskReportInput,
  stillEligible: boolean,
  now = new Date(),
): Promise<BrowserTaskReportOut> {
  const q = repositoryQueries(db);
  const released = {
    claimedByGrantId: null,
    claimExpiresAt: null,
    updatedAt: now,
  } as const;
  const where = eq(browserCaptureCoordination.id, row.id);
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
        if (row.vendorAccountId)
          await clearAccountHolds(db, member, row.vendorAccountId);
        return { accepted: true, stillEligible: false, status: "closed" };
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
      return { accepted: true, stillEligible: true, status: "cooldown" };
    }
    case "needs_human": {
      const alreadyAnnounced = row.vendorAccountId
        ? (
            await q
              .select({ id: browserCaptureCoordination.id })
              .from(browserCaptureCoordination)
              .where(
                and(
                  memberScope(member),
                  eq(
                    browserCaptureCoordination.vendorAccountId,
                    row.vendorAccountId,
                  ),
                  eq(browserCaptureCoordination.status, "needs_human"),
                ),
              )
              .limit(1)
          ).length > 0
        : false;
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
      return { accepted: true, stillEligible, status: "needs_human" };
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
      return { accepted: true, stillEligible, status: "cooldown" };
    }
  }
}

/** A successful capture or an explicit resume lifts an account's holds. */
export async function clearAccountHolds(
  db: Database,
  member: CaptureMember,
  vendorAccountId: string,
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
        eq(
          browserCaptureCoordination.vendorAccountId,
          parseEntityId("vendorAccount", vendorAccountId),
        ),
        eq(browserCaptureCoordination.status, "needs_human"),
      ),
    );
}

/** Resume the account (or lone target) behind one handoff. */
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
  if (row.vendorAccountId) {
    await clearAccountHolds(db, member, row.vendorAccountId);
    return true;
  }
  await repositoryQueries(db)
    .update(browserCaptureCoordination)
    .set({
      status: "active",
      reason: null,
      notifiedAt: null,
      updatedAt: new Date(),
    })
    .where(eq(browserCaptureCoordination.id, row.id));
  return true;
}

/**
 * The member's open sign-in handoffs, one per VendorAccount (the earliest
 * announced hold represents the account).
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
    const key = row.vendorAccountId ?? row.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const domain =
      row.website !== null || row.browserDomains !== null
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
