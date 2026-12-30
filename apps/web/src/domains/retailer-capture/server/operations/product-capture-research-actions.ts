import {
  parseEntityId,
  parseShortcodeFor,
  type RunShortcode,
} from "@cubby/schemas/identifiers";
import {
  productCaptureInput,
  productResearchHandoff,
  type ProductCaptureInput,
  type ProductResearchActionInput,
} from "@cubby/schemas/product-capture-research";
import { runStatus } from "@cubby/schemas/run-fields";
import { and, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import {
  readProductResearchTarget,
  scheduledProductCapture,
} from "~/domains/product/server/repo/product-research-facts";
import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { notifyCaptureCommands } from "~/server/db/freshness/client";
import {
  databaseForTransaction,
  runAfterCommit,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";
import { createLogger } from "~/server/observability/log";

import { browserDisplayLabel } from "../policy/browser-policy";
import {
  lockLiveGrant,
  memberAccounts,
  toBinding,
  type AccountRow,
  type CaptureMember,
} from "../repo/grants";
import { unattendedEnabled } from "../repo/itemization-switch";
import {
  approvedCaptureAddress,
  captureStoreAllows,
  liveProductCaptureSource,
  productCaptureAlreadySettled,
} from "../repo/product-capture-target";
import { latestProductCaptureStoreStop } from "../repo/store-stops";
import type { ActiveGrant } from "./capture-endpoint";
import { admitProductCaptureResume } from "./product-capture-research";

const HANDOFF_MS = 15 * 60_000;
const DEVICE_SEEN_MS = 20 * 60_000;
const refused = { accepted: false };
const accepted = { accepted: true };
const RECHECK = "Check access again";
const handoffLog = createLogger("product-research-handoff");
const labels = {
  open_store: "Open store in Chrome",
  approve_site: "Approve and open site",
  retry: "Retry store research",
} as const;
type Action = ProductResearchActionInput["action"];

function stoppedCapture(member: CaptureMember) {
  return and(
    scheduledProductCapture(),
    notDeleted(run),
    isNull(run.retiredAt),
    eq(run.status, runStatus.enum.completed),
    eq(run.actorUserId, member.userId),
    eq(run.ledgerPartyId, member.ledgerPartyId),
  );
}

const stoppedRow = {
  id: run.id,
  shortcode: run.shortcode,
  input: run.input,
  errorCode: sql<string | null>`(
    SELECT cmd."errorCode" FROM ${browserAgentCommand} cmd
    WHERE cmd."runId" = ${outer(run.id)}
      AND cmd.id::text = ${outer(run.input)}->'visit'->>'id'
      AND cmd."targetGrantId"::text = ${outer(run.input)}->>'targetGrantId'
  )`,
};
type StoppedRow = Pick<
  typeof run.$inferSelect,
  "id" | "shortcode" | "input"
> & {
  errorCode: string | null;
};
const waitingForMember = (scope: ProductCaptureInput) =>
  scope.result === "sign_in" || scope.result === "challenge";
const blockedBySite = (row: StoppedRow, scope: ProductCaptureInput) =>
  scope.result === "unresolved" &&
  ((row.errorCode === "host_changed" && !!scope.redirectOrigin) ||
    (!scope.retryOf &&
      !scope.recoveryOf &&
      (row.errorCode === "denied_domain" ||
        row.errorCode === "origin_not_approved")));
const handoffPending = (scope: ProductCaptureInput, now: Date) =>
  !!scope.handoff && Date.parse(scope.handoff.expiresAt) > now.getTime();
const pendingHandoff = (now: Date) =>
  and(
    sql`${run.input}->'handoff'->>'expiresAt' > ${now.toISOString()}`,
    sql`${run.input}->>'resumeDismissed' IS NULL AND ${run.input}->>'resumeRequestedAt' IS NULL`,
  );

function activeDevices(
  db: Database,
  member: CaptureMember,
  ids: string[],
  now: Date,
) {
  return repositoryQueries(db)
    .select({
      id: browserCompanionGrant.id,
      deviceLabel: browserCompanionGrant.deviceLabel,
      extensionVersion: browserCompanionGrant.extensionVersion,
    })
    .from(browserCompanionGrant)
    .where(
      and(
        inArray(browserCompanionGrant.id, ids),
        eq(browserCompanionGrant.userId, member.userId),
        eq(browserCompanionGrant.ledgerPartyId, member.ledgerPartyId),
        isNull(browserCompanionGrant.revokedAt),
        isNotNull(browserCompanionGrant.installationId),
        isNotNull(browserCompanionGrant.extensionVersion),
        gte(
          browserCompanionGrant.lastSeenAt,
          new Date(now.getTime() - DEVICE_SEEN_MS),
        ),
      ),
    );
}
type Device = Awaited<ReturnType<typeof activeDevices>>[number];

function memoizeCheck<K, T>(read: (key: K) => Promise<T>) {
  const cache = new Map<K, Promise<T>>();
  return (key: K) => {
    const prior = cache.get(key);
    if (prior) return prior;
    const result = read(key);
    cache.set(key, result);
    return result;
  };
}

function actionReadChecks(db: Database, member: CaptureMember) {
  const scopes = new Map<string, (url: string) => Promise<boolean>>();
  return {
    accounts: memoizeCheck((accountId: string) =>
      memberAccounts(db, member, {
        vendorAccountIds: [parseEntityId("vendorAccount", accountId)],
      }),
    ),
    storeAllows(account: AccountRow, address: string) {
      const saved = scopes.get(account.vendorAccountId);
      if (saved) return saved(address);
      const check = memoizeCheck((url: string) =>
        captureStoreAllows(db, member, account, url),
      );
      scopes.set(account.vendorAccountId, check);
      return check(address);
    },
    latestStop: memoizeCheck((accountId: string) =>
      latestProductCaptureStoreStop(db, member, undefined, accountId, true),
    ),
  };
}
type ActionReadChecks = ReturnType<typeof actionReadChecks>;

const pendingAccountHandoffs = (
  db: Database,
  member: CaptureMember,
  accountIds: string[],
  now: Date,
) =>
  repositoryQueries(db)
    .select({ id: run.id, accountId: run.vendorAccountId })
    .from(run)
    .where(
      and(
        stoppedCapture(member),
        pendingHandoff(now),
        inArray(
          run.vendorAccountId,
          accountIds.map((id) => parseEntityId("vendorAccount", id)),
        ),
      ),
    );

/** Keep permission tied to the exact accepted line, account and Product revision. */
async function handoffSource(
  db: Database,
  member: CaptureMember,
  row: StoppedRow,
  scope: ProductCaptureInput,
  checks?: ActionReadChecks,
) {
  if (scope.resumeDismissed || scope.resumeRequestedAt) return null;
  if (waitingForMember(scope)) {
    const stop = await (checks?.latestStop(scope.accountId) ??
      latestProductCaptureStoreStop(
        db,
        member,
        scope.vendorId,
        scope.accountId,
        true,
      ));
    if (stop?.id !== row.id) return null;
  } else if (!blockedBySite(row, scope)) return null;

  const [source, target, stopped] = await Promise.all([
    liveProductCaptureSource(db, member, scope, checks),
    readProductResearchTarget(db, parseEntityId("product", scope.productId)),
    productCaptureAlreadySettled(db, member, scope.productId, scope.revision),
  ]);
  return source && target?.revision === scope.revision && !stopped
    ? source
    : null;
}

async function scopedAction(
  db: Database,
  member: CaptureMember,
  row: StoppedRow,
  scope: ProductCaptureInput,
  now: Date,
  device: Device,
  checks?: ActionReadChecks,
) {
  const source = await handoffSource(db, member, row, scope, checks);
  if (!source) return null;
  const storeAllows = (address: string) =>
    checks?.storeAllows(source.account, address) ??
    captureStoreAllows(db, member, source.account, address);
  const proofUrls = [
    ...new Set([scope.historyUrl, scope.directUrl, scope.knownOrder?.url]),
  ].filter((url): url is string => !!url);
  const allowedProofUrls: string[] = [];
  for (const url of proofUrls) {
    if (await storeAllows(url)) allowedProofUrls.push(url);
  }
  let [openUrl] = allowedProofUrls;
  if (!openUrl) return null;
  const browsing = handoffPending(scope, now);
  let action: Action;
  let approvedOrigin: string | undefined;
  if (waitingForMember(scope)) {
    action = "open_store";
  } else {
    if (row.errorCode === "host_changed" && scope.redirectOrigin) {
      const destination = new URL(scope.redirectOrigin);
      const from = new URL(scope.visit.url).origin;
      if (!(await storeAllows(destination.href))) return null;
      approvedOrigin = destination.origin;
      const [prior] = await repositoryQueries(db)
        .select({
          resumed: sql<boolean>`${run.input}->>'resumeRequestedAt' IS NOT NULL`,
        })
        .from(run)
        .where(
          and(
            stoppedCapture(member),
            eq(
              run.vendorAccountId,
              parseEntityId("vendorAccount", scope.accountId),
            ),
            sql`${run.input}->'handoff'->>'approvedOrigin' = ${approvedOrigin}`,
            sql`starts_with(${run.input}->'visit'->>'url', ${from + "/"})`,
            sql`${run.input}->>'resumeDismissed' IS NULL`,
          ),
        )
        .orderBy(
          sql`${run.input}->>'resumeRequestedAt' DESC NULLS LAST`,
          run.id,
        )
        .limit(1);
      action = prior?.resumed ? "retry" : prior ? "open_store" : "approve_site";
      const aliases = [{ from, to: approvedOrigin }];
      const mappedProofUrls = allowedProofUrls.map((url) =>
        approvedCaptureAddress(url, aliases),
      );
      for (const mapped of mappedProofUrls) {
        if (!allowedProofUrls.includes(mapped) && (await storeAllows(mapped)))
          allowedProofUrls.push(mapped);
      }
      const mappedStart = approvedCaptureAddress(openUrl, aliases);
      if (allowedProofUrls.includes(mappedStart)) openUrl = mappedStart;
    } else if (
      row.errorCode === "denied_domain" ||
      row.errorCode === "origin_not_approved"
    ) {
      action = "retry";
    } else return null;
  }
  return {
    action,
    browsing,
    openUrl,
    allowedProofUrls,
    approvedOrigin,
    handoff: {
      host: new URL(approvedOrigin ?? openUrl).hostname,
      accountId: scope.accountId,
      accountLabel: toBinding(member, source.account).accountLabel,
      deviceId: device.id,
      deviceLabel: await browserDisplayLabel(device),
    },
  };
}

export async function readProductResearchActionAvailability(
  db: Database,
  member: CaptureMember,
  runShortcodes: readonly string[],
) {
  const availability = new Map<
    string,
    {
      handoff:
        | NonNullable<Awaited<ReturnType<typeof scopedAction>>>["handoff"]
        | null;
      actions: { id: Action; label: string; runId: RunShortcode }[];
    }
  >();
  if (
    !runShortcodes.length ||
    !(await unattendedEnabled(db, member.ledgerPartyId))
  )
    return availability;
  const rows = await repositoryQueries(db)
    .select(stoppedRow)
    .from(run)
    .where(
      and(stoppedCapture(member), inArray(run.shortcode, [...runShortcodes])),
    );
  const now = new Date();
  const candidates = rows.flatMap((row) => {
    const scope = productCaptureInput.safeParse(row.input).data;
    return scope &&
      !scope.resumeDismissed &&
      !scope.resumeRequestedAt &&
      (waitingForMember(scope) || blockedBySite(row, scope))
      ? [{ row, scope }]
      : [];
  });
  if (!candidates.length) return availability;
  const [devices, pending] = await Promise.all([
    activeDevices(
      db,
      member,
      [...new Set(candidates.map(({ scope }) => scope.targetGrantId))],
      now,
    ),
    pendingAccountHandoffs(
      db,
      member,
      [...new Set(candidates.map(({ scope }) => scope.accountId))],
      now,
    ),
  ]);
  const devicesById = new Map(devices.map((device) => [device.id, device]));
  const pendingByAccount = new Map(
    pending.map((item) => [item.accountId as string, item.id]),
  );
  const checks = actionReadChecks(db, member);
  for (const { row, scope } of candidates) {
    const device = devicesById.get(scope.targetGrantId);
    const occupied = pendingByAccount.get(scope.accountId);
    if (!device || (occupied && occupied !== row.id)) continue;
    const allowed = await scopedAction(
      db,
      member,
      row,
      scope,
      now,
      device,
      checks,
    );
    if (!allowed) continue;
    const recheck = allowed.browsing && !!scope.handoff?.claimedAt;
    const runId = parseShortcodeFor("run", row.shortcode);
    availability.set(row.shortcode, {
      handoff: allowed.action === "retry" ? null : allowed.handoff,
      actions:
        allowed.browsing && !recheck
          ? []
          : recheck
            ? [
                { id: "open_store", label: labels.open_store, runId },
                { id: "retry", label: RECHECK, runId },
              ]
            : [{ id: allowed.action, label: labels[allowed.action], runId }],
    });
  }
  return availability;
}

export function requestProductResearchAction(
  db: Database,
  member: CaptureMember,
  input: ProductResearchActionInput,
  now = new Date(),
) {
  return withMoneyLock(db, (locked) =>
    withTransaction(locked, async (tx) => {
      const current = databaseForTransaction(tx);
      const filter = and(
        stoppedCapture(member),
        eq(run.shortcode, input.runId),
      );
      const [candidate] = await tx.select(stoppedRow).from(run).where(filter);
      const deviceId = productCaptureInput.safeParse(candidate?.input).data
        ?.targetGrantId;
      if (
        !deviceId ||
        (input.deviceId && input.deviceId !== deviceId) ||
        (input.action !== "retry" && input.deviceId !== deviceId) ||
        (await lockLiveGrant(current, member, deviceId)) ||
        !(await unattendedEnabled(current, member.ledgerPartyId))
      )
        return refused;
      const [row] = await tx
        .select(stoppedRow)
        .from(run)
        .where(filter)
        .for("no key update");
      const scope = productCaptureInput.safeParse(row?.input).data;
      if (!row || !scope || scope.targetGrantId !== deviceId) return refused;
      const [[device], pending] = await Promise.all([
        activeDevices(current, member, [deviceId], now),
        pendingAccountHandoffs(current, member, [scope.accountId], now),
      ]);
      if (!device || pending.some((item) => item.id !== row.id)) return refused;
      const allowed = await scopedAction(
        current,
        member,
        row,
        scope,
        now,
        device,
      );
      if (
        !allowed ||
        (allowed.browsing
          ? !scope.handoff?.claimedAt ||
            !["open_store", "retry"].includes(input.action)
          : input.action !== allowed.action)
      )
        return refused;
      const handoff =
        input.action === "retry"
          ? undefined
          : {
              id: crypto.randomUUID(),
              openUrl: allowed.openUrl,
              allowedProofUrls: allowed.allowedProofUrls,
              approvedOrigin: allowed.approvedOrigin,
              expiresAt: new Date(now.getTime() + HANDOFF_MS).toISOString(),
            };
      await tx
        .update(run)
        .set({
          input: handoff
            ? { ...scope, handoff }
            : {
                ...scope,
                handoff: undefined,
                resumeRequestedAt: now.toISOString(),
              },
          updatedAt: now,
        })
        .where(eq(run.id, row.id));
      await recordChange(current, {
        kind: "source",
        categories: ["run"],
        ringFromBackground: true,
      });
      await runAfterCommit(tx, () =>
        notifyCaptureCommands(
          member.userId,
          handoff?.id ?? row.id,
          now.getTime(),
        ),
      );
      return accepted;
    }),
  );
}

/** The Chrome poll leases no page read when it delivers an interactive tab. */
export function claimProductResearchHandoff(
  db: Database,
  grant: ActiveGrant,
  now = new Date(),
) {
  return updateHandoff(db, grant, now, { kind: "claim" }).then(
    (result) => result?.handoff ?? null,
  );
}

export async function resumeProductResearchHandoff(
  db: Database,
  grant: ActiveGrant,
  id: string,
  url: string,
  now = new Date(),
) {
  const result = await updateHandoff(db, grant, now, {
    kind: "resume",
    id,
    url,
  });
  if (!result) return refused;
  const started = await admitProductCaptureResume(
    db,
    grant,
    now,
    result.runId,
  ).catch(() => {
    handoffLog.warn("Immediate Product reproof admission failed", {
      runId: result.runId,
    });
    return null;
  });
  if (!started)
    await notifyCaptureCommands(grant.member.userId, id, now.getTime());
  return accepted;
}

async function updateHandoff(
  db: Database,
  grant: ActiveGrant,
  now: Date,
  change: { kind: "claim" } | { kind: "resume"; id: string; url: string },
) {
  if (!grant.unattended) return null;
  const filter = and(
    stoppedCapture(grant.member),
    pendingHandoff(now),
    sql`${run.input}->>'targetGrantId' = ${grant.grantId}`,
    change.kind === "claim"
      ? sql`${run.input}->'handoff'->>'claimedAt' IS NULL`
      : sql`${run.input}->'handoff'->>'id' = ${change.id}`,
  );
  const candidates = await repositoryQueries(db)
    .select({ id: run.id })
    .from(run)
    .where(filter)
    .orderBy(run.updatedAt, run.id);
  if (!candidates.length) return null;
  return withMoneyLock(db, (locked) =>
    withTransaction(locked, async (tx) => {
      const current = databaseForTransaction(tx);
      if (
        (await lockLiveGrant(current, grant.member, grant.grantId)) ||
        !(await unattendedEnabled(current, grant.member.ledgerPartyId))
      )
        return null;
      const [device] = await activeDevices(
        current,
        grant.member,
        [grant.grantId],
        now,
      );
      if (!device) return null;
      for (const candidate of candidates) {
        const [row] = await tx
          .select(stoppedRow)
          .from(run)
          .where(and(filter, eq(run.id, candidate.id)))
          .for("no key update");
        const scope = productCaptureInput.safeParse(row?.input).data;
        if (!row || !scope?.handoff || !handoffPending(scope, now)) continue;
        const { handoff } = scope;
        const allowed = await scopedAction(
          current,
          grant.member,
          row,
          scope,
          now,
          device,
        );
        if (
          !allowed ||
          allowed.action === "retry" ||
          allowed.approvedOrigin !== handoff.approvedOrigin ||
          allowed.openUrl !== handoff.openUrl ||
          !handoff.allowedProofUrls.every((url) =>
            allowed.allowedProofUrls.includes(url),
          )
        )
          continue;
        const at = now.toISOString();
        if (
          change.kind === "resume" &&
          (!handoff.claimedAt ||
            Date.parse(handoff.claimedAt) >= now.getTime() ||
            !handoff.allowedProofUrls.includes(change.url))
        )
          return null;
        await tx
          .update(run)
          .set({
            input:
              change.kind === "claim"
                ? { ...scope, handoff: { ...handoff, claimedAt: at } }
                : {
                    ...scope,
                    handoff:
                      new URL(change.url).origin === handoff.approvedOrigin
                        ? handoff
                        : undefined,
                    resumeRequestedAt: at,
                  },
            updatedAt: now,
          })
          .where(eq(run.id, row.id));
        await recordChange(current, {
          kind: "source",
          categories: ["run"],
          ringFromBackground: true,
        });
        return {
          runId: row.id,
          handoff: productResearchHandoff.parse({
            id: handoff.id,
            openUrl: handoff.openUrl,
            allowedProofUrls: handoff.allowedProofUrls,
          }),
        };
      }
      return null;
    }),
  );
}
