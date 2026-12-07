/**
 * The kernel's declarations (ADR 0029 section 3). Everything here is pure:
 * a domain module calls these at import time, and the runtime reads the
 * resulting values. Nothing registers itself; `workflows/kernel-modules.ts`
 * lists every module explicitly.
 */
import type { AuditFieldChange, AuditEntityKind } from "@cubby/schemas/audit";
import type { ActorContext } from "@cubby/schemas/context";
import type { EdgeDefinition } from "@cubby/schemas/entity-definitions/edges";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { MachineryCapability } from "@cubby/schemas/kernel/capability";
import type {
  AskProducer,
  BindingBasis,
  KernelJson,
  KernelLane,
  KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import type {
  DecisionChannel,
  DecisionKind,
  GapRoster,
  KernelActor,
  KernelGap,
  KernelGapAction,
  MemberHoldKind,
} from "@cubby/schemas/kernel/stage";
import type { WorkClass } from "@cubby/schemas/run-fields";
import type { ShortcodeType } from "@cubby/shared";
import type { InferInsertModel, InferSelectModel } from "drizzle-orm";
import { getTableName, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { z } from "zod";

import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db/database";
import type { AskRecoveryPolicy } from "~/server/kernel/ask-rejection";

import type { Computed } from "./compute";
import type { Dependents } from "./dependents";
import type { Difference } from "./diff";
import type { DriftPlan } from "./drift-ruling";
import type { GateLane } from "./gate";
import type { Reads } from "./reads";
import type { ColumnValues } from "./row";
import type { NeedsYouSupplement } from "./work";

export type { ColumnValues } from "./row";

export type Key = string;
export type ScopeRef = { readonly kind: string; readonly key: string };
export type FactRef = { readonly kind: string; readonly id: string };
export type Json = KernelJson;

/** A table whose rows carry a uuid `id`: evidence, reconciled records. */
export type KeyedTable = PgTable & { id: PgTable["_"]["columns"][string] };

/** A null key is public; an unresolved non-null key remains private. */
export type EvidenceOwnership = {
  readonly key: SQL;
  readonly userId: SQL;
};

/** The same ownership predicate guards record inputs and paginated work metadata. */
export function evidenceVisibleTo(
  ownership: EvidenceOwnership | undefined,
  userId: string,
): SQL<boolean> {
  return ownership
    ? sql<boolean>`coalesce((${ownership.key} IS NULL OR ${ownership.userId} = ${userId}), false)`
    : sql<boolean>`true`;
}

export type EvidenceKind<T extends KeyedTable = KeyedTable> = {
  readonly type: "evidence";
  readonly kind: string;
  readonly table: T;
  /** Reserve this entity's identity and shortcode atomically with the observation. */
  readonly entity?: ShortcodeType;
  /** Semantic source content when the row also carries capture metadata. */
  content?(row: InferSelectModel<T>): Json;
  keys(row: InferSelectModel<T>): Key[];
  /**
   * How `Reads.facts` finds this kind's rows by key: each key-family prefix
   * maps to an indexed predicate over the key remainders. A table with a
   * stored `factKeys` column is found through its GIN index instead.
   */
  readonly lookup?: EvidenceLookup;
  discovers(row: InferSelectModel<T>): ScopeRef[];
  readonly ownership?: EvidenceOwnership;
};

/** Key-family prefix to an indexed predicate over the key remainders. */
export type EvidenceLookup = Readonly<
  Record<string, (values: readonly string[]) => SQL>
>;

type EvidenceSpec<T extends KeyedTable> = {
  kind: string;
  table: T;
  entity?: ShortcodeType;
  /** Semantic source content when the row also carries capture metadata. */
  content?(row: InferSelectModel<T>): Json;
  keys(row: InferSelectModel<T>): Key[];
  lookup?: EvidenceLookup;
  discovers(row: InferSelectModel<T>): ScopeRef[];
  ownership?: EvidenceOwnership;
};

export function defineEvidence<T extends KeyedTable>(
  spec: EvidenceSpec<T> & { entity: ShortcodeType },
): EvidenceKind<T> & { entity: ShortcodeType };
export function defineEvidence<T extends KeyedTable>(
  spec: EvidenceSpec<T>,
): EvidenceKind<T>;
export function defineEvidence<T extends KeyedTable>(
  spec: EvidenceSpec<T>,
): EvidenceKind<T> {
  return { type: "evidence", ...spec };
}

/** One evidence row to append: an insert-only observation. */
export type EvidenceRow = {
  readonly evidence: EvidenceKind;
  readonly values: ColumnValues;
};

/** A typed {@link EvidenceRow}. */
export function evidenceRow<T extends KeyedTable>(
  evidence: EvidenceKind<T> & { entity: ShortcodeType },
  values: Omit<InferInsertModel<T>, "shortcode"> & { shortcode?: string },
): EvidenceRow;
export function evidenceRow<T extends KeyedTable>(
  evidence: EvidenceKind<T>,
  values: InferInsertModel<T>,
): EvidenceRow;
export function evidenceRow(
  evidence: EvidenceKind,
  values: ColumnValues,
): EvidenceRow {
  return { evidence, values };
}

/** What a producer returned; the kernel commits it as an `Answer`. */
export type Produced<O> = {
  output: O;
  model?: string | null;
  tier?: string | null;
  costMicros?: number | null;
  /** The provider's raw response, capped at 256 KB when stored. */
  raw?: string | null;
};

export type ProduceContext = {
  db: Database;
  signal: AbortSignal;
  ask: { id: string; inputHash: string; promptVersion?: string };
  runId: string | null;
  attributedRunId: string | null;
  includedRoute?: IncludedAskRoute | null;
};

/**
 * The requested policy the input envelope covers: a deliberate tier change
 * re-asks, a funding-route substitution does not (section 1).
 */
export type AskPolicy = {
  tier?: string;
  model?: string;
  parameters?: Json;
  /** Names the output schema when it has no JSON Schema form; bump it on change. */
  outputRevision?: string;
};

/** Household-wide admission shared by Ask and Pass claims. */
export type ClaimLimit = { readonly partition: string; readonly slots: number };

/** A producer may replay a lapsed send only when its whole attempt is pinned here. */
const includedAskRoutes = [
  "apple_device",
  "workers_ai",
  "subscriber_credit",
  "openai_credit",
  "subscription",
] as const;
export type IncludedAskRoute = (typeof includedAskRoutes)[number];
export const isIncludedAskRoute = (route: string | null) =>
  includedAskRoutes.some((included) => included === route);

type AskClaim = { id: string; token: string; deadline: Date };

type ClaimedProducer<I> = AskRecoveryPolicy & {
  /** The registry installs execution for a kind also used by external claimers. */
  queuedExternally?: boolean;
  /** Uses external settlement when the same result protocol accepts device receipts. */
  executeClaim?(db: Database, input: I, claim: AskClaim): Promise<void>;
  /** Publishes the owning record’s terminal state if there is no Answer. */
  exhausted?(
    db: Database,
    askId: string,
    reason?: "provider_outcome_unknown",
  ): Promise<void>;
};

export type AskKind<I = unknown, O = unknown> = ClaimedProducer<I> & {
  readonly type: "ask";
  readonly feature: string;
  readonly producer: AskProducer;
  readonly promptVersion: string;
  readonly input: z.ZodType<I>;
  readonly output: z.ZodType<O>;
  readonly policy: AskPolicy;
  readonly maxAttempts: number;
  readonly claimLimit?: ClaimLimit;
  /** Write gate lane protecting this Ask's settlement when not inferred from consuming reconcilers. */
  readonly gateLane?: GateLane;
  /** Relative fair-share scheduling weight (>= 1) when multiple Ask features compete for runner slots. */
  readonly schedulingWeight?: number;
  /** The durable host re-enters withAsk; the worker cannot reconstruct its transport. */
  readonly hosted?: boolean;
  /** Recheck the owning lifecycle under the gate before a retained Answer publishes. */
  canPublish?(db: Database, askId: string): Promise<boolean>;
  /** Member-facing name of what this ask supplies, for its gap. */
  readonly label: string;
  /** The route fixed by this input for the entire send, with no paid fallback. */
  includedRoute?(input: I): IncludedAskRoute | null;
  // Methods, so an AskKind<I, O> is an AskKind of the registry's shared shape.
  /** Funding admission before the ask is marked sent; throws a wait to refuse. */
  admit?(
    db: Database,
    context: { runId: string | null; askId: string },
  ): Promise<void>;
  /** Select the transport after checking a fresh, bounded admission. */
  admitRoute?(
    db: Database,
    input: I,
    context: { runId: string | null; inputHash: string },
  ): Promise<IncludedAskRoute | null>;
  /** Places the call; reads only its declared input. */
  produce?(input: I, context: ProduceContext): Promise<Produced<O>>;
  /** Estimated cost of one call, for drift proposals. */
  estimateCostMicros?(input: I): number;
};

export function defineAsk<I, O>(
  spec: ClaimedProducer<I> & {
    feature: string;
    producer: AskProducer;
    promptVersion: string;
    input: z.ZodType<I>;
    output: z.ZodType<O>;
    policy?: AskPolicy;
    maxAttempts?: number;
    claimLimit?: ClaimLimit;
    gateLane?: GateLane;
    schedulingWeight?: number;
    hosted?: boolean;
    canPublish?: AskKind<I, O>["canPublish"];
    includedRoute?: AskKind<I, O>["includedRoute"];
    label?: string;
    admitRoute?: AskKind<I, O>["admitRoute"];
    admit?(
      db: Database,
      context: { runId: string | null; askId: string },
    ): Promise<void>;
    produce?(input: I, context: ProduceContext): Promise<Produced<O>>;
    estimateCostMicros?(input: I): number;
  },
): AskKind<I, O> {
  return {
    type: "ask",
    ...spec,
    policy: spec.policy ?? {},
    maxAttempts: spec.maxAttempts ?? 3,
    label: spec.label ?? spec.feature,
  };
}

export type IndexChange = {
  table: string;
  /** Columns reported by the authored writer when available. */
  columns?: readonly string[];
  id: string;
  before: ColumnValues | null;
  after: ColumnValues | null;
};
export type IndexMembership = {
  id: string;
  values: readonly string[];
  matches: boolean;
};

export type ReadIndex = {
  readonly table: KeyedTable;
  readonly name: string;
  /** Additional table columns read by `values` or `project` beyond reconciler invalidation deps. */
  readonly columns?: readonly string[];
  values(row: ColumnValues): string[];
  /**
   * Stable content consumed per membership. Use only the projected columns
   * from this lookup, or also read the rows by row key.
   */
  project?(row: ColumnValues, value: string): string | null;
  readonly standing?: true;
  /**
   * The index only routes a new record of this entity: once the reading
   * scope owns an accepted one, its publication drops the subscription so a
   * later edit to the index cannot reroute (wake) it.
   */
  readonly routesUntilAccepted?: string;
  /** Shared lookup changes do not reopen an accepted record. */
  readonly sharedLookup?: true;
  /** Compare accepted memberships and their declared projection by content. */
  readonly acceptedProjection?: number;
  where(values: readonly string[]): SQL;
  /** A joined predicate publishes membership from the complete committed graph. */
  related?: {
    tables: readonly KeyedTable[];
    load(
      db: Database,
      changes: readonly IndexChange[],
    ): Promise<readonly IndexMembership[]>;
  };
};

export function defineReadIndex<T extends KeyedTable>(
  table: T,
  spec: {
    name: string;
    columns?: readonly (keyof T["_"]["columns"] & string)[];
    values(row: InferSelectModel<T>): string[];
    project?(row: InferSelectModel<T>, value: string): string | null;
    standing?: true;
    routesUntilAccepted?: string;
    sharedLookup?: true;
    acceptedProjection?: number;
    where(values: readonly string[]): SQL;
    related?: ReadIndex["related"];
  },
): ReadIndex {
  // SAFETY: the index receives rows selected from its declared table.
  return {
    ...spec,
    table,
    values: spec.values as ReadIndex["values"],
    project: spec.project as ReadIndex["project"],
  };
}

/** A declared read: a table's columns, an evidence kind, or the kernel's bindings. */
export type SourceRef =
  | {
      readonly type: "table";
      readonly table: PgTable;
      readonly name: string;
      readonly columns: readonly string[];
      readonly indexes?: readonly ReadIndex[];
      /** Extra non-invalidating columns the reconciler reads from selected rows. */
      readonly select?: readonly string[];
      /** Committed money history informs Catalog inference without an ordering dependency. */
      readonly history?: true;
    }
  | { readonly type: "evidence"; readonly evidence: EvidenceKind }
  | { readonly type: "bindings" };

export const source = {
  table: <T extends PgTable>(
    table: T,
    columns: readonly (keyof T["_"]["columns"] & string)[],
    indexes?: readonly ReadIndex[],
    select?: readonly (keyof T["_"]["columns"] & string)[],
  ): SourceRef => ({
    type: "table",
    table,
    name: getTableName(table),
    columns,
    indexes,
    select,
  }),
  history: <T extends PgTable>(
    table: T,
    columns: readonly (keyof T["_"]["columns"] & string)[],
  ): SourceRef => ({
    type: "table",
    table,
    name: getTableName(table),
    columns,
    history: true,
  }),
  evidence: <T extends KeyedTable>(evidence: EvidenceKind<T>): SourceRef => ({
    type: "evidence",
    evidence,
  }),
  bindings: { type: "bindings" } as const satisfies SourceRef,
};

/**
 * A merge policy port the owning domain supplies: it runs the entity's
 * declared merge (generic/merge `applyMergePolicy` and `finalizeMerge`)
 * inside the apply transaction.
 */
export type MergePort = (
  tx: Database,
  merge: { keepId: string; loserIds: readonly string[]; actor: ActorContext },
) => Promise<void>;

/** Removes records inside the apply transaction (generic/removal for entities). */
export type RemovePort = (
  tx: Database,
  ids: readonly string[],
) => Promise<void>;

/** What a record that should no longer exist becomes. */
type Disposition = "remove" | "keep";

/**
 * What a member reviews when Drift rewrites an accepted record of a write
 * target (ADR 0029 section 11). Changing a `money` column, or removing a row
 * of a `moneyRecord` table, holds as a settlement conflict; changing an
 * `ownership` column holds as a settlement conflict, or as identity ambiguity
 * after a member sweep. Every other written column is descriptive. Every
 * money-lane target declares this, even when both lists are empty.
 */
type ReviewColumns = {
  readonly money: readonly string[];
  readonly ownership: readonly string[];
  readonly moneyRecord?: true;
};

/** A declared write: columns of one reconciled table. */
export type ColumnRef = {
  /** A record table (with `id`), or the kernel's own binding table. */
  readonly table: PgTable;
  /** A rebuildable snapshot row or derived columns on an existing record. */
  readonly projection?: "row" | "columns";
  /** The evidence kind whose bindings this scope may own. */
  readonly bindingKind?: string;
  readonly name: string;
  readonly columns: readonly string[];
  /** Authored catalog values supplied on creation; never owned or re-derived. */
  readonly createOnly?: readonly string[];
  /** Equal Catalog natural keys may share one creation in a coherent batch. */
  readonly coalesceCreation?: (values: readonly ColumnValues[]) => ColumnValues;
  /** Combine additive patches to the same field from one fenced publication. */
  readonly coalesceUpdate?: (
    column: string,
    values: readonly unknown[],
  ) => Json | undefined;
  /** The manifest entity, when the table is an entity's; drives change records and removal. */
  readonly entity: string | null;
  /** How a held Drift rewrite of this target is reviewed; see {@link ReviewColumns}. */
  readonly review?: ReviewColumns;
  /** Fact keys of a written row, so downstream readers find it. */
  readonly keys?: (row: ColumnValues) => Key[];
  /** Scopes a written row starts, other than the writer's own. */
  readonly discovers?: (row: ColumnValues) => ScopeRef[];
  readonly merge?: MergePort;
  /**
   * The entity's transactional delete policy: a domain's delete-by-policy
   * with its hooks. Without one a record is soft deleted, or deleted when the
   * table has no `deletedAt`; only tables that are not entities omit it.
   */
  readonly remove?: RemovePort;
};

export function writes<T extends PgTable>(
  table: T,
  columns: readonly (keyof T["_"]["columns"] & string)[],
  options: {
    projection?: "row" | "columns";
    createOnly?: readonly (keyof T["_"]["columns"] & string)[];
    coalesceCreation?: (values: readonly ColumnValues[]) => ColumnValues;
    coalesceUpdate?: ColumnRef["coalesceUpdate"];
    entity?: string;
    review?: {
      money: readonly (keyof T["_"]["columns"] & string)[];
      ownership: readonly (keyof T["_"]["columns"] & string)[];
      moneyRecord?: true;
    };
    keys?: (row: InferSelectModel<T>) => Key[];
    discovers?: (row: InferSelectModel<T>) => ScopeRef[];
    merge?: MergePort;
    remove?: RemovePort;
  } = {},
): ColumnRef {
  if (
    options.projection &&
    (options.entity || options.createOnly?.length || options.coalesceCreation)
  )
    throw new Error("Projection targets cannot own entity creation");
  if (
    options.coalesceCreation &&
    (columns.length > 0 || !options.createOnly?.length)
  )
    throw new Error("Only authored Catalog creations may coalesce");
  return {
    table,
    name: getTableName(table),
    columns,
    entity: options.entity ?? null,
    review: options.review,
    projection: options.projection,
    createOnly: options.createOnly ?? [],
    coalesceCreation: options.coalesceCreation,
    coalesceUpdate: options.coalesceUpdate,
    // SAFETY: the kernel passes rows read from or written to this table.
    keys: options.keys as ColumnRef["keys"],
    // SAFETY: as above.
    discovers: options.discovers as ColumnRef["discovers"],
    merge: options.merge,
    remove: options.remove,
  };
}

export type Binding = {
  fact: FactRef;
  eventKey: string;
  basis: BindingBasis;
  scope: ScopeRef;
};

type AnsweredValue<O> = {
  readonly status: "answered";
  readonly output: O;
  readonly inputHash: string;
};
type Missing = { readonly status: "missing"; readonly inputHash: null };

export type DecisionInForce = {
  readonly id: string;
  readonly kind: DecisionKind;
  readonly value: Json | null;
  /** A veto channel's vetoed values in force. */
  readonly values: readonly Json[];
  readonly at: Date;
  /** Cubby's own automation wrote it; member and agent choices are not. */
  readonly system?: boolean;
};

export type GapOptions = {
  /** The gap's stable machine cause (`<scope>.<what>`), never member text. */
  cause: string;
  /** How a held baseline carries the gap; `stable` unless it lists candidates. */
  roster?: GapRoster;
  cohort?: string;
  relatedSubjects?: readonly string[];
  since?: Date | null;
  actions?: readonly KernelGapAction[];
};

/**
 * What a subject's candidate pairs resolve to:
 * - `conflict`: two or more pairs are decided same.
 * - `same`: exactly one pair is decided same; it outranks every proof.
 * - `proven`: no pair is decided same and the reconciler proves one open
 *   pair same; the other open pairs are not asked.
 * - `open`: undecided pairs to ask same or distinct about, and only those.
 * - `none`: every pair is distinct or excluded.
 */
type PairResolution<T> =
  | { kind: "conflict"; rows: readonly T[] }
  | { kind: "same"; row: T; decision: DecisionInForce }
  | { kind: "proven"; row: T; proof: string }
  | { kind: "open"; rows: readonly T[] }
  | { kind: "none" };

type PairClassifier<T, X extends string> = {
  /** The other subject of the identity pair. */
  other(row: T): string;
  /** An undecided pair's standing before any proof. */
  classify(row: T): { state: "excluded"; basis: X } | { state: "open" };
  /** A proof among the open pairs, sought only when no pair is decided same. */
  prove?(open: readonly T[]): { row: T; proof: string } | null;
};

type PairClasses<T> = {
  same: readonly { row: T; decision: DecisionInForce }[];
  open: readonly T[];
};

type MemberHoldOptions = Omit<GapOptions, "actions"> & {
  holdKind: MemberHoldKind;
  actions: readonly [KernelGapAction, ...KernelGapAction[]];
};

/** The reconciler's pure context: no database, clock or network. */
export interface Pure {
  /** Identity only; declaring it does not insert a record or reserve storage. */
  identity(
    target: ColumnRef,
    naturalKey: string,
  ): { id: string; shortcode: string | null };
  /** Every assignment in force for a subject, keyed by field. */
  assignments(subject: string): ReadonlyMap<string, DecisionInForce>;
  /** Resolve a retained id or shortcode through identity redirects on reads. */
  reference(
    entity: ShortcodeType,
    ref: string,
    options?: { format?: "id" | "shortcode" },
  ): string | null;
  /**
   * `request: false` reads an existing answer without owing a producer call.
   * `fill: true` marks an ask whose answer can only fill a value no accepted
   * record holds.
   * `optional: true` lets an explicit abandonment settle this input without
   * requiring a member answer. Every consumer must mark it optional.
   */
  answer<I, O>(
    kind: AskKind<I, O>,
    input: I,
    options?: {
      request?: boolean;
      fill?: boolean;
      optional?: boolean;
    },
  ): AnsweredValue<O> | Missing;
  /**
   * The decision in force: by field (assignment, veto), by the other subject
   * (identity), or for the subject alone (rejection).
   */
  decision(
    channel: DecisionChannel,
    subject: string,
    slot?: string | null,
  ): DecisionInForce | null;
  /** In-force identity decisions keyed by other subject, under the same subject fence as decision(). */
  identityDecisions(subject: string): ReadonlyMap<string, "same" | "distinct">;
  /**
   * Classify every candidate pair of `subject`: decided same, open, or (left
   * out) distinct or excluded. The roster form, for a subject that may be the
   * same as several candidates; the caller owns cardinality.
   */
  classifyPairs<T, X extends string>(
    subject: string,
    candidates: readonly T[],
    classifier: Omit<PairClassifier<T, X>, "prove">,
  ): PairClasses<T>;
  /**
   * Resolve every candidate pair of `subject` once: member identity decisions,
   * then the reconciler's exclusions and proof. Order-independent; a decided
   * pair is never open.
   */
  resolvePairs<T, X extends string>(
    subject: string,
    candidates: readonly T[],
    classifier: PairClassifier<T, X>,
  ): PairResolution<T>;
  /** The natural keys this scope owns now, for each declared write table. */
  existing(target: ColumnRef): readonly string[];
  /** The id of a record this scope owns, for decisions about it; null before it exists. */
  recordId(target: ColumnRef, naturalKey: string): string | null;
  /** The stored row of a record this scope owns; null before it exists. */
  stored(target: ColumnRef, naturalKey: string): ColumnValues | null;
  attach(
    target: ColumnRef,
    naturalKey: string,
    id: string,
    options?: { decision: string },
  ): void;
  record(
    target: ColumnRef,
    naturalKey: string,
    values: ColumnValues,
    options?: { provenance?: Record<string, string>; authored?: boolean },
  ): string;
  /**
   * Set declared columns of an existing record or publish a disposable
   * snapshot row for an existing entity.
   */
  patch(
    target: ColumnRef,
    id: string,
    values: ColumnValues,
    options?: { provenance?: Record<string, string> },
  ): void;
  /**
   * The explicit disposition of a record that should no longer exist.
   * `decision` names the current Decision that requires the removal, so a
   * held baseline applies it with that decision's other changes.
   */
  retire(
    target: ColumnRef,
    naturalKey: string,
    disposition: Disposition,
    options?: { decision?: string },
  ): void;
  /** Whether the accepted evidence changed, or null before the first reconciliation. */
  readonly evidenceChanged: boolean | null;
  /** This visit can reuse retained Answers but cannot request new ones. */
  readonly storedAnswersOnly: boolean;
  /** On an ordinary write wake, whether a named accepted input changed. Null for other visits. */
  changedSinceAcceptance(keys: readonly Key[]): boolean | null;
  /** Evidence bindings this scope already owns. */
  existingBindings(): readonly Binding[];
  bind(fact: FactRef, eventKey: string, basis?: "proven" | "decision"): void;
  /** Keep this scope's exact accepted binding during an otherwise reviewed rewrite. */
  keepBaselineBinding(fact: FactRef, eventKey: string): void;
  /** Merge existing ids or local natural keys through the declared policy; a member may name the survivor. */
  merge(
    target: ColumnRef,
    survivor: string,
    absorbed: string,
    basis: "proof" | "decision",
    options?: { keepId?: string },
  ): void;
  /**
   * Discovers a downstream scope outside the applying batch.
   * Own-scope and change-only emits follow a nonempty published difference,
   * including when the target is in the applying batch.
   */
  emit(scope: ScopeRef, options?: { when: "changed" }): void;
  /**
   * Accepted inputs disagree without a safe automatic replacement. Applies no
   * records. Raises agent work on `input` unless `asked` says the
   * reconciler already raised the one gap that settles it.
   */
  disagree(input: string, options?: { asked: true }): void;
  gap: {
    evidence(input: string, actor: KernelActor, options: GapOptions): void;
    answer(input: string, actor: KernelActor, options: GapOptions): void;
    agent(input: string, options: GapOptions): void;
    hold(input: string, options: MemberHoldOptions): void;
    choose(
      input: string,
      options: GapOptions & {
        holdKind: MemberHoldKind;
        actions: readonly KernelGapAction[];
      },
    ): void;
    time(input: string, until: Date, options: GapOptions): void;
    unsupported(input: string, options: GapOptions): void;
  };
  done(): Desired;
}

/** What a reconcile returns: built only through {@link Pure}. */
export type Desired = {
  readonly attachments?: readonly {
    decision?: string;
    target: ColumnRef;
    naturalKey: string;
    id: string;
  }[];
  readonly disagreements: readonly string[];
  readonly records: readonly DesiredRecord[];
  readonly patches: readonly {
    target: ColumnRef;
    id: string;
    values: Readonly<ColumnValues>;
    provenance: Readonly<Record<string, string>>;
  }[];
  readonly retired: readonly {
    target: ColumnRef;
    naturalKey: string;
    disposition: Disposition;
    decision?: string;
  }[];
  readonly bindings: readonly {
    fact: FactRef;
    eventKey: string;
    basis: "proven" | "decision";
  }[];
  readonly keptBaselineBindings?: readonly {
    fact: FactRef;
    eventKey: string;
  }[];
  readonly merges: readonly {
    target: ColumnRef;
    survivor: string;
    absorbed: string;
    basis: "proof" | "decision";
    keepId?: string;
  }[];
  readonly emits: readonly ScopeRef[];
  readonly changeFollowups: readonly ScopeRef[];
  readonly gaps: readonly KernelGap[];
  readonly asks: readonly { kind: AskKind; input: unknown }[];
};

export type DesiredRecord = {
  readonly id: string;
  readonly shortcode: string | null;
  readonly target: ColumnRef;
  readonly naturalKey: string;
  readonly values: Readonly<ColumnValues>;
  readonly provenance: Readonly<Record<string, string>>;
  readonly revives?: boolean;
  /** A member-authored creation cannot be absorbed by an automatic proof. */
  readonly authored?: boolean;
};

export type Reconciler<In = unknown> = {
  readonly type: "reconciler";
  readonly scope: string;
  readonly lane: KernelLane;
  /**
   * The household write gate its publication takes, when it differs from the
   * claim lane: mail-state reconcilers claim in the money lane but publish
   * under the mail gate so they never wait on money writers.
   */
  readonly writeGate?: GateLane;
  readonly version: number;
  readonly after: readonly string[];
  readonly reads: readonly SourceRef[];
  readonly writes: readonly ColumnRef[];
  /** Identity kinds whose saved references this reconciler resolves under a fence. */
  readonly identityKinds?: readonly ShortcodeEntity[];
  /** The asks `reconcile` may read; their prompt versions are part of its rules. */
  readonly asks: readonly AskKind[];
  /** The policy stamp a scope records at its last visit. */
  readonly rules: string;
  /** What Cubby may decide about this reconciler's Drift without a member. */
  readonly drift?: DriftPolicy;
  /**
   * Revisions of gap causes this reconciler rechecks. Bumping one revisits
   * only the scopes holding a gap of that cause at an older revision.
   */
  readonly causes?: Readonly<Record<string, number>>;
  /** Find new scopes from committed output keys, including when no prior scope read them. */
  discover?(keys: readonly Key[]): SQL | null;
  /**
   * The scopes that read a changed key, resolved from current rows
   * (ADR 0029, "Invalidation and publication").
   */
  readonly dependents?: Dependents;
  /**
   * Tables whose row keys `discover` reads. A reported change to one of them
   * raises its rows even when no declared read covers the changed columns.
   */
  readonly discoversFrom?: readonly PgTable[];
  load(reads: Reads, keys: readonly string[]): Promise<Map<string, In>>;
  /** Publish owned gap effects in the fenced transaction. */
  publishGaps?(
    tx: Database,
    scope: ScopeRef,
    gaps: KernelGap[],
  ): Promise<KernelGap[]>;
  reconcile(input: In, c: Pure): Desired;
};

/**
 * Cubby's own Drift decisions (ADR 0029 section 11). Without a policy a money
 * lane fills nothing and every rewrite of its accepted records waits on a
 * member.
 */
export type KeyedMatch = {
  rule: string;
  receipt?: {
    entityKind: AuditEntityKind;
    entityId: string;
    changes: Record<string, AuditFieldChange>;
  };
  verify(): Promise<void>;
};

export type DriftPolicy = {
  /**
   * A member-reviewed proposal that is the scope's first booking. Approval
   * records the authority Decision (assignment, set, true) before re-deriving,
   * then publishes only when the re-derived plan, normalized by `replay`,
   * still hashes to the reviewed proposal.
   */
  firstBooking?: {
    applies(input: {
      scope: ScopeRef;
      diff: Difference;
      storedBindings: Computed["storedBindings"];
    }): boolean;
    authority(scope: ScopeRef): { subject: string; field: string };
    replay?(reviewed: Difference, accepted: DriftPlan): DriftPlan;
  };

  /** Authorize only this exact publication, under the apply gate. Verify it again after writes. */
  keyedMatch?(
    tx: Database,
    computed: Computed,
    diff: Difference,
  ): Promise<KeyedMatch | null>;

  /** Prove an isolated insert and return the facts it must preserve. */
  provesInsert?(
    tx: Database,
    scope: ScopeRef,
    row: { table: string; id: string; values: ColumnValues },
    inserted: boolean,
  ): Promise<Json | null>;
  /**
   * Prove a first booking over an empty cutover baseline conserves money the
   * household already recorded (a posted bank charge, say). Read before the
   * writes from the proposed rows and after them (`written`) from storage, it
   * returns the facts the booking must preserve, or null when the rows do not
   * settle that money exactly. Unequal reads roll the approval back to a
   * member.
   */
  conservesFirstAllocation?(
    tx: Database,
    scope: ScopeRef,
    rows: readonly { table: string; id: string; values: ColumnValues }[],
    written: boolean,
  ): Promise<Json | null>;
  /** Recheck independent current evidence for moves without a member binding. */
  provesCorrections?(
    tx: Database,
    corrections: readonly { fact: { kind: string; id: string }; to: string }[],
  ): Promise<boolean>;
  /**
   * The canonical money facts a Cubby-approved rewrite must keep, read inside
   * the approval's write transaction before and after its writes from the
   * rows the scope owns or would write. Unequal reads roll the approval back
   * and leave it to a member.
   */
  conserved?(
    tx: Database,
    rows: readonly { table: string; id: string; values: ColumnValues }[],
  ): Promise<Json>;
  /**
   * Optional comparator for `conserved` snapshots when a domain permits a
   * specific invariant-preserving transition (for example, splitting an
   * aggregate allocation Expense into itemized lines with equal total,
   * attributions, allocations, and effective spending categories). Defaults to
   * canonical JSON equality.
   */
  conserves?(before: Json, after: Json): boolean;
};

/**
 * A change a writer made outside a reconciler's publication, reported inside
 * its transaction (ADR 0029 section 4). The writer states the fact; the
 * kernel derives every key it touches and dirties the scopes that read them.
 *
 * - Rows: the table, ids and columns written. A `created` record also starts
 *   its `fields` and `quality` scopes; `before` and `after` spare the kernel
 *   reading the rows' index memberships again.
 * - Index: values of a related read index reaffirmed without a row write.
 * - Identities: public identities minted, moved or tombstoned.
 */
export type KernelChange =
  | {
      table: PgTable | string;
      ids: readonly string[];
      columns: readonly string[];
      discovers?: readonly ScopeRef[];
      entity?: string;
      created?: boolean;
      /**
       * The written rows' values before the write, for a writer that can
       * report them: their read-index memberships are raised too, whether or
       * not a stored membership exists.
       */
      before?: readonly ColumnValues[];
      /**
       * Every written row's complete current values (a `returning()` of all
       * columns with no later write), so they are not read again.
       */
      after?: readonly ColumnValues[];
    }
  | {
      index: Pick<ReadIndex, "name">;
      values: readonly string[];
      reason: string;
    }
  | {
      identities: readonly {
        id: string;
        kind: string;
        shortcode: string | null;
      }[];
    };

export function defineReconciler<In>(spec: {
  scope: string;
  lane: KernelLane;
  writeGate?: GateLane;
  version: number;
  after?: string[];
  reads: SourceRef[];
  writes: ColumnRef[];
  identityKinds?: readonly ShortcodeEntity[];
  asks?: readonly AskKind[];
  drift?: DriftPolicy;
  causes?: Reconciler<In>["causes"];
  discover?: Reconciler<In>["discover"];
  dependents?: Dependents;
  discoversFrom?: readonly PgTable[];
  publishGaps?: Reconciler<In>["publishGaps"];
  load(reads: Reads, keys: readonly string[]): Promise<Map<string, In>>;
  reconcile(input: In, c: Pure): Desired;
}): Reconciler<In> {
  const asks = spec.asks ?? [];
  return {
    type: "reconciler",
    ...spec,
    after: spec.after ?? [],
    asks,
    rules: [
      `v${spec.version}`,
      ...asks.map((ask) => `${ask.feature}@${ask.promptVersion}`).sort(),
    ].join("|"),
  };
}

/** A claim lent to a machinery pass run; its writes publish only while it is live. */
export type MachineryPassClaim = {
  readonly token: string;
  readonly name: string;
  readonly key: string;
  /** The admission class of this claim, including any member promotion. */
  readonly workClass: WorkClass;
  readonly deadline: Date;
  readonly retryingExhausted?: boolean;
  /** The runner reserved this page when recovery used the rest of its slice. */
  readonly startAfterSlice?: boolean;
  /**
   * Aborts with `ClaimLapsedError` once `renew` finds the claim lost. External
   * reads the next owner repeats take it; an Ask's paid call keeps its own
   * claim, because the next owner waits on a sent Ask instead of re-sending it.
   */
  readonly signal: AbortSignal;
  /** Extends claim_deadline_ms in HouseholdMachineryDO; aborts signal if lost. */
  renew(): Promise<boolean>;
  /**
   * Verifies the DO claim is still live (fast in-memory/DO check; does NOT query `"Pass"`).
   * Throws ClaimLapsedError if superseded or cancelled.
   */
  fence(tx: Database): Promise<void>;
  /**
   * Runs `work` inside a Neon transaction under `enterHouseholdGate(tx, "queued", budget)`
   * after checking claim liveness.
   */
  fenced<T>(work: (tx: Database) => Promise<T>): Promise<T>;
  /**
   * Persists an intermediate cursor checkpoint to HouseholdMachineryDO via `checkpointPass`
   * after `tx` commits (or immediately if outside a tx).
   */
  checkpoint(tx: Database, cursor: Json | null): Promise<void>;
};

export type Claim = MachineryPassClaim;

export type PassResult = {
  cursor: Json | null;
  done: boolean;
  /** Omit to continue now, or set null to wait for a dependency's wake. */
  availableAt?: Date | null;
  waitCause?: KernelWaitCause;
  /** Return first admission to the civil-time gate without changing retry time. */
  waitForDaylight?: true;
  /** Report skipped items while atomically checkpointing the successful page. */
  itemError?: Error;
  /** Record a page duration in the Pass row at settlement. */
  durationSample?: { ms: number; at: string };
  /** For derived.snapshot: preserve cycle history into a pending restart cursor. */
  restartCursorOverride?: Json | null;
  /**
   * Optional stable idempotency key for non-idempotent `publish(tx)` effects.
   * Committed in Neon alongside `publish(tx)` so a crash between Neon commit
   * and DO checkpoint/settlement ack never replays the domain write.
   */
  effectKey?: string;
  /** Publish prepared output in the same fenced transaction as the cursor. */
  publish?(tx: Database): Promise<void>;
  /** Refund preparation bookkeeping when a transient publication failure retains the cursor. */
  onPublicationRetry?(error: UnparsedError): Promise<void>;
};

export type MachineryPass = {
  readonly type: "pass";
  readonly name: string;
  readonly activeStart?: "restart" | "restart-now" | "restart-on-member";
  readonly restartFloorMs?: number;
  /** Owns an automatic retry after the final backoff instead of requiring a member start. */
  readonly retryExhausted?: true;
  /** Last page result to keep visible while the next cycle waits to start. */
  readonly resultCursorField?: string;
  /** A child of the current admitted operation, including inline member writes. */
  readonly continuation?: true;
  /** A page can publish an atomic workflow step even during routine work. */
  readonly atomicWrites?: true;
  readonly routinePriority?: true;
  /** Write gate lane for `claim.fenced` transactions (defaults to `"money"`). */
  readonly gateLane?: GateLane;
  /** True for keyed one-shots deleted on done (mail.admission-release, location.inventory, image.metadata). */
  readonly ephemeral?: true;
  /** Run this page in its own queue slice, outside the explicit drain. */
  readonly separateFromDrain?: true | { cursorFlags: readonly string[] };
  /** The drain can claim these pages but leaves future pages to their own wake. */
  readonly untrackedDrainCursorFlags?: readonly string[];
  /** Release work waiting on a failed page in its settlement transaction. */
  afterFailure?(tx: Database, cursor: Json | null): Promise<void>;
  readonly key?: (input: Json) => string;
  run(
    db: Database,
    cursor: Json | null,
    claim: MachineryPassClaim,
  ): Promise<PassResult>;
};
export type Pass = MachineryPass;

export function definePass(spec: Omit<MachineryPass, "type">): MachineryPass {
  return { type: "pass", ...spec };
}

export type NeedsYouOfferProvider = {
  readonly entities: readonly string[];
  load(
    db: Database,
    memberPartyId: string,
  ): Promise<readonly NeedsYouSupplement[]>;
};

export type DomainModule = {
  readonly type: "module";
  readonly name: string;
  readonly entities: readonly string[];
  readonly edges: readonly EdgeDefinition[];
  readonly evidence: readonly EvidenceKind[];
  readonly asks: readonly AskKind[];
  readonly reconcilers: readonly Reconciler[];
  readonly passes: readonly Pass[];
  readonly machinery: readonly MachineryCapability[];
  readonly needsYouOffers: readonly NeedsYouOfferProvider[];
};

export function defineModule(spec: {
  name: string;
  entities?: readonly string[];
  edges?: readonly EdgeDefinition[];
  evidence?: readonly EvidenceKind[];
  asks?: readonly AskKind[];
  reconcilers?: readonly Reconciler[];
  passes?: readonly Pass[];
  machinery?: readonly MachineryCapability[];
  needsYouOffers?: readonly NeedsYouOfferProvider[];
}): DomainModule {
  return {
    type: "module",
    name: spec.name,
    entities: spec.entities ?? [],
    edges: spec.edges ?? [],
    evidence: spec.evidence ?? [],
    asks: spec.asks ?? [],
    reconcilers: spec.reconcilers ?? [],
    passes: spec.passes ?? [],
    machinery: spec.machinery ?? [],
    needsYouOffers: spec.needsYouOffers ?? [],
  };
}

/** A decision to record. `slot` is the field, the vetoed value's field, or the other subject. */
export type DecisionInput = {
  channel: DecisionChannel;
  kind: DecisionKind;
  subject: string;
  /** assignment and veto: the field; identity: the other subject. */
  field?: string | null;
  value?: Json | null;
  proposalHash?: string | null;
  /** Scopes this decision starts beyond those that read its subject. */
  scopes?: readonly ScopeRef[];
};
export type DecisionRef = { id: string; subject: string };

export type Outcome = {
  scope: ScopeRef;
  /** A wait with gaps is a persisted scope outcome; an empty wait means its claim was unavailable. */
  status: "applied" | "conflict" | "failed" | "waiting" | "clean";
  gaps: readonly KernelGap[];
  /** Accepted inputs the run could not reconcile; the scope applied no records. */
  disagreements?: readonly string[];
  error?: string;
  /** Original failure for transactional writers; persisted diagnostics use error. */
  cause?: unknown;
};
