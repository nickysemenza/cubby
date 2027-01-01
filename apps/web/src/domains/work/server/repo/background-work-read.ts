import { createHash } from "node:crypto";

import {
  backgroundWork,
  type BackgroundWork,
} from "@cubby/schemas/background-work";
import type { ActorContext } from "@cubby/schemas/context";
import { ImageStatus } from "@cubby/schemas/image";
import {
  imageProcessingJobKind,
  imageProcessingJobState,
} from "@cubby/schemas/image-processing";
import {
  AGENT_AUTHORIZATION_REQUIRED,
  AGENT_AUTHORIZATION_WAIT,
} from "@cubby/schemas/import-run-agent";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION } from "~/domains/image-processing/server/repo/processor-policy";
import {
  loadRunController,
  workflowRunControlledBy,
} from "~/domains/run/server/repo/control-scope";
import { runPurposePolicy } from "~/domains/run/server/repo/purpose-policy-rules";
import { PASS_MEMBER_KEY } from "~/domains/run/server/repo/run-timing";
import { parkedMailDiscoveryPredicate } from "~/domains/run/server/repo/work-attention";
import { workRunVisibleTo } from "~/domains/run/server/repo/work-owners";
import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { parseInput } from "~/server/errors/parse-input";
import { jsonCursor } from "~/server/lib/json-cursor";
import { isDirectMember } from "~/server/lib/member-actor";
import type { CronGateStatus } from "~/server/machinery/cron-gate/rpc";
import {
  readLiveWithNightSnapshot,
  writeNightSnapshot,
} from "~/server/observability/snapshot-cache";

import { readCronGate } from "./read-cron-gate";

const groupCursor = jsonCursor(
  z.object({ group: z.string(), after: z.string() }),
  { invalid: "Invalid Background Work cursor." },
);

type Item = BackgroundWork["items"][number];
type Group = BackgroundWork["groups"][number];

const ACTIVE_RUN_LIMIT = 200;
const ACTIVE_RUN_STATUSES = [
  runStatus.enum.running,
  runStatus.enum.paused,
  runStatus.enum.paused_auth,
  runStatus.enum.paused_offline,
];
const HOUSEHOLD_CONTROLLED_PURPOSES = runPurpose.options.filter(
  (purpose) => runPurposePolicy(purpose).control === "household",
);

const md5 = (value: string) => createHash("md5").update(value).digest("hex");
const stateRank = (state: Item["state"]) =>
  state === "active" ? 0 : state === "eligible" ? 1 : 2;
const byState = (a: Item | Group, b: Item | Group) =>
  stateRank(a.state) - stateRank(b.state);

const activeRunRowSchema = z.object({
  id: z.string(),
  shortcode: z.string(),
  status: z.string(),
  purpose: z.string(),
  failureCode: z.string().nullable(),
  waitingUntil: z.string().nullable(),
  /** When a queued step runs again (`deferRunStep`). */
  deferredUntil: z.string().nullable(),
  /** Set once a member asked for the Run or promoted it with Run now. */
  memberRequestedAt: z.string().nullable(),
  routine: z.boolean(),
  /** Narrow owner check so only the Run's member sees the OAuth authorization wait prompt. */
  ownedByViewer: z.boolean(),
  /** Household-wide control check (ADR 0044) for direct members triggering Run now. */
  controlledByViewer: z.boolean(),
});
type ActiveRunRow = z.infer<typeof activeRunRowSchema>;

const backgroundWorkDbSnapshotSchema = z.object({
  viewerCanRunNow: z.boolean(),
  runs: z.array(activeRunRowSchema),
  runsTruncated: z.boolean(),
  imagesWaitingForDevice: z.number().int().nonnegative(),
});
type BackgroundWorkDbSnapshot = z.infer<typeof backgroundWorkDbSnapshotSchema>;

/** The queue counts whole seconds, so a quiet-hours deferral lands near its end. */
const QUIET_END_TOLERANCE_MS = 60_000;
const QUIET_REASON = "Waiting for quiet hours to end";

/** The instant in ms, or null when absent, invalid or already past. */
function futureMs(value: string | null, nowMs: number): number | null {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > nowMs ? ms : null;
}

function runReason(
  row: ActiveRunRow,
  wait: {
    rateLimited: boolean;
    /** Quiet hours hold the Run, and nothing else holds it for longer. */
    quietHold: boolean;
    /** The step's deferral, when that is what the Run waits on last. */
    deferral: "quiet_hours" | "retry" | null;
    waitingForEligibility: boolean;
  },
): string {
  if (wait.rateLimited) return "Waiting for a provider rate limit";
  // A sign-in or an offline device needs the member, whatever its next check.
  const needsMember =
    row.status === runStatus.enum.paused_auth ||
    row.status === runStatus.enum.paused_offline;
  if (wait.deferral === "retry" && !needsMember) return "Waiting to retry";
  // Daylight does not clear a named failure either.
  const blocked =
    needsMember ||
    (row.status === runStatus.enum.paused && row.failureCode !== null);
  if (wait.quietHold || (wait.deferral === "quiet_hours" && !blocked))
    return QUIET_REASON;
  if (wait.waitingForEligibility)
    return row.purpose === "shop_sync"
      ? "Waiting for Shop to become eligible"
      : "Paused until eligible";
  switch (row.status) {
    case runStatus.enum.running:
      return "In progress";
    case runStatus.enum.paused_auth:
      if (row.failureCode === AGENT_AUTHORIZATION_REQUIRED && row.ownedByViewer)
        return AGENT_AUTHORIZATION_WAIT;
      return "Waiting for sign-in to be renewed";
    case runStatus.enum.paused_offline:
      return "Waiting for its device to come online";
    default:
      return row.failureCode
        ? `Waiting for ${row.failureCode.replaceAll("_", " ")}`
        : "Paused";
  }
}

function runItem(
  row: ActiveRunRow,
  quietHoursUntil: string | null,
  viewerCanRunNow: boolean,
  nowMs: number,
): Item {
  const waitingMs = futureMs(row.waitingUntil, nowMs);
  const deferredMs = futureMs(row.deferredUntil, nowMs);
  const deferredLast =
    deferredMs !== null && (waitingMs === null || deferredMs >= waitingMs);
  const quietEndMs = quietHoursUntil ? Date.parse(quietHoursUntil) : null;
  const deferredToQuietEnd =
    deferredMs !== null &&
    quietEndMs !== null &&
    Math.abs(deferredMs - quietEndMs) < QUIET_END_TOLERANCE_MS;
  const rateLimited = row.failureCode === "rate_limited";
  const routine = row.routine && row.memberRequestedAt === null;
  const running = row.status === runStatus.enum.running;
  // A routine Run admitted before quiet hours yields until daylight; a member
  // may promote it. A paused Run waits on its own cause instead.
  const quietHold = running && !rateLimited && routine && quietEndMs !== null;
  // Of quiet hours and an eligibility wait, the later one counts.
  const quietLast =
    quietHold && (waitingMs === null || waitingMs <= quietEndMs);
  const eligibleAt = deferredLast
    ? row.deferredUntil
    : quietLast
      ? quietHoursUntil
      : waitingMs !== null
        ? row.waitingUntil
        : null;
  const parsedPurpose = runPurpose.safeParse(row.purpose);
  const canControl =
    row.ownedByViewer ||
    (row.controlledByViewer &&
      parsedPurpose.success &&
      runPurposePolicy(parsedPurpose.data).control === "household");
  return {
    id: md5(`run:${row.purpose}:${row.id}`),
    kind: "run",
    label: row.purpose.replaceAll("_", " "),
    producer: row.purpose,
    workClass: routine ? "routine" : "immediate",
    actor: null,
    state:
      running && !quietHold && !rateLimited && eligibleAt === null
        ? "active"
        : "waiting",
    reason: runReason(row, {
      rateLimited,
      quietHold: quietLast,
      deferral: !deferredLast
        ? null
        : deferredToQuietEnd
          ? "quiet_hours"
          : "retry",
      waitingForEligibility: waitingMs !== null,
    }),
    canRunNow:
      viewerCanRunNow &&
      canControl &&
      quietHold &&
      waitingMs === null &&
      (deferredMs === null || deferredToQuietEnd) &&
      row.failureCode === null,
    eligibleAt,
    record: null,
    run: { entity: "run", id: row.shortcode },
  };
}

function gateItems(gate: CronGateStatus | null, nowMs: number): Item[] {
  return (gate?.gates ?? []).flatMap((entry): Item[] =>
    entry.status !== "open" &&
    entry.blockedUntilMs !== null &&
    entry.blockedUntilMs > nowMs
      ? [
          {
            id: md5(`gate:${entry.provider}`),
            kind: "pass",
            label: `${entry.provider} provider`,
            producer: `provider:${entry.provider}`,
            workClass: "immediate",
            actor: null,
            state: "waiting",
            reason:
              entry.status === "funding"
                ? "Waiting for AI funding"
                : "Waiting for a provider rate limit",
            canRunNow: false,
            eligibleAt: new Date(entry.blockedUntilMs).toISOString(),
            record: null,
            run: null,
          },
        ]
      : [],
  );
}

const groupIdOf = (item: Item) =>
  md5(
    JSON.stringify([
      item.kind,
      item.producer,
      item.label,
      item.workClass === "routine",
      item.state,
      item.reason,
    ]),
  );

function buildGroups(items: readonly Item[]): Group[] {
  const byGroup = new Map<string, Item[]>();
  for (const item of items) {
    const id = groupIdOf(item);
    const bucket = byGroup.get(id);
    if (bucket) bucket.push(item);
    else byGroup.set(id, [item]);
  }
  return [...byGroup.entries()].map(([id, members]) => {
    const first = members[0]!;
    const next = members
      .map((item) => item.eligibleAt)
      .filter((at): at is string => at !== null)
      .sort()[0];
    return {
      id,
      kind: first.kind,
      label: first.label,
      workClass: first.workClass,
      actor: first.actor,
      state: first.state,
      reason: first.reason,
      count: members.length,
      unknownTargetCount: members.filter((item) => !item.run && !item.record)
        .length,
      canRunNowCount: members.filter((item) => item.canRunNow).length,
      nextEligibleAt: first.state === "active" ? null : (next ?? null),
      samples: members
        .filter((item) => item.run || item.record)
        .sort((a, b) => Number(b.canRunNow) - Number(a.canRunNow))
        .slice(0, 3)
        .map((item) => ({
          record: item.record,
          run: item.run,
          itemId: item.id,
          canRunNow: item.canRunNow,
        })),
    };
  });
}

const imagesWaitingForDeviceSql = (observed: SQL) => sql`
  SELECT count(DISTINCT j."imageId")::int AS count
  FROM "ImageProcessingJob" j
  JOIN "Image" i ON i.id = j."imageId" AND ${notDeleted("i")}
    AND i.status = ${ImageStatus.enum.UPLOADED} AND i.sha256 = j."sourceContentHash"
  WHERE ${notDeleted("j")} AND j.state = ${imageProcessingJobState.enum.pending}
    AND j.lane = ${"device"} AND j."leaseUntil" IS NULL AND j."runAt" <= ${observed}
    AND (j."supersededAt" IS NULL OR (
      j.kind = ${imageProcessingJobKind.enum.describe_image}
      AND j."processorRevision" = ${IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION}
    ))`;

type BackgroundWorkInput = {
  limit?: number;
  cursor?: string;
  summary?: boolean;
  itemId?: string;
  groupKey?: string;
  readOnly?: boolean;
};

const backgroundWorkSnapshotKey = (viewer: ActorContext) =>
  `background-work:${viewer.userId}:${isDirectMember(viewer) ? "direct" : "shared"}${viewer.runId ? ":run" : ""}`;

/** Active Runs, blocked provider gates and device-waiting images; metadata only (live). */
export async function readBackgroundWork(
  db: Database,
  viewer: ActorContext,
  input: BackgroundWorkInput,
  now: Date = new Date(),
): Promise<BackgroundWork> {
  return (await observeBackgroundWork(db, viewer, input, now)).work;
}

/**
 * Quiet-hours-safe Background Work read. By day computes live from Postgres
 * and refreshes the viewer-scoped Durable Object copy when stale; during quiet
 * hours serves the retained inputs and projects promotion eligibility
 * (`canRunNow`), quiet-hours waits, and provider gates live against the current
 * clock and CronGate without touching Postgres.
 */
export async function readBackgroundWorkSnapshot(
  db: Database,
  viewer: ActorContext,
  input: BackgroundWorkInput,
  now: Date = new Date(),
): Promise<BackgroundWork> {
  const [gate, snapshot] = await Promise.all([
    readCronGate(),
    readLiveWithNightSnapshot(
      backgroundWorkSnapshotKey(viewer),
      backgroundWorkDbSnapshotSchema,
      () => loadBackgroundWorkDbInputs(db, viewer, now),
      { readOnly: input.readOnly },
    ),
  ]);
  return projectBackgroundWork(
    snapshot.data,
    gate,
    input,
    now,
    snapshot.meta.fromCache
      ? (snapshot.meta.computedAt ?? now.toISOString())
      : now.toISOString(),
  ).work;
}

/**
 * Recompute and persist the viewer's retained Background Work snapshot after a
 * committed mutation (for example Run now at night, when Postgres is awake).
 */
export async function refreshBackgroundWorkSnapshot(
  db: Database,
  viewer: ActorContext,
  now: Date = new Date(),
): Promise<void> {
  const inputs = await loadBackgroundWorkDbInputs(db, viewer, now);
  await writeNightSnapshot(
    backgroundWorkSnapshotKey(viewer),
    backgroundWorkDbSnapshotSchema,
    inputs,
    now,
  );
}

/**
 * The Run behind one item when this viewer may run it now, with the exact waits
 * that decision saw. A promotion must find both unchanged. Always revalidates live.
 */
export async function readRunNowTarget(
  db: Database,
  viewer: ActorContext,
  itemId: string,
) {
  const { work, runs } = await observeBackgroundWork(
    db,
    viewer,
    { itemId, limit: 2 },
    new Date(),
  );
  const [item] = work.items;
  if (work.items.length !== 1 || item?.id !== itemId || !item.canRunNow)
    return null;
  const run = runs.find((row) => row.shortcode === item.run?.id);
  return run
    ? {
        shortcode: run.shortcode,
        deferredUntil: run.deferredUntil,
        waitingUntil: run.waitingUntil,
      }
    : null;
}

async function loadBackgroundWorkDbInputs(
  db: Database,
  viewer: ActorContext,
  now: Date,
  skipImages = false,
): Promise<BackgroundWorkDbSnapshot> {
  const observed = sql`${now.toISOString()}::timestamp`;
  const q = repositoryQueries(db);
  const [controller, runs, images] = await Promise.all([
    viewer.runId ? undefined : loadRunController(db, viewer),
    q.execute<ActiveRunRow>(sql`
      SELECT r.id::text AS id, r.shortcode, r.status, r.purpose, r."failureCode",
        r.progress->>'waitingUntil' AS "waitingUntil",
        r.progress->>'deferredUntil' AS "deferredUntil",
        r.progress->>${PASS_MEMBER_KEY} AS "memberRequestedAt", r.routine,
        coalesce(${workflowRunControlledBy(sql`r."actorUserId"`, sql`party."userId"`, viewer.userId)}, false) AS "ownedByViewer",
        coalesce(${workflowRunControlledBy(sql`r."actorUserId"`, sql`party."userId"`, viewer)}, false) AS "controlledByViewer"
      FROM "Run" r
      LEFT JOIN "LedgerParty" party ON party.id = r."ledgerPartyId" AND ${notDeleted("party")}
      WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
        AND r.status = ANY(${textArrayParam(ACTIVE_RUN_STATUSES)})
        AND (
          ${workRunVisibleTo(sql`r`, viewer.userId)}
          OR (
            ${isDirectMember(viewer) ? workflowRunControlledBy(sql`r."actorUserId"`, sql`party."userId"`, viewer) : sql`false`}
            AND r.purpose = ANY(${textArrayParam(HOUSEHOLD_CONTROLLED_PURPOSES)})
          )
        )
        AND NOT coalesce(${parkedMailDiscoveryPredicate({ purpose: sql`r.purpose`, status: sql`r.status`, failureCode: sql`r."failureCode"` })}, false)
      ORDER BY r."createdAt", r.id
      LIMIT ${ACTIVE_RUN_LIMIT + 1}`),
    skipImages
      ? null
      : q.execute<{ count: number }>(imagesWaitingForDeviceSql(observed)),
  ]);
  const runsTruncated = runs.rows.length > ACTIVE_RUN_LIMIT;
  return {
    viewerCanRunNow: Boolean(controller),
    runs: runs.rows.slice(0, ACTIVE_RUN_LIMIT),
    runsTruncated,
    imagesWaitingForDevice: images?.rows[0]?.count ?? 0,
  };
}

function projectBackgroundWork(
  dbInputs: BackgroundWorkDbSnapshot | null,
  gate: CronGateStatus | null,
  input: BackgroundWorkInput,
  now: Date,
  observedAt: string = now.toISOString(),
): { work: BackgroundWork; runs: ActiveRunRow[] } {
  const cursor = input.cursor
    ? parseInput(
        z.string().transform((encoded, ctx) => {
          try {
            const decoded = groupCursor.decode(encoded);
            if (input.groupKey && decoded.group === input.groupKey)
              return decoded;
          } catch {
            // SILENT: invalid encoding and the wrong group share the same validation error.
          }
          ctx.addIssue({
            code: "custom",
            message: "Use a cursor from this Background Work group.",
            path: ["cursor"],
          });
          return z.NEVER;
        }),
        input.cursor,
      )
    : null;
  const limit = input.limit ?? 50;
  const nowMs = now.getTime();
  const quietEnd = gate?.quietHoursUntilMs ?? quietHoursEnd(now)?.getTime();
  const quietHoursUntil = quietEnd ? new Date(quietEnd).toISOString() : null;
  const runsAvailable = dbInputs !== null;
  const runs = dbInputs?.runs ?? [];
  const runsTruncated = dbInputs?.runsTruncated ?? false;
  const all = [
    ...runs.map((row) =>
      runItem(row, quietHoursUntil, dbInputs?.viewerCanRunNow ?? false, nowMs),
    ),
    ...gateItems(gate, nowMs),
  ];
  const selected = all.filter(
    (item) =>
      (!input.groupKey || groupIdOf(item) === input.groupKey) &&
      (!input.itemId || item.id === input.itemId),
  );
  const page = input.summary
    ? []
    : selected
        .filter((item) => !cursor || item.id > cursor.after)
        .sort((a, b) =>
          input.groupKey
            ? a.id.localeCompare(b.id)
            : byState(a, b) ||
              (a.eligibleAt ?? "").localeCompare(b.eligibleAt ?? "") ||
              a.kind.localeCompare(b.kind) ||
              (a.producer ?? "").localeCompare(b.producer ?? "") ||
              a.id.localeCompare(b.id),
        );
  const last = page[limit - 1];
  const nextRelevantAt =
    all
      .flatMap((item) =>
        item.state !== "active" && item.eligibleAt ? [item.eligibleAt] : [],
      )
      .sort()[0] ?? null;

  const work = backgroundWork.parse({
    observedAt,
    items: page.slice(0, limit),
    nextCursor:
      input.groupKey && last && page.length > limit
        ? groupCursor.encode({ group: input.groupKey, after: last.id })
        : null,
    groupKey: input.groupKey,
    groups: input.itemId
      ? []
      : buildGroups(selected).sort(
          (a, b) =>
            byState(a, b) ||
            (a.nextEligibleAt ?? "").localeCompare(b.nextEligibleAt ?? "") ||
            a.label.localeCompare(b.label) ||
            a.reason.localeCompare(b.reason) ||
            a.id.localeCompare(b.id),
        ),
    ...(gate && runsAvailable && !runsTruncated
      ? { count: selected.length }
      : {}),
    ...(runsAvailable && !input.groupKey && !input.itemId
      ? { imagesWaitingForDevice: dbInputs.imagesWaitingForDevice }
      : {}),
    ...(!gate || !runsAvailable
      ? { partialReason: "machinery_partial" as const }
      : runsTruncated
        ? { partialReason: "runs_truncated" as const }
        : {}),
    sources: {
      passesAvailable: gate !== null,
      runsAvailable,
      runsTruncated,
    },
    nextRelevantAt,
  });
  return { work, runs };
}

async function observeBackgroundWork(
  db: Database,
  viewer: ActorContext,
  input: BackgroundWorkInput,
  now: Date,
): Promise<{ work: BackgroundWork; runs: ActiveRunRow[] }> {
  const [gate, dbInputs] = await Promise.all([
    readCronGate(),
    loadBackgroundWorkDbInputs(
      db,
      viewer,
      now,
      Boolean(input.groupKey || input.itemId),
    ),
  ]);
  return projectBackgroundWork(dbInputs, gate, input, now);
}
