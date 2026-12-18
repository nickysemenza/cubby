import type { DataCheck, DataQuality } from "@cubby/schemas/data-quality";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type {
  WorkAction,
  WorkExecutor,
  WorkFamily,
  WorkLink,
  WorkQueueInput,
} from "@cubby/schemas/work-queue";
import { SQL, sql, type SQLWrapper } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import type { PurchaseVisibility } from "~/server/generic/data-quality/repo/stored-registry";

/**
 * What one read admits. Sources apply it inside their own WHERE, so counts
 * and pages see only admitted rows and a record read never plans the whole
 * queue.
 */

/** The producer and gap kind a work cause groups by. */
type WorkCauseIdentity = {
  reconciler: string;
  gapKind: "evidence" | "answer" | "decision" | "time" | "unsupported";
};

export interface WorkScope {
  readonly summarize?: boolean;
  readonly cause?: {
    source: string;
    reconciler?: string;
    gapKind?: string;
    workClass?: string;
  };
  readonly memberPartyId?: string | null;
  readonly memberOnly?: boolean;
  readonly visiblePurchase?: PurchaseVisibility;
  readonly view?: WorkQueueInput["view"];
  /** The record a detail strip reads; a source with another entity skips. */
  readonly record?: {
    readonly entity: ShortcodeEntity;
    readonly id: string;
    readonly entityId?: string;
    /** Fresh verdicts for this single-record read; never a publication. */
    readonly quality?: DataQuality;
  };
  /** True when evaluating Member-session eligibility/completion for a record. */
  readonly memberWorkOnly?: boolean;
  /** Requested type filter over the source relation's unqualified entity column. */
  readonly entityFilter?: SQL;
  /** Requested reason keys (any-of); a source keeps only these. */
  readonly reasons?: readonly string[];
  readonly reasonExclude?: readonly string[];
  /** Static source admission, including family, executor and entity filters. */
  readonly admittedSourceIds?: ReadonlySet<string>;
}

export interface WorkReason {
  readonly key: string;
  readonly label: string;
  /** The data check a gap reason stands for, when it is one. */
  readonly check?: DataCheck;
}

/** A shared CTE a source's candidates read, deduplicated by name. */
export interface WorkCte {
  readonly name: string;
  readonly sql: SQL;
}

/** One source's candidates: its Drizzle select plus any CTEs it reads. */
export interface WorkCandidates {
  readonly query: SQLWrapper;
  /** Several declarations may share one entity candidate relation. */
  readonly relationKey?: string;
  /** Potential records whose published inputs are absent; never actionable rows. */
  readonly missingInputs?: SQLWrapper;
  /** Known and missing-input candidates in a single relation with input_incomplete. */
  readonly queryWithMissingInputs?: SQLWrapper;
  /** Global non-count coverage warnings; the relation returns a message column. */
  readonly inputCoverage?: SQLWrapper;
  readonly ctes?: readonly WorkCte[];
}

/**
 * A domain's contribution to the Work queue. Domains export these and the
 * composer passes them in; the queue owns admission, the union, filters,
 * search, sorts, Group by, saved views, counts, paging and hydration.
 */
export interface WorkSource {
  /** Unique across composed sources; rows carry it as `source`. */
  readonly id: string;
  /** Preserve source reasons and keys when record quality adds gap details. */
  readonly preserveReason?: boolean;
  /** Checks with the same record authority as this source, including resolved ones. */
  readonly assessmentChecks?: readonly DataCheck[];
  /** Live holds pause open checks without changing the underlying quality score. */
  readonly assessmentHolds?: (
    db: Database,
    ids: readonly string[],
  ) => Promise<(code: string, check: DataCheck) => boolean>;
  /** Candidate preparation only builds SQL and may share a summary round trip. */
  readonly setBased?: true;
  readonly family: WorkFamily;
  /** Optional maintenance is admitted only in the Problems view. */
  readonly onlyInProblems?: boolean;
  /** Every reason key this source can emit, with its filter label. */
  readonly reasons: readonly WorkReason[];
  /** Static when every row has one; `dynamic` when the select decides. */
  readonly executor: WorkExecutor | "dynamic";
  readonly executors?: readonly WorkExecutor[];
  /** The record type of every row, or null when rows vary or have none. */
  readonly entity: ShortcodeEntity | null;
  /** This mixed-entity source supplies candidates for individual records. */
  readonly mixedRecordSource?: true;
  readonly link: WorkLink;
  readonly actions?: readonly WorkAction[];
  /** Admits gap reasons only; a reason filter of data checks keeps it. */
  readonly carriesGaps?: boolean;
  /**
   * A row's reasons are only those the read admits, and a record with none
   * admitted is no row (pending suggestion families). Candidates prune them
   * before counts and pagination.
   */
  readonly admittedReasonsOnly?: boolean;
  /** Names the published inputs when a source reports missingInputs. */
  readonly inputLabel?: string;
  readonly causeIdentity?: WorkCauseIdentity;
  readonly listCauses?: (
    db: Database,
    scope: WorkScope,
  ) => Promise<readonly WorkCauseIdentity[]>;
  readonly candidates: (
    db: Database,
    scope: WorkScope,
  ) => Promise<WorkCandidates | null>;
}

/** The value of one candidate column: a literal or an expression. */
type Value = string | number | boolean | null | SQL;

const literal = (value: Value, cast: string): SQL =>
  value instanceof SQL
    ? sql`(${value})${sql.raw(cast)}`
    : sql`${value}${sql.raw(cast)}`;

export interface WorkCandidateColumns {
  readonly source?: SQL;
  readonly entity: ShortcodeEntity | SQL | null;
  readonly id: SQL | null;
  readonly name: SQL;
  /** Unique per row within the source; defaults to `<source>:<id>`. */
  readonly key?: Value;
  readonly reason: Value;
  readonly reasonKeys: readonly string[] | SQL;
  readonly executor?: WorkExecutor | SQL;
  /** LedgerParty ids that can act; ignored when `shared`. */
  readonly owners: SQL;
  /** Current necessary owner: resolved `owners` must contain only this member.
   * Joint authorities omit it. This narrows reads, never grants access. */
  readonly exclusiveOwner?: SQL;
  readonly shared?: boolean | SQL;
  readonly amount?: SQL;
  readonly date?: SQL;
  readonly cause?: SQL;
}

/**
 * The shared row shape every source's select projects, so the queue can
 * union them. Columns are typed and named once here.
 */
const workCandidateColumns = (
  source: Pick<WorkSource, "id" | "family" | "executor">,
  columns: WorkCandidateColumns,
) => {
  const executor =
    columns.executor ??
    (source.executor === "dynamic" ? null : source.executor);
  if (executor === null)
    throw new Error(
      `Work source ${source.id} has a dynamic executor but no column`,
    );
  const id = columns.id === null ? sql`NULL` : columns.id;
  return {
    source: sql<string>`${columns.source ?? sql`${source.id}::text`}`.as(
      "source",
    ),
    entity: sql<string | null>`${literal(columns.entity, "::text")}`.as(
      "entity",
    ),
    id: sql<string | null>`(${id})::text`.as("id"),
    name: sql<string>`coalesce((${columns.name})::text, '')`.as("name"),
    key: sql<string>`${
      columns.key === undefined
        ? sql`${source.id + ":"}::text || coalesce((${id})::text, '')`
        : literal(columns.key, "::text")
    }`.as("key"),
    family: sql<string>`${source.family}::text`.as("family"),
    executor: sql<string>`${literal(executor, "::text")}`.as("executor"),
    reason: sql<string>`${literal(columns.reason, "::text")}`.as("reason"),
    reasonKeys: sql<string[]>`${
      columns.reasonKeys instanceof SQL
        ? sql`(${columns.reasonKeys})::text[]`
        : sql`ARRAY[${sql.join(
            columns.reasonKeys.map((key) => sql`${key}`),
            sql`, `,
          )}]::text[]`
    }`.as("reason_keys"),
    owners: sql<string[]>`(${columns.owners})::uuid[]`.as("owners"),
    exclusive_owner: sql<
      string | null
    >`${columns.exclusiveOwner ?? sql`NULL`}::uuid`.as("exclusive_owner"),
    shared: sql<boolean>`${literal(columns.shared ?? false, "::boolean")}`.as(
      "shared",
    ),
    amount: sql<
      number | null
    >`${columns.amount ?? sql`NULL`}::double precision`.as("amount"),
    cause: sql`${columns.cause ?? sql`NULL`}::jsonb`.as("cause"),
    date: sql<string | null>`${columns.date ?? sql`NULL`}::date`.as("date"),
  };
};

/** `select … from` over the shared row shape. */
export const selectWorkCandidates = (
  db: Database,
  source: Pick<WorkSource, "id" | "family" | "executor">,
  columns: WorkCandidateColumns,
  inputIncomplete?: SQL<boolean>,
) =>
  getDb(db).select({
    ...workCandidateColumns(source, columns),
    ...(inputIncomplete && {
      input_incomplete: inputIncomplete.as("input_incomplete"),
    }),
  });

/** A typed, empty relation for a scope that admits no source. */
export const emptyWorkCandidates = (db: Database) =>
  selectWorkCandidates(
    db,
    { id: "none", family: "problem", executor: "human" },
    {
      entity: null,
      id: null,
      name: sql`NULL`,
      reason: null,
      reasonKeys: [],
      owners: sql`ARRAY[]::uuid[]`,
    },
  )
    .from(sql`(SELECT 1) none`)
    .where(sql`false`);

/** The reasons of a source a scope still admits. */
export const admittedReasons = (
  scope: WorkScope,
  reasons: readonly WorkReason[],
): WorkReason[] =>
  reasons.filter(
    (reason) =>
      !(scope.reasonExclude ?? []).includes(reason.key) &&
      (scope.reasons === undefined || scope.reasons.includes(reason.key)),
  );

/** Whether a scope's reason filters leave any of a source's reasons. */
export const scopeAdmitsReasons = (
  scope: WorkScope,
  reasons: readonly WorkReason[],
): boolean => admittedReasons(scope, reasons).length > 0;
