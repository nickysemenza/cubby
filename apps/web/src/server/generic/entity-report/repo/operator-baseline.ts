import { auditLogActionSchema } from "@cubby/schemas/audit";
import { scoredEntities, type ScoredEntity } from "@cubby/schemas/data-quality";
import { evidenceRouteLabel } from "@cubby/schemas/data-sources";
import { entitySchema, type Entity } from "@cubby/schemas/entity";
import {
  shortcodeEntities,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import type {
  EntityReportOut,
  OperatorHealth,
  OperatorSummary,
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { worseOperatorHealth } from "@cubby/schemas/entity-report";
import { entityExternalIdKind } from "@cubby/schemas/external-id";
import { decisionActorKind } from "@cubby/schemas/field-provenance";
import type { EntityId, LedgerPartyId } from "@cubby/schemas/identifiers";
import type { RecordTrace } from "@cubby/schemas/observability";
import {
  RUN_PURPOSE_LABEL,
  runPurpose,
  runStatus,
} from "@cubby/schemas/run-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { WebFetchAttemptSummary } from "@cubby/schemas/web-fetch";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  CLOUDFLARE_OBSERVABILITY_URL,
  savedSentryEventId,
  sentryEventUrl,
} from "~/lib/error-diagnostics";
import { roundTo } from "~/lib/round-to";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  needsYouMentionsRecord,
  needsYouQuestion,
  openQuestionForMember,
} from "~/server/db/tables/needs-you";
import { readRecordOriginHops } from "~/server/entity-kernel/plugins";
import { automaticAuditRowSql } from "~/server/generic/audit-log/repo/audit-log";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { readPendingDerived } from "~/server/generic/derived/repo/read";
import {
  formatWait,
  freshnessWarningMs,
  isSearchSweepTarget,
} from "~/server/generic/derived/repo/recompute-thresholds";
import {
  egressCall,
  webFetchEgress,
} from "~/server/generic/web-fetch/repo/egress-client";

/**
 * The Operator Inspector every record gets (docs/guide/operator-inspector.md): who and what
 * wrote it, the Runs behind those writes with real timings and failure links, its external
 * identities and absorbed codes, what holds it for a member, and its data-quality gaps. A
 * domain's deep inspector (`<entity>.operator` in its report bindings) leads; this follows.
 */

const STALLED_AFTER_MS = 30 * 60_000;
/** A rate-limit backoff can sleep up to 24h (e.g. Shop's rolling window) before its next probe. */
const RATE_LIMITED_STALLED_AFTER_MS = 26 * 60 * 60_000;
const RECENT_FAILURE_MS = 14 * 24 * 60 * 60_000;
const RUN_LIMIT = 8;
const AUDIT_LIMIT = 12;

export const isoText = (expression: SQL): SQL =>
  sql`to_char(${expression}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

export async function operatorRows<T>(
  db: Database,
  schema: z.ZodType<T>,
  query: SQL,
): Promise<T[]> {
  return schema
    .array()
    .parse(await repositoryQueries(db).execute(query, "objects"));
}

/** A row's external link, kept only for an http(s) address. */
export const httpLink = (
  label: string,
  url: string | null | undefined,
): { label: string; url: string } | undefined =>
  url && /^https?:\/\//u.test(url) ? { label, url } : undefined;

/** A real wall time, worded for a summary line ("142ms", "4.2s", "3m 12s"). */
export const formatDuration = (
  ms: number | null | undefined,
): string | null => {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0)
    return null;
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${roundTo(ms / 1_000, 1)}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m ${Math.round((ms % 60_000) / 1_000)}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

const identityRow = z.object({
  id: z.uuid(),
  deletedAt: z.string().nullable(),
  survivor: z.string().nullable(),
});

const runRow = z.object({
  shortcode: z.string(),
  purpose: z.string(),
  status: z.string(),
  failureCode: z.string().nullable(),
  diagnostic: z.string().nullable(),
  startedAt: z.string(),
  touchedAt: z.string().nullable(),
  durationMs: z.number().nullable(),
  writes: z.number(),
});
export type OperatorRun = z.infer<typeof runRow>;

const auditRow = z.object({
  id: z.string(),
  action: z.string(),
  fields: z.array(z.string()).nullable(),
  channel: z.string(),
  automatic: z.boolean(),
  run: z.string().nullable(),
  at: z.string(),
});

const externalRow = z.object({
  id: z.string(),
  source: z.string(),
  kind: z.string(),
  externalId: z.string(),
  url: z.string().nullable(),
  isPrimary: z.boolean().nullable(),
});

const absorbedRow = z.object({ shortcode: z.string(), kind: z.string() });

const needRow = z.object({
  id: z.string(),
  kind: z.string(),
  prompt: z.string(),
  otherEntity: z.string().nullable(),
  otherCode: z.string().nullable(),
  at: z.string(),
});

const provenanceRow = z.object({
  decisions: z.number(),
  decidedFields: z.number(),
  memberDecisions: z.number(),
  changes: z.number(),
  automaticChanges: z.number(),
});

/** Where a Run stands, for the operator: stalled is a running Run whose heartbeat went quiet. */
function runState(
  run: OperatorRun,
  now = Date.now(),
): {
  health: OperatorHealth;
  state: NonNullable<ReportRecordRow["state"]>;
} {
  const failed =
    run.status === runStatus.enum.failed ||
    run.status === runStatus.enum.dispatch_failed;
  if (failed)
    return { health: "error", state: { kind: "failed", label: "Failed" } };
  if (run.status === runStatus.enum.running) {
    const quiet = run.touchedAt ? now - Date.parse(run.touchedAt) : 0;
    if (run.failureCode === "rate_limited")
      return quiet > RATE_LIMITED_STALLED_AFTER_MS
        ? { health: "stalled", state: { kind: "warning", label: "Stalled" } }
        : {
            health: "warning",
            state: { kind: "warning", label: "Rate limited" },
          };
    return quiet > STALLED_AFTER_MS
      ? { health: "stalled", state: { kind: "warning", label: "Stalled" } }
      : { health: "ok", state: { kind: "running", label: "Running" } };
  }
  if (run.status === runStatus.enum.completed)
    return { health: "ok", state: { kind: "done", label: "Completed" } };
  return {
    health: "warning",
    state: {
      kind: "warning",
      label:
        run.status === runStatus.enum.needs_review ? "Needs review" : "Paused",
    },
  };
}

const purposeLabel = (purpose: string) => {
  const parsed = runPurpose.safeParse(purpose);
  return parsed.success ? RUN_PURPOSE_LABEL[parsed.data] : purpose;
};

/** The Sentry event saved with a Run's failure, else a search for its code. */
const runSentryUrl = (run: {
  shortcode: string;
  diagnostic: string | null;
}): string => {
  const event = run.diagnostic ? savedSentryEventId(run.diagnostic) : null;
  return sentryEventUrl(event ?? run.shortcode);
};

/** One row per Run, shared by deep inspectors that read their own Runs. */
export function operatorRunRow(run: OperatorRun): ReportRecordRow {
  const { state } = runState(run);
  const duration = formatDuration(run.durationMs);
  const failed = state.kind === "failed";
  return {
    entity: "run",
    id: run.shortcode,
    title: purposeLabel(run.purpose),
    trailing: duration,
    at: run.startedAt,
    state,
    badges: run.failureCode
      ? [{ label: run.failureCode, tone: failed ? "destructive" : "warning" }]
      : undefined,
    lines: [
      ...(run.writes > 0
        ? [
            {
              text: `${countLabel(run.writes, "change")} to this record`,
              tone: "muted" as const,
            },
          ]
        : []),
      ...(failed && run.diagnostic
        ? [{ text: run.diagnostic.slice(0, 600), tone: "destructive" as const }]
        : []),
    ],
    externalLink: failed
      ? { label: "Open in Sentry", url: runSentryUrl(run) }
      : undefined,
  };
}

const runColumns = (
  writes: SQL,
) => sql`r.shortcode, r.purpose, r.status, r."failureCode",
  nullif(concat_ws(E'\\n', r."dispatchError", CASE WHEN r.status IN (${runStatus.enum.failed}, ${runStatus.enum.dispatch_failed}) THEN r.notes END), '') AS diagnostic,
  ${isoText(sql`r."startedAt"`)} AS "startedAt",
  ${isoText(sql`coalesce(r."heartbeatAt", r."updatedAt")`)} AS "touchedAt",
  CASE WHEN r."endedAt" IS NOT NULL THEN (1000 * extract(epoch FROM r."endedAt" - r."startedAt"))::float8 END AS "durationMs",
  ${writes}::int AS writes`;

/** Runs whose writes touched one record, newest first, with their real timings. */
function readRecordRuns(
  db: Database,
  entityId: string,
): Promise<OperatorRun[]> {
  return operatorRows(
    db,
    runRow,
    sql`SELECT ${runColumns(sql`w.writes`)}
    FROM (SELECT "runId", count(*) AS writes FROM "AuditLog" WHERE "entityId" = ${entityId}::uuid AND "runId" IS NOT NULL GROUP BY "runId") w
    JOIN "Run" r ON r.id = w."runId" AND ${notDeleted("r")}
    ORDER BY r."startedAt" DESC, r.shortcode LIMIT ${RUN_LIMIT}`,
  );
}

/** Runs matched by an arbitrary predicate on `r` (a Vendor's Runs, a mailbox's syncs). */
export function readRuns(
  db: Database,
  where: SQL,
  limit = RUN_LIMIT,
): Promise<OperatorRun[]> {
  return operatorRows(
    db,
    runRow,
    sql`SELECT ${runColumns(sql`0`)} FROM "Run" r WHERE ${notDeleted("r")} AND ${where}
    ORDER BY r."startedAt" DESC, r.shortcode LIMIT ${limit}`,
  );
}

/** Health and its line from the newest Runs: a failure counts until a later Run completes. */
export function runsHealth(
  runs: readonly OperatorRun[],
  now = Date.now(),
): Pick<
  OperatorSummary,
  "health" | "summary" | "sentryUrl" | "cloudflareUrl" | "durationMs" | "runId"
> | null {
  const latest = runs[0];
  if (!latest) return null;
  let failure: OperatorRun | undefined;
  for (const run of runs) {
    if (
      run.status === runStatus.enum.completed ||
      now - Date.parse(run.startedAt) >= RECENT_FAILURE_MS
    )
      break;
    if (runState(run, now).health === "error") {
      failure = run;
      break;
    }
  }
  const { health, state } = runState(latest, now);
  const duration = formatDuration(latest.durationMs);
  const word =
    health === "error"
      ? `failed${latest.failureCode ? ` (${latest.failureCode})` : ""}`
      : health === "stalled"
        ? "stalled"
        : state.label.toLowerCase();
  return {
    health: failure ? "error" : health === "error" ? "ok" : health,
    summary: [
      `${purposeLabel(latest.purpose)} ${latest.shortcode} ${word}`,
      duration,
      failure && failure !== latest
        ? `Previous Run ${failure.shortcode} failed${failure.failureCode ? ` (${failure.failureCode})` : ""}`
        : null,
    ]
      .filter(Boolean)
      .join(" · "),
    sentryUrl: failure ? runSentryUrl(failure) : null,
    cloudflareUrl: failure ? CLOUDFLARE_OBSERVABILITY_URL : null,
    durationMs:
      latest.durationMs === null ? null : Math.round(latest.durationMs),
    runId: latest.shortcode,
  };
}

const isScored = (entity: Entity): entity is ScoredEntity =>
  scoredEntities.some((scored) => scored === entity);

async function qualityBlock(
  db: Database,
  entity: Entity,
  id: string,
): Promise<{
  block: ReportBlock | null;
  health: OperatorHealth;
  line: string | null;
}> {
  if (!isScored(entity)) return { block: null, health: "ok", line: null };
  try {
    // SAFETY: the Entity identity row resolved this uuid for this entity kind.
    const quality = (
      await loadDataQualities(
        db,
        entity,
        [id as EntityId<typeof entity>],
        "live",
      )
    ).get(id as EntityId<typeof entity>);
    if (!quality) return { block: null, health: "ok", line: null };
    const defects = quality.gaps.filter((gap) => gap.kind === "defect");
    const rowsOut: ReportRecordRow[] = [
      ...quality.gaps.map((gap): ReportRecordRow => ({
        entity: null,
        id: null,
        key: `gap:${gap.check}:${gap.targetId}`,
        title: gap.message,
        trailing: null,
        badges: [
          {
            label: gap.kind === "defect" ? "Problem" : "Missing data",
            tone: gap.kind === "defect" ? "destructive" : "warning",
          },
        ],
        lines: [{ text: `${gap.facet} · ${gap.check}`, tone: "muted" }],
      })),
      ...quality.exceptions.map((exception): ReportRecordRow => ({
        entity: null,
        id: null,
        key: `exception:${exception.check}:${exception.targetId}`,
        title: exception.note,
        trailing: null,
        badges: [
          {
            label:
              exception.state === "stale" ? "Stale exception" : "Exception",
            tone: exception.state === "stale" ? "warning" : "muted",
          },
        ],
        lines: [
          { text: `${exception.check} · ${exception.reason}`, tone: "muted" },
        ],
      })),
    ];
    const stale = quality.exceptions.filter((e) => e.state === "stale").length;
    return {
      block: {
        kind: "records",
        key: "operator:quality",
        title: "Data quality",
        empty: "Every applicable check passes.",
        rows: rowsOut,
      },
      health: defects.length || stale ? "warning" : "ok",
      line: defects.length
        ? countLabel(defects.length, "data defect")
        : stale
          ? countLabel(stale, "stale exception")
          : null,
    };
  } catch (cause) {
    return {
      block: {
        kind: "note",
        text: `Data quality could not be evaluated: ${cause instanceof Error ? cause.message : String(cause)}`,
        tone: "warning",
      },
      health: "warning",
      line: "Data quality evaluation failed",
    };
  }
}

const FETCH_LIMIT = 8;

/** Recent gateway fetches made for one record; empty where egress is unbound. */
async function readRecordFetches(
  entity: Entity,
  id: string,
): Promise<WebFetchAttemptSummary[]> {
  const egress = webFetchEgress();
  if (!egress) return [];
  return egressCall(
    "listAttempts",
    () =>
      egress.listAttempts({
        entityType: entity,
        entityId: id,
        limit: FETCH_LIMIT,
      }),
    [],
  );
}

function fetchAttemptRow(attempt: WebFetchAttemptSummary): ReportRecordRow {
  const ok = attempt.outcome === "ok";
  return {
    entity: null,
    id: null,
    key: `fetch:${attempt.id}`,
    title: `${attempt.caller.replaceAll("_", " ")} · ${attempt.host}`,
    trailing: formatDuration(attempt.durationMs),
    at: attempt.createdAt,
    state: ok
      ? { kind: "done", label: "Fetched" }
      : { kind: "warning", label: attempt.outcome.replaceAll("_", " ") },
    badges: attempt.tiers.length
      ? [
          {
            label: attempt.tiers
              .map((tier) => tier.tier.replaceAll("_", " "))
              .join(" → "),
            tone: "muted",
          },
        ]
      : undefined,
    lines: attempt.errorDetail
      ? [{ text: attempt.errorDetail.slice(0, 400), tone: "muted" }]
      : undefined,
  };
}

type OperatorBaseline = {
  blocks: ReportBlock[];
  operator: OperatorSummary;
};

const SHORTCODE_ENTITIES = new Set<string>(shortcodeEntities);
const isShortcodeEntity = (value: string): value is ShortcodeEntity =>
  SHORTCODE_ENTITIES.has(value);

function originHopRow(hop: RecordTrace["hops"][number]): ReportRecordRow {
  const target = hop.record ?? hop.run ?? null;
  const targetEntity =
    target && entitySchema.safeParse(target.entity).success
      ? target.entity
      : null;
  const badges: NonNullable<ReportRecordRow["badges"]> = [];
  if (hop.route) {
    badges.push({ label: evidenceRouteLabel(hop.route), tone: "muted" });
  }
  if (hop.link === "inferred") {
    badges.push({ label: "Inferred", tone: "warning" });
  }
  const lines: NonNullable<ReportRecordRow["lines"]> = [];
  if (hop.reason) lines.push({ text: hop.reason, tone: "muted" });
  if (hop.fields.length) {
    const shown = hop.fields.slice(0, 6).join(", ");
    const more = hop.fields.length > 6 ? ` +${hop.fields.length - 6}` : "";
    lines.push({ text: `${shown}${more}`, tone: "muted" });
  }
  return {
    entity: targetEntity,
    id: targetEntity && target ? target.shortcode : null,
    key: `origin:${hop.key}`,
    title: hop.label,
    trailing: [hop.actor, hop.clientName].filter(Boolean).join(" · ") || null,
    ...(hop.at ? { at: hop.at } : {}),
    ...(badges.length ? { badges } : {}),
    ...(lines.length ? { lines } : {}),
  };
}

/**
 * The baseline for one record; `code` is its public code (or a USDA FDC id).
 * Without `directMember` it lists only shared questions, as every other record
 * reader does, whoever the viewer is.
 */
export async function buildOperatorBaseline(
  db: Database,
  entity: Entity,
  code: string,
  now = Date.now(),
  viewer: LedgerPartyId | null = null,
  directMember = false,
): Promise<OperatorBaseline> {
  const [identity] = await operatorRows(
    db,
    identityRow,
    sql`SELECT e.id::text AS id, ${isoText(sql`e."deletedAt"`)} AS "deletedAt", s.shortcode AS survivor
    FROM "Entity" e LEFT JOIN "Entity" s ON s.id = e."mergedIntoId" WHERE e.shortcode = ${code} LIMIT 1`,
  );
  if (!identity)
    return {
      blocks: [
        {
          kind: "note",
          text: "Cubby keeps no identity, Runs or change history for this record; it is read from its published source.",
        },
      ],
      operator: {
        health: "ok",
        summary: "Read-only reference record",
        sentryUrl: null,
        cloudflareUrl: null,
        durationMs: null,
        runId: null,
      },
    };
  const id = identity.id;
  const [
    runs,
    audit,
    externals,
    absorbed,
    needs,
    [provenance],
    quality,
    pendingDerived,
    origin,
  ] = await Promise.all([
    readRecordRuns(db, id),
    operatorRows(
      db,
      auditRow,
      sql`SELECT a.id::text AS id, a.action, (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(coalesce(a.changes, '{}'::jsonb)) k) AS fields,
        a.channel, ${automaticAuditRowSql("a")} AS automatic, r.shortcode AS run, ${isoText(sql`a."createdAt"`)} AS at
        FROM "AuditLog" a LEFT JOIN "Run" r ON r.id = a."runId"
        WHERE a."entityId" = ${id}::uuid ORDER BY a."createdAt" DESC, a.id DESC LIMIT ${AUDIT_LIMIT}`,
    ),
    operatorRows(
      db,
      externalRow,
      sql`SELECT x.id::text AS id, x.source, x.kind,
        CASE WHEN x.kind = ${entityExternalIdKind.enum.order_status_token} THEN 'Recorded' ELSE x."externalId" END AS "externalId",
        CASE WHEN x.kind = ${entityExternalIdKind.enum.order_status_token} THEN NULL ELSE x.url END AS url, x."isPrimary"
        FROM "EntityExternalId" x WHERE x."entityId" = ${id}::uuid AND ${notDeleted("x")}
        ORDER BY x."isPrimary" DESC NULLS LAST, x.source, x.kind, x."externalId" LIMIT 40`,
    ),
    operatorRows(
      db,
      absorbedRow,
      sql`SELECT e.shortcode, e.kind FROM "Entity" e WHERE e."mergedIntoId" = ${id}::uuid AND e.shortcode IS NOT NULL ORDER BY e."createdAt" LIMIT 20`,
    ),
    operatorRows(
      db,
      needRow,
      sql`SELECT id::text AS id, kind, prompt,
          CASE WHEN "primaryEntityId" = ${id}::uuid THEN "secondaryEntity" ELSE "primaryEntity" END AS "otherEntity",
          CASE WHEN "primaryEntityId" = ${id}::uuid THEN "secondaryShortcode" ELSE "primaryShortcode" END AS "otherCode",
          ${isoText(sql`"createdAt"`)} AS at
        FROM ${needsYouQuestion}
        WHERE ${openQuestionForMember(directMember ? viewer : null, undefined, directMember)} AND ${needsYouMentionsRecord(entity, id)}
        ORDER BY "createdAt" DESC LIMIT 10`,
    ),
    operatorRows(
      db,
      provenanceRow,
      sql`SELECT (SELECT count(*) FROM "Decision" d WHERE d.subject = ${`${entity}:${id}`})::int AS decisions,
          (SELECT count(DISTINCT d.field) FROM "Decision" d WHERE d.subject = ${`${entity}:${id}`} AND d.field IS NOT NULL)::int AS "decidedFields",
          (SELECT count(*) FROM "Decision" d WHERE d.subject = ${`${entity}:${id}`} AND d."actorKind" = ${decisionActorKind.enum.member})::int AS "memberDecisions",
          (SELECT count(*) FROM "AuditLog" a WHERE a."entityId" = ${id}::uuid)::int AS changes,
          (SELECT count(*) FROM "AuditLog" a WHERE a."entityId" = ${id}::uuid AND ${automaticAuditRowSql("a")})::int AS "automaticChanges"`,
    ),
    qualityBlock(db, entity, id),
    readPendingDerived(db, entity),
    isShortcodeEntity(entity)
      ? readRecordOriginHops(db, { entity, id, shortcode: code }, viewer)
      : Promise.resolve(null),
  ]);
  // Web fetches are attributed by public shortcode, never the private UUID.
  const fetches = await readRecordFetches(entity, code);

  const fromRuns = runsHealth(runs, now);
  let health: OperatorHealth = fromRuns?.health ?? "ok";
  const lines: string[] = [];
  if (identity.deletedAt) lines.push("Deleted");
  if (identity.survivor) lines.push(`Merged into ${identity.survivor}`);
  if (fromRuns && fromRuns.health !== "ok") lines.push(fromRuns.summary);
  if (needs.length) {
    health = worseOperatorHealth(health, "warning");
    lines.push(`${countLabel(needs.length, "question")} waiting on you`);
  }
  health = worseOperatorHealth(health, quality.health);
  if (quality.line) lines.push(quality.line);
  // Values of this kind still waiting to recompute: search discloses lag at 30s
  // and analytics/aggregate values at 5m.
  const slow = (pending: (typeof pendingDerived)[number]) =>
    pending.oldestAgeMs >=
    freshnessWarningMs(
      isSearchSweepTarget(`${entity}.${pending.key}`) ? "search" : "analytics",
    );
  const slowDerived = pendingDerived.filter(slow);
  if (slowDerived.length) {
    health = worseOperatorHealth(health, "warning");
    lines.push(
      `${countLabel(slowDerived.length, "derived value")} slow to recompute`,
    );
  }
  if (!lines.length)
    lines.push(
      fromRuns
        ? fromRuns.summary
        : countLabel(provenance?.changes ?? 0, "recorded change"),
    );

  const blocks: ReportBlock[] = [];
  if (needs.length)
    blocks.push({
      kind: "records",
      key: "operator:needs",
      title: "Waiting on you",
      empty: "Nothing is held for a member.",
      rows: needs.map((need): ReportRecordRow => {
        const other = entitySchema.safeParse(need.otherEntity);
        return {
          entity: other.success ? other.data : null,
          id: other.success ? need.otherCode : null,
          key: `need:${need.id}`,
          title: need.prompt,
          trailing: null,
          at: need.at,
          state: { kind: "warning", label: "Open" },
          badges: [{ label: need.kind.replaceAll("_", " "), tone: "warning" }],
        };
      }),
    });
  if (quality.block) blocks.push(quality.block);
  if (pendingDerived.length)
    blocks.push({
      kind: "records",
      key: "operator:derived",
      title: "Derived values waiting to recompute",
      empty: "Every derived value is current.",
      rows: pendingDerived.map((pending): ReportRecordRow => ({
        entity: null,
        id: null,
        key: `derived:${pending.key}`,
        title: pending.key,
        trailing: pending.sweep
          ? `full recompute of every ${entity} waiting ${formatWait(pending.oldestAgeMs)}`
          : `recent writes draining, ${formatWait(pending.oldestAgeMs)}`,
        state: slow(pending)
          ? { kind: "warning", label: "Slow" }
          : { kind: "running", label: "Pending" },
        badges: [],
      })),
    });
  if (origin)
    blocks.push({
      kind: "records",
      key: "operator:origin",
      title: "Origin",
      empty: "No recorded origin or changes.",
      rows: origin.hops.map(originHopRow),
    });
  blocks.push({
    kind: "records",
    key: "operator:runs",
    title: "Runs",
    empty: "No Run has written this record.",
    rows: runs.map(operatorRunRow),
  });
  if (fetches.length)
    blocks.push({
      kind: "records",
      key: "operator:fetches",
      title: "Web fetches",
      empty: "No page was fetched for this record.",
      rows: fetches.map(fetchAttemptRow),
    });
  blocks.push({
    kind: "stats",
    title: "Provenance",
    figures: [
      {
        label: "Changes",
        value: provenance?.changes ?? 0,
        format: "count",
        icon: "history",
      },
      {
        label: "By Cubby",
        icon: "automation",
        value: provenance?.automaticChanges ?? 0,
        format: "count",
      },
      {
        label: "Field decisions",
        icon: "approve",
        value: provenance?.decisions ?? 0,
        format: "count",
      },
      {
        label: "Decided fields",
        icon: "verified",
        value: provenance?.decidedFields ?? 0,
        format: "count",
      },
      {
        label: "By members",
        icon: "people",
        value: provenance?.memberDecisions ?? 0,
        format: "count",
      },
    ],
  });
  if (externals.length || absorbed.length || identity.survivor)
    blocks.push({
      kind: "records",
      key: "operator:identity",
      title: "Identity and convergence",
      empty: "No external identifiers.",
      rows: [
        ...(identity.survivor
          ? [
              {
                entity,
                id: identity.survivor,
                title: "Merged into",
                trailing: null,
                badges: [{ label: "Survivor", tone: "warning" as const }],
              } satisfies ReportRecordRow,
            ]
          : []),
        ...absorbed.map((row): ReportRecordRow => {
          const kind = entitySchema.safeParse(row.kind);
          return {
            entity: kind.success ? kind.data : null,
            id: kind.success ? row.shortcode : null,
            key: `absorbed:${row.shortcode}`,
            title: `Absorbed ${row.shortcode}`,
            trailing: null,
            badges: [{ label: "Merged in", tone: "muted" }],
          };
        }),
        ...externals.map((row): ReportRecordRow => ({
          entity: null,
          id: null,
          key: `external:${row.id}`,
          title: `${row.source} · ${row.kind}`,
          trailing:
            row.externalId.length > 28
              ? `${row.externalId.slice(0, 27)}…`
              : row.externalId,
          badges: row.isPrimary
            ? [{ label: "Primary", tone: "positive" }]
            : undefined,
          lines: [{ text: row.externalId, tone: "muted" }],
          externalLink: httpLink("Open source", row.url),
        })),
      ],
    });
  blocks.push({
    kind: "records",
    key: "operator:audit",
    disclosureLabel: `Change history (${provenance?.changes ?? audit.length})`,
    empty: "No recorded changes.",
    rows: audit.map((row): ReportRecordRow => ({
      entity: row.run ? "run" : null,
      id: row.run,
      key: `audit:${row.id}`,
      title: `${auditLogActionSchema.safeParse(row.action).success ? row.action[0]!.toUpperCase() + row.action.slice(1) : row.action}${row.fields?.length ? ` · ${row.fields.slice(0, 6).join(", ")}${row.fields.length > 6 ? ` +${row.fields.length - 6}` : ""}` : ""}`,
      trailing: null,
      at: row.at,
      badges: [{ label: row.automatic ? "Cubby" : row.channel, tone: "muted" }],
    })),
  });

  return {
    blocks,
    operator: {
      health,
      summary: lines.join(" · "),
      sentryUrl: fromRuns?.sentryUrl ?? null,
      cloudflareUrl: fromRuns?.cloudflareUrl ?? null,
      durationMs: fromRuns?.durationMs ?? null,
      runId: fromRuns?.runId ?? null,
    },
  };
}

const RUN_BEARING_BLOCKS = new Set([
  "operator:sync",
  "operator:runs",
  "operator:pipeline",
]);

/**
 * The baseline's blocks beside a deep inspector's: an empty baseline Runs
 * block is dropped when the deep inspector already lists the Runs behind
 * this record, so the page never says both "these Runs" and "no Run".
 */
function baselineBlocksBeside(
  baseline: OperatorBaseline,
  deep: EntityReportOut,
): ReportBlock[] {
  const deepRuns = deep.blocks.some(
    (block) =>
      block.kind === "records" &&
      RUN_BEARING_BLOCKS.has(block.key ?? "") &&
      block.rows.length > 0,
  );
  if (!deepRuns) return baseline.blocks;
  return baseline.blocks.filter(
    (block) =>
      !(
        block.kind === "records" &&
        block.key === "operator:runs" &&
        block.rows.length === 0
      ),
  );
}

/** A deep inspector's verdict leads; the baseline's can only make it worse. */
export function composeOperatorReport(
  baseline: OperatorBaseline,
  deep: EntityReportOut | null,
): EntityReportOut {
  if (!deep) return { blocks: baseline.blocks, operator: baseline.operator };
  const blocks = [...deep.blocks, ...baselineBlocksBeside(baseline, deep)];
  const lead = deep.operator;
  if (!lead) return { ...deep, blocks, operator: baseline.operator };
  const health = worseOperatorHealth(lead.health, baseline.operator.health);
  const summary =
    baseline.operator.health !== "ok" &&
    baseline.operator.summary !== lead.summary
      ? `${lead.summary} · ${baseline.operator.summary}`
      : lead.summary;
  return {
    ...deep,
    blocks,
    operator: {
      health,
      summary,
      sentryUrl: lead.sentryUrl ?? baseline.operator.sentryUrl,
      cloudflareUrl: lead.cloudflareUrl ?? baseline.operator.cloudflareUrl,
      durationMs: lead.durationMs ?? baseline.operator.durationMs,
      runId: lead.runId ?? baseline.operator.runId,
    },
  };
}
