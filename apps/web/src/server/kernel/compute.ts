/**
 * Load and compute for one batch of scopes of one kind (ADR 0029 sections 2
 * and 3). `load` runs first; `reconcile` then runs as a pure function. When
 * it asks for answers or decisions the batch has not loaded, the kernel loads
 * them for the whole batch in one statement each and runs `reconcile` again,
 * so a batch issues a bounded number of statements however many scopes it has.
 */
import type {
  KernelActor,
  KernelGap,
  MemberHoldKind,
} from "@cubby/schemas/kernel/stage";
import {
  decisionKind,
  GROUP_ANSWER_FIELD,
  sourceActor,
} from "@cubby/schemas/kernel/stage";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, sql } from "drizzle-orm";

import {
  withDatabaseOperationMetrics,
  withDatabaseOperationPhase,
} from "~/server/db/db-observability";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import {
  textArrayParam,
  columnArrayParam,
} from "~/server/db/helpers/array-param";
import { recordKey } from "~/server/db/kernel-schema";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";
import { isShortcodeEntity } from "~/server/entity-kernel/repo/entity-identity";
import {
  findPgError,
  isTransactionTimeout,
  isTransientConnectionError,
} from "~/server/errors/db-errors";
import { classifyWorkFailure } from "~/server/kernel/failure";
import { isoText } from "~/server/kernel/sql-time";
import { withTrace } from "~/server/observability/tracing";

import { askIsStuck, askSettled, type AskCondition } from "./ask-gap";
import type {
  AskKind,
  Binding,
  ColumnRef,
  ColumnValues,
  DecisionInForce,
  Desired,
  DesiredRecord,
  FactRef,
  GapOptions,
  Json,
  Key,
  Pure,
  Reconciler,
  ScopeRef,
} from "./define";
import { assertResolvableReads } from "./dependents";
import {
  askEnvelope,
  envelopeText,
  inputHashOf,
  type AskEnvelope,
} from "./envelope";
import { ABSENT, fingerprint, type Fingerprint } from "./fingerprint";
import { askGapCause, gapClass } from "./held-gap";
import { entityShortcodes } from "./identity-keys";
import {
  answerKey,
  decisionKey,
  indexKey,
  rowKey,
  recordIdentity,
  recordShortcode,
  VETO_SEPARATOR,
} from "./keys";
import {
  acceptedContentKey,
  createReads,
  idColumn,
  rowIdentity,
  KernelContractError,
  KeyLedger,
  type AnswerLoader,
  type ReadMode,
} from "./reads";
import {
  isBindingWrite,
  validateKernelReadKeys,
  type KernelRegistry,
} from "./registry";
import {
  acceptedPrints,
  changesAcceptedEvidence,
  changesAcceptedInput,
  hasAcceptedOutput,
  printChanged,
  readScopeHistory,
  retainedRequest,
} from "./scope-history";

type Q = Pick<RepositoryQueryClient, "select" | "execute">;

type EntityReference = Pick<
  typeof entityIdentity.$inferSelect,
  "id" | "kind" | "shortcode" | "mergedIntoId" | "deletedAt"
>;

/** Rounds of demand-driven loading before a scope is failed as unstable. */
const MAX_ROUNDS = 8;

type OwnedRecord = {
  target: ColumnRef;
  naturalKey: string;
  entityId: string;
  minted: boolean;
  rejected: boolean;
  /** The stored row the load saw; the apply compares against it. */
  stored: ColumnValues | null;
};

type MissingAnswer = {
  kind: AskKind;
  envelope: AskEnvelope;
  inputHash: string;
  /** Every read of this envelope fills a value no accepted record holds. */
  fill: boolean;
  /** The answer may be declined without leaving required work unfinished. */
  optional: boolean;
};

type AnswerRead = {
  inputHash: string;
  output: Json | null;
  createdAt: number | null;
  envelope?: AskEnvelope;
};

type UsedAnswer = {
  kind: AskKind;
  inputHash: string;
};

export type Computed = {
  scope: ScopeRef;
  reconciler: Reconciler;
  /** Every key the scope read, with the fingerprint of what it saw. */
  keys: ReadonlyMap<Key, Fingerprint>;
  desired: Desired | null;
  error: unknown;
  owned: readonly OwnedRecord[];
  storedBindings: readonly Binding[];
  /** Evidence facts the load read, in read order. */
  facts: readonly FactRef[];
  observations: ReturnType<KeyLedger["observationsOf"]>;
  localKeys: ReadonlySet<Key>;
  /** A visit that updates only the reconciler stamp. */
  stampOnly?: { legacy: boolean };
  /** Stored rows of records the scope patches, by table name then id. */
  patched: ReadonlyMap<string, ReadonlyMap<string, ColumnValues>>;
  missing: readonly MissingAnswer[];
  answers: readonly UsedAnswer[];
  decisions: readonly { subject: string; id: string }[];
  inputsHash: string;
  durationMs: number;
  /**
   * An unaccepted binding read returned a baseline row. Only then can a
   * `hideBaseline` computation differ from this one: every other read is the
   * same in both modes.
   */
  readBaseline: boolean;
};

export type ComputeMode = ReadMode & {
  /** Assignments treated as released, for a reset preview that writes nothing. */
  released?: readonly { subject: string; field: string }[];
  /** Ordinary claimed visits check accepted inputs before pure reconciliation. */
  visit?: {
    followups: ReadonlySet<string>;
    storedAnswersOnly?: ReadonlySet<string>;
    writes?: ReadonlySet<string>;
  };
};

/** The record key's entity column: the manifest entity, or the table name. */
export const recordEntity = (target: ColumnRef) => target.entity ?? target.name;

type DecisionRow = {
  id: string;
  channel: string;
  subject: string;
  slot: string;
  kind: string;
  value: Json | null;
  at: string;
  /** Absent rows are treated as a member's, the protective reading. */
  actorKind?: string;
};

type Tracked = {
  answers: Map<
    string,
    {
      kind: AskKind;
      envelope: AskEnvelope;
      request: boolean;
      fill: boolean;
      optional: boolean;
    }
  >;
  subjects: Set<string>;
  references: Map<string, string[]>;
};

type DemandState = {
  readonly loadedReferences: ReadonlySet<string>;
  readonly answers: ReadonlyMap<string, AnswerRead>;
  readonly loadedSubjects: ReadonlySet<string>;
  readonly wantedReferences: Set<string>;
  readonly wantedAnswers: Map<
    string,
    { kind: AskKind; envelope: AskEnvelope; scopes: Set<string> }
  >;
  readonly wantedSubjects: Map<string, Set<string>>;
};

/** Record a scope's unloaded demands and report whether any require another round. */
function collectScopeDemands(
  scopeKey: string,
  tracked: Tracked,
  demand: DemandState,
): boolean {
  let needsLoad = false;
  for (const ref of tracked.references.keys())
    if (!demand.loadedReferences.has(ref)) {
      demand.wantedReferences.add(ref);
      needsLoad = true;
    }
  for (const [text, request] of tracked.answers)
    if (!demand.answers.has(text)) {
      const wanted = demand.wantedAnswers.get(text) ?? {
        ...request,
        scopes: new Set<string>(),
      };
      wanted.scopes.add(scopeKey);
      demand.wantedAnswers.set(text, wanted);
      needsLoad = true;
    }
  for (const subject of tracked.subjects)
    if (!demand.loadedSubjects.has(subject)) {
      const wanted = demand.wantedSubjects.get(subject) ?? new Set<string>();
      wanted.add(scopeKey);
      demand.wantedSubjects.set(subject, wanted);
      needsLoad = true;
    }
  return needsLoad;
}

function rethrowLockedTransactionError(
  error: unknown,
  locked: boolean | undefined,
): void {
  if (
    locked &&
    (isTransientConnectionError(error) ||
      isTransactionTimeout(error) ||
      Boolean(findPgError(error)))
  )
    throw error;
}

async function computeBatchInPhase(
  q: Q,
  registry: KernelRegistry,
  reconciler: Reconciler,
  scopes: readonly ScopeRef[],
  mode: ComputeMode,
): Promise<Computed[]> {
  const started = performance.now();
  const ledger = new KeyLedger();
  const scopeKeys = scopes.map((scope) => scope.key);
  /** The fingerprint each kernel-loaded key first read in this phase. */
  const loadedPrints = new Map<Key, Fingerprint>();
  const observe = (prints: ReadonlyMap<Key, Fingerprint>) => {
    for (const [key, print] of prints)
      if (!loadedPrints.has(key)) loadedPrints.set(key, print);
  };
  let history: Awaited<ReturnType<typeof readScopeHistory>> = new Map();
  const historyRead = readScopeHistory(q, scopes).then((loaded) => {
    history = loaded;
  });
  const retainedFor = (envelope: AskEnvelope, scope: string) =>
    retainedRequest(history.get(scope), envelope);
  const answerText = (envelope: AskEnvelope, retainedHash?: string) =>
    retainedHash
      ? `${envelopeText(envelope)}:${retainedHash}`
      : envelopeText(envelope);
  /** Answers by envelope text: the row's output, or null once known missing. */
  const answers = new Map<string, AnswerRead>();
  // Load-time callers share queued, in-flight and completed reads for this phase.
  const pendingAnswerReads = new Map<string, Promise<void>>();
  let queuedAnswers = new Map<
    string,
    { kind: AskKind; envelope: AskEnvelope; scopes: Set<string> }
  >();
  let answerFlush: Promise<void> | null = null;
  const readAnswers: AnswerLoader = async (asking, requested) => {
    await historyRead;
    const texts = requested.map(({ kind, input }) => {
      const envelope = askEnvelope(kind, input);
      const retained = retainedFor(envelope, asking[0]!);
      const shared =
        retained &&
        asking.every(
          (scope) =>
            retainedFor(envelope, scope)?.inputHash === retained.inputHash,
        );
      const text = answerText(
        envelope,
        shared ? retained.inputHash : undefined,
      );
      if (answers.has(text) || pendingAnswerReads.has(text)) return text;

      queuedAnswers.set(text, {
        kind,
        envelope,
        scopes: new Set(asking),
      });
      answerFlush ??= Promise.resolve().then(async () => {
        const wanted = queuedAnswers;
        queuedAnswers = new Map();
        answerFlush = null;
        try {
          await loadAnswers(q, wanted, answers, ledger, observe, history);
        } finally {
          for (const key of wanted.keys()) pendingAnswerReads.delete(key);
        }
      });
      pendingAnswerReads.set(text, answerFlush);
      return text;
    });
    await Promise.all(
      new Set(texts.map((text) => pendingAnswerReads.get(text))),
    );
    return texts.map((text, index) => {
      const known = answers.get(text);
      if (!known)
        throw new KernelContractError("Answer read completed without a result");
      const key = answerKey(known.inputHash);
      // The first read fingerprinted the output, even for a miss.
      for (const scope of asking) {
        ledger.record(scope, loadedPrints, [key]);
        if (known.output !== null && known.createdAt !== null)
          ledger.recordLoaderAnswer(
            scope,
            known.inputHash,
            requested[index]!.kind,
            known.createdAt,
          );
      }
      return known.output;
    });
  };
  const baselineReaders = new Set<string>();
  const reads = createReads(
    q,
    reconciler,
    scopeKeys,
    ledger,
    mode,
    readAnswers,
    baselineReaders,
  );
  const released = new Set(
    (mode.released ?? []).map(
      (entry) => `${entry.subject}\u0000${entry.field}`,
    ),
  );

  let inputs: Map<string, unknown>;
  let owned: Map<string, OwnedRecord[]>;
  try {
    [inputs, owned] = await Promise.all([
      reconciler.load(reads, scopeKeys),
      loadOwned(q, reconciler, scopes),
      historyRead,
    ]);
  } catch (error) {
    // A dead connection, expired transaction, or aborted locked transaction
    // cannot return a normal result without causing a follow-up COMMIT error.
    rethrowLockedTransactionError(error, mode.locked);
    const failure = classifyWorkFailure(error);
    // A keyed loader can reject one scope's malformed evidence. Retry smaller
    // batches for target faults; shared capacity and control failures retain
    // the batch instead of repeating its reads on an unusable connection.
    if (
      scopes.length > 1 &&
      !mode.locked &&
      (failure.kind === "isolated" || failure.kind === "failed")
    ) {
      const middle = Math.ceil(scopes.length / 2);
      const results: Computed[] = [];
      for (const group of [scopes.slice(0, middle), scopes.slice(middle)])
        results.push(
          ...(await computeBatchInPhase(q, registry, reconciler, group, mode)),
        );
      return results;
    }
    return scopes.map((scope) =>
      failed(scope, reconciler, error, performance.now() - started),
    );
  }

  const sharedPrefixes = reconciler.reads.flatMap((source) =>
    source.type === "table"
      ? (source.indexes ?? []).flatMap((index) =>
          index.sharedLookup ? [`index:${index.name}:`] : [],
        )
      : [],
  );
  const sharedLookup = (key: string) =>
    sharedPrefixes.some(
      (prefix) =>
        key.startsWith(prefix) || key.startsWith(acceptedContentKey(prefix)),
    );
  const skipped = new Set<string>();
  if (mode.visit) {
    const visited = scopes.filter(
      (scope) =>
        history.get(scope.key)?.reconciledAt &&
        !mode.visit!.followups.has(scope.key),
    );
    // Accepted decisions, answers and identities are otherwise loaded only
    // once the reconciler asks for them; fingerprint them now to compare.
    const { prints: kernelPrints, decidedAt } = await readKernelPrints(
      q,
      visited.flatMap((scope) =>
        acceptedPrints(history.get(scope.key)!).map(([key]) => key),
      ),
    );
    observe(kernelPrints);
    for (const scope of visited) {
      const prior = history.get(scope.key)!;
      const read = ledger.of(scope.key);
      const acceptedAt = Date.parse(prior.reconciledAt ?? "");
      const acceptedPrint = new Map(acceptedPrints(prior));
      // A Decision key the load also reads (a filtered `selectEach`) carries
      // both reads once `reconcile` loads the whole subject. An accepted print
      // equal to the load's alone means `reconcile` never loaded the subject,
      // unless the subject was decided since: a print recorded before the
      // kernel kept its own source hid that read behind the load's.
      const loadOnly = (key: Key) =>
        read.has(key) &&
        acceptedPrint.get(key) === read.get(key) &&
        !((decidedAt.get(key) ?? Number.NEGATIVE_INFINITY) >= acceptedAt);
      const current = (key: Key) => {
        const kernel = kernelPrints.get(key);
        if (kernel === undefined || !key.startsWith("decision:"))
          return read.get(key) ?? kernel;
        return loadOnly(key)
          ? read.get(key)
          : ledger.printWith(scope.key, key, KERNEL_DECISIONS, kernel);
      };
      const acceptedOutput = hasAcceptedOutput(
        owned.get(scope.key),
        prior.bindings,
      );
      const accepted =
        prior.basis?.facts !== undefined ||
        acceptedOutput ||
        prior.bindings.length > 0;
      const protectSharedLookups = acceptedOutput || !prior.hasOpenGap;
      if (
        accepted &&
        !changesAcceptedInput(
          prior,
          ledger,
          scope,
          (key) => protectSharedLookups && sharedLookup(key),
          current,
        )
      ) {
        skipped.add(scope.key);
        const kept = acceptedPrints(prior).flatMap(([key]) =>
          kernelPrints.has(key) ? [key] : [],
        );
        const decisionKeys = kept.filter(
          (key) => key.startsWith("decision:") && !loadOnly(key),
        );
        const otherKeys = kept.filter((key) => !key.startsWith("decision:"));
        if (decisionKeys.length)
          ledger.record(
            scope.key,
            kernelPrints,
            decisionKeys,
            KERNEL_DECISIONS,
          );
        if (otherKeys.length) ledger.record(scope.key, kernelPrints, otherKeys);
      }
    }
  }

  const decisions = new Map<string, DecisionRow[]>();
  const decisionsBySlot = new Map<string, Map<string, DecisionRow>>();
  const loadedSubjects = new Set<string>();
  const usedBy = new Map<string, Tracked>(
    scopes.map((scope) => [
      scope.key,
      {
        answers: new Map(),
        subjects: new Set<string>(),
        references: new Map<string, string[]>(),
      },
    ]),
  );

  const identityKey = (ref: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)
      ? rowKey("Entity", ref.toLowerCase())
      : indexKey(entityShortcodes.name, ref.toUpperCase());
  const fencesIdentity = Boolean(reconciler.identityKinds?.length);
  const shortcodeOwners = new Map<string, string>();
  const entityReferences = new Map<string, EntityReference>();
  const loadedReferences = new Set<string>();
  const sortedScopes = [...scopes].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  const hasCoalesceCreation = reconciler.writes.some(
    (target) =>
      !isBindingWrite(target) && target.coalesceCreation !== undefined,
  );
  // Scopes that need no additional inputs and share no coalesced creation or
  // newly minted shortcode are invariant across subsequent demand-loading rounds.
  const settledScopes = new Set<string>();

  const results = new Map<
    string,
    { desired: Desired | null; error: unknown }
  >();
  for (let round = 0; ; round++) {
    if (hasCoalesceCreation) results.clear();
    const wantedAnswers = new Map<
      string,
      { kind: AskKind; envelope: AskEnvelope; scopes: Set<string> }
    >();
    const wantedSubjects = new Map<string, Set<string>>();
    const wantedReferences = new Set<string>();
    const creations = new Map<
      string,
      { id: string; shortcode: string | null }
    >();
    const creationValues = new Map<
      string,
      { inputs: ColumnValues[]; value: ColumnValues }
    >();
    for (const scope of sortedScopes) {
      if (settledScopes.has(scope.key)) continue;
      if (skipped.has(scope.key)) {
        results.set(scope.key, { desired: null, error: null });
        if (!hasCoalesceCreation) settledScopes.add(scope.key);
        continue;
      }
      const tracked = usedBy.get(scope.key)!;
      tracked.answers.clear();
      tracked.subjects.clear();
      tracked.references.clear();
      if (!inputs.has(scope.key)) {
        results.set(scope.key, {
          desired: null,
          error: new KernelContractError(
            `Reconciler ${reconciler.scope} loaded no input for scope ${scope.key}`,
          ),
        });
        continue;
      }
      const prior = history.get(scope.key);
      let usedSharedIdentity = false;
      const pure = createPure(registry, reconciler, {
        scope,
        shortcodeOwners,
        entityReferences: new Map(entityReferences),
        onSharedIdentityRead: () => {
          usedSharedIdentity = true;
        },
        owned: owned.get(scope.key) ?? [],
        bindings: prior?.bindings ?? [],
        evidenceChanged: prior?.reconciledAt
          ? changesAcceptedEvidence(prior, ledger, scope, sharedLookup)
          : null,
        answers,
        changedSinceAcceptance: (keys) =>
          !mode.visit?.writes?.has(scope.key) ||
          prior?.basis?.facts === undefined
            ? null
            : (prior.basis.revisions ?? []).some(([key, print]) => {
                if (!keys.includes(key)) return false;
                const own =
                  ledger.of(scope.key).get(key) ??
                  loadedPrints.get(key) ??
                  `unread:${key}`;
                const kernel = key.startsWith("decision:")
                  ? loadedPrints.get(key)
                  : undefined;
                return (
                  printChanged(print, own) &&
                  (kernel === undefined ||
                    printChanged(
                      print,
                      ledger.printWith(
                        scope.key,
                        key,
                        KERNEL_DECISIONS,
                        kernel,
                      ),
                    ))
                );
              }),
        storedAnswersOnly:
          mode.visit?.storedAnswersOnly?.has(scope.key) ?? false,
        answerText: (envelope) =>
          answerText(envelope, retainedFor(envelope, scope.key)?.inputHash),
        decisions,
        decisionsBySlot,
        tracked,
        released,
        creations,
        creationValues,
      });
      let failedReconcile = false;
      try {
        results.set(scope.key, {
          desired: reconciler.reconcile(inputs.get(scope.key), pure),
          error: null,
        });
      } catch (error) {
        failedReconcile = true;
        results.set(scope.key, { desired: null, error });
      }
      const scopeNeedsLoad = collectScopeDemands(scope.key, tracked, {
        loadedReferences,
        answers,
        loadedSubjects,
        wantedReferences,
        wantedAnswers,
        wantedSubjects,
      });
      if (
        !hasCoalesceCreation &&
        !failedReconcile &&
        !scopeNeedsLoad &&
        !usedSharedIdentity
      ) {
        settledScopes.add(scope.key);
      }
    }
    for (const code of shortcodeOwners.keys())
      if (!loadedReferences.has(code)) wantedReferences.add(code);
    if (!wantedAnswers.size && !wantedSubjects.size && !wantedReferences.size)
      break;
    if (round + 1 >= MAX_ROUNDS) {
      for (const scope of scopes)
        results.set(scope.key, {
          desired: null,
          error: new KernelContractError(
            `Reconciler ${reconciler.scope} kept requesting new inputs after ${MAX_ROUNDS} rounds`,
          ),
        });
      break;
    }
    await Promise.all([
      (async () => {
        if (!wantedReferences.size) return;
        let pending = [...wantedReferences];
        while (pending.length) {
          for (const ref of pending) loadedReferences.add(ref);
          const ids = pending.filter((ref) =>
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
              ref,
            ),
          );
          const codes = pending
            .filter((ref) => !ids.includes(ref))
            .map((ref) => ref.toUpperCase());
          const predicate = sql`${entityIdentity.id} = ANY(${columnArrayParam(ids)}) OR ${entityIdentity.shortcode} = ANY(${textArrayParam(codes)})`;
          const rows = await q.select().from(entityIdentity).where(predicate);
          if (fencesIdentity)
            observe(
              new Map(
                pending.map((ref) => [
                  identityKey(ref),
                  identityPrint(ref, rows),
                ]),
              ),
            );
          pending = [];
          for (const row of rows) {
            entityReferences.set(row.id, row);
            if (row.shortcode) {
              shortcodeOwners.set(row.shortcode, row.id);
              entityReferences.set(row.shortcode, row);
            }
            if (row.mergedIntoId && !loadedReferences.has(row.mergedIntoId))
              pending.push(row.mergedIntoId);
          }
        }
      })(),
      loadAnswers(q, wantedAnswers, answers, ledger, observe, history),
      loadDecisions(
        q,
        wantedSubjects,
        decisions,
        decisionsBySlot,
        loadedSubjects,
        ledger,
        observe,
      ),
    ]);
  }

  const patched = await loadPatched(q, [...results.values()]);
  const durationMs = performance.now() - started;
  return Promise.all(
    scopes.map(async (scope): Promise<Computed> => {
      const result = results.get(scope.key)!;
      const tracked = usedBy.get(scope.key)!;
      const identityKeys = fencesIdentity
        ? [...tracked.references.values()].flat().map(identityKey)
        : [];
      ledger.recordLocal([scope.key], identityKeys);
      ledger.record(
        scope.key,
        loadedPrints,
        [...tracked.subjects].map(decisionKey),
        KERNEL_DECISIONS,
      );
      ledger.record(scope.key, loadedPrints, [
        ...identityKeys,
        ...[...tracked.answers.keys()].flatMap((text) => {
          const known = answers.get(text);
          return known ? [answerKey(known.inputHash)] : [];
        }),
      ]);
      const keys = ledger.of(scope.key);
      validateKernelReadKeys([...registry.reconcilers.values()], keys.keys());
      assertResolvableReads(reconciler, keys.keys());
      const missing: MissingAnswer[] = [];
      const used = new Map(
        ledger
          .loaderAnswersOf(scope.key)
          .map(({ inputHash, kind }) => [inputHash, { inputHash, kind }]),
      );
      for (const [text, request] of tracked.answers) {
        const known = answers.get(text);
        if (!known) continue;
        if (known.output === null && request.request)
          missing.push({
            ...request,
            envelope: known.envelope ?? request.envelope,
            inputHash: known.inputHash,
          });
        else if (known.output !== null)
          used.set(known.inputHash, {
            kind: request.kind,
            inputHash: known.inputHash,
          });
      }
      const decided = [...tracked.subjects].flatMap((subject) =>
        (decisions.get(subject) ?? []).map((row) => ({ subject, id: row.id })),
      );
      return {
        scope,
        reconciler,
        keys,
        desired: result.desired,
        error: result.error,
        owned: owned.get(scope.key) ?? [],
        storedBindings: history.get(scope.key)?.bindings ?? [],
        facts: ledger.factsOf(scope.key),
        observations: ledger.observationsOf(scope.key),
        localKeys: ledger.localKeys(scope.key),
        ...(skipped.has(scope.key) && {
          stampOnly: {
            legacy: history.get(scope.key)?.basis?.facts === undefined,
          },
        }),
        patched,
        missing,
        answers: [...used.values()],
        decisions: decided,
        // [key, fingerprint] string pairs are already canonical JSON; the
        // hash equals `hashCanonical` without walking every pair.
        inputsHash: await sha256Hex(
          JSON.stringify(
            [...keys].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          ),
        ),
        durationMs,
        readBaseline: baselineReaders.has(scope.key),
      };
    }),
  );
}

function failed(
  scope: ScopeRef,
  reconciler: Reconciler,
  error: unknown,
  durationMs: number,
): Computed {
  return {
    scope,
    reconciler,
    keys: new Map(),
    desired: null,
    error,
    owned: [],
    storedBindings: [],
    facts: [],
    observations: new Map(),
    localKeys: new Set(),
    patched: new Map(),
    missing: [],
    answers: [],
    decisions: [],
    inputsHash: "",
    durationMs,
    readBaseline: false,
  };
}

/** The stored rows a batch's patches target, read before the apply compares them. */
async function loadPatched(
  q: Q,
  results: readonly { desired: Desired | null }[],
): Promise<Map<string, Map<string, ColumnValues>>> {
  const byTable = new Map<string, { target: ColumnRef; ids: Set<string> }>();
  for (const result of results)
    for (const patch of result.desired?.patches ?? []) {
      const entry = byTable.get(patch.target.name) ?? {
        target: patch.target,
        ids: new Set<string>(),
      };
      entry.ids.add(patch.id);
      byTable.set(patch.target.name, entry);
    }
  const patched = new Map<string, Map<string, ColumnValues>>();
  await Promise.all(
    [...byTable].map(async ([name, { target, ids }]) => {
      const rows: ColumnValues[] = await q
        .select()
        .from(target.table)
        .where(
          sql`${idColumn(target.table)} = ANY(${columnArrayParam([...ids])})`,
        );
      patched.set(
        name,
        new Map(rows.map((row) => [rowIdentity(target.table, row), row])),
      );
    }),
  );
  return patched;
}

type Observe = (prints: ReadonlyMap<Key, Fingerprint>) => void;

type AnswerOrAsk = {
  hasAnswer: boolean;
  output: Json | null;
  createdAtMs: number | null;
  ask: AskCondition | null;
};

const answerPrint = (entry: AnswerOrAsk | undefined): Fingerprint => {
  if (entry?.hasAnswer && entry.output !== null)
    return fingerprint(["answered", entry.output]);
  if (entry?.ask && (askSettled(entry.ask) || askIsStuck(entry.ask)))
    return fingerprint([
      "ask",
      {
        state: entry.ask.state,
        cancelled: entry.ask.cancelled,
        settled: askSettled(entry.ask),
        stuck: askIsStuck(entry.ask),
      },
    ]);
  return ABSENT;
};

async function readAnswersAndAsks(
  q: Q,
  hashes: readonly string[],
): Promise<Map<string, AnswerOrAsk>> {
  if (!hashes.length) return new Map();
  const { rows } = await q.execute<{
    inputHash: string;
    hasAnswer: boolean;
    output: Json | null;
    createdAt: string | null;
    askState: string | null;
    attempts: number | null;
    maxAttempts: number | null;
    cancelled: boolean | null;
    hosted: boolean | null;
    lastError: string | null;
  }>(sql`
    SELECT wanted.hash AS "inputHash",
      (ans."inputHash" IS NOT NULL) AS "hasAnswer",
      ans.output,
      ${isoText(sql`ans."createdAt"`)} AS "createdAt",
      a.state AS "askState",
      a.attempts,
      a."maxAttempts",
      (a."cancelledAt" IS NOT NULL) AS cancelled,
      a.hosted,
      a."lastError"
    FROM unnest(${textArrayParam(hashes)}) AS wanted(hash)
    LEFT JOIN "Answer" ans ON ans."inputHash" = wanted.hash
    LEFT JOIN "Ask" a ON a."inputHash" = wanted.hash AND ans."inputHash" IS NULL`);
  return new Map(
    rows.map((row) => [
      row.inputHash,
      {
        hasAnswer: row.hasAnswer,
        output: row.output,
        createdAtMs: row.createdAt ? Date.parse(row.createdAt) : null,
        ask:
          row.askState !== null
            ? {
                inputHash: row.inputHash,
                state: row.askState,
                attempts: row.attempts ?? 0,
                maxAttempts: row.maxAttempts ?? 1,
                cancelled: Boolean(row.cancelled),
                hosted: Boolean(row.hosted),
                lastError: row.lastError,
              }
            : null,
      },
    ]),
  );
}

/**
 * The ledger source of the kernel's own read of a whole Decision subject. A
 * load's `selectEach` of Decision reads the same key under `table:Decision`,
 * often through a narrower predicate, so each keeps its own print rather than
 * the first read hiding the other.
 */
const KERNEL_DECISIONS = "kernel:Decision";

const decisionPrint = (rows: readonly { id: string }[]): Fingerprint =>
  rows.length ? fingerprint(rows.map((row) => row.id).sort()) : ABSENT;

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The identity a reference resolves to, as its fencing key reads it. */
function identityPrint(
  ref: string,
  rows: readonly EntityReference[],
): Fingerprint {
  const row = uuidPattern.test(ref)
    ? rows.find((entry) => entry.id === ref.toLowerCase())
    : rows.find((entry) => entry.shortcode === ref.toUpperCase());
  return row
    ? fingerprint({
        id: row.id,
        kind: row.kind,
        shortcode: row.shortcode,
        mergedIntoId: row.mergedIntoId,
        deletedAt: row.deletedAt,
      })
    : ABSENT;
}

/**
 * Current fingerprints of the kernel-loaded inputs among `keys` (decisions,
 * answers and entity identities), computed exactly as the loads that read
 * them during reconciliation do.
 */
async function readKernelPrints(
  q: Q,
  keys: readonly Key[],
): Promise<{
  prints: Map<Key, Fingerprint>;
  /** Each read Decision key's newest decision time, in epoch milliseconds. */
  decidedAt: Map<Key, number>;
}> {
  const prints = new Map<Key, Fingerprint>();
  const decidedAt = new Map<Key, number>();
  const subjects = new Set<string>();
  const hashes = new Set<string>();
  const refs = new Map<string, Key>();
  const shortcodePrefix = indexKey(entityShortcodes.name, "");
  for (const key of keys) {
    if (key.startsWith("decision:"))
      subjects.add(key.slice("decision:".length));
    else if (key.startsWith("answer:")) hashes.add(key.slice("answer:".length));
    else if (key.startsWith(rowKey("Entity", "")))
      refs.set(key.slice(rowKey("Entity", "").length), key);
    else if (key.startsWith(shortcodePrefix))
      refs.set(key.slice(shortcodePrefix.length), key);
  }
  const ids = [...refs.keys()].filter((ref) => uuidPattern.test(ref));
  const codes = [...refs.keys()].filter((ref) => !uuidPattern.test(ref));
  const [decided, answered, entities] = await Promise.all([
    subjects.size
      ? readDecisions(q, [...subjects])
      : new Map<string, DecisionRow[]>(),
    hashes.size
      ? readAnswersAndAsks(q, [...hashes])
      : new Map<string, AnswerOrAsk>(),
    refs.size
      ? q
          .select()
          .from(entityIdentity)
          .where(
            sql`${entityIdentity.id} = ANY(${columnArrayParam(ids)}) OR ${entityIdentity.shortcode} = ANY(${textArrayParam(codes)})`,
          )
      : [],
  ]);
  for (const subject of subjects) {
    const rows = decided.get(subject) ?? [];
    prints.set(decisionKey(subject), decisionPrint(rows));
    if (rows.length)
      decidedAt.set(
        decisionKey(subject),
        Math.max(...rows.map((row) => Date.parse(row.at))),
      );
  }
  for (const hash of hashes)
    prints.set(answerKey(hash), answerPrint(answered.get(hash)));
  for (const [ref, key] of refs) prints.set(key, identityPrint(ref, entities));
  return { prints, decidedAt };
}

async function loadAnswers(
  q: Q,
  wanted: ReadonlyMap<
    string,
    { kind: AskKind; envelope: AskEnvelope; scopes: Set<string> }
  >,
  answers: Map<string, AnswerRead>,
  ledger: KeyLedger,
  observe: Observe,
  history: Awaited<ReturnType<typeof readScopeHistory>>,
) {
  if (!wanted.size) return;
  const hashed = await Promise.all(
    [...wanted].map(async ([text, request]) => ({
      text,
      request,
      inputHash: await inputHashOf(request.envelope),
      retained:
        text === envelopeText(request.envelope)
          ? undefined
          : retainedRequest(
              history.get(request.scopes.values().next().value ?? ""),
              request.envelope,
            ),
    })),
  );
  const hashes = [
    ...new Set(
      hashed.flatMap(({ inputHash, retained }) =>
        retained ? [inputHash, retained.inputHash] : [inputHash],
      ),
    ),
  ];
  const found = await readAnswersAndAsks(q, hashes);
  const prints = new Map(
    hashes.map((hash) => [answerKey(hash), answerPrint(found.get(hash))]),
  );
  observe(prints);
  for (const entry of hashed) {
    const prior = entry.retained;
    const output = prior ? found.get(prior.inputHash)?.output : undefined;
    const compatible =
      prior &&
      output !== undefined &&
      output !== null &&
      (prior.outputRevision === entry.request.envelope.outputRevision ||
        entry.request.kind.output.safeParse(output).success);
    const carried = compatible || prior?.pending;
    const hash = carried ? prior!.inputHash : entry.inputHash;
    const saved = found.get(hash);
    answers.set(entry.text, {
      inputHash: hash,
      output: saved?.output ?? null,
      createdAt: saved?.createdAtMs ?? null,
      ...(carried && prior!.envelope && { envelope: prior!.envelope }),
    });
    for (const scope of entry.request.scopes)
      ledger.record(scope, prints, [answerKey(hash)]);
  }
}

/**
 * The decisions in force on each subject. The newest row per (subject,
 * channel, slot) is in force; an identity decision is stored once under its
 * first subject and read from both.
 */
async function readDecisions(
  q: Q,
  subjects: readonly string[],
): Promise<Map<string, DecisionRow[]>> {
  // The text column is not named `at`: ORDER BY would sort by it instead of
  // the microsecond column.
  const result = await q.execute<
    Omit<DecisionRow, "at"> & { other: string | null; atText: string }
  >(sql`
    SELECT DISTINCT ON (d.subject, d.channel, d.slot)
      d.id, d.channel, d.subject, d.slot, d.other, d.kind, d.value, d."actorKind",
      ${isoText(sql`d.at`)} AS "atText"
    FROM (
      SELECT d.* FROM "Decision" d WHERE d.subject = ANY(${textArrayParam(subjects)})
      UNION
      SELECT d.* FROM "Decision" d WHERE d.other = ANY(${textArrayParam(subjects)})
    ) d
    ORDER BY d.subject, d.channel, d.slot, d.at DESC, d.id DESC`);
  const decisions = new Map<string, DecisionRow[]>(
    subjects.map((subject) => [subject, []]),
  );
  for (const { atText, ...rest } of result.rows) {
    const row = { ...rest, at: atText };
    decisions.get(row.subject)?.push(row);
    if (row.other)
      decisions.get(row.other)?.push({
        ...row,
        subject: row.other,
        slot: row.subject,
      });
  }
  return decisions;
}

async function loadDecisions(
  q: Q,
  wanted: ReadonlyMap<string, Set<string>>,
  decisions: Map<string, DecisionRow[]>,
  decisionsBySlot: Map<string, Map<string, DecisionRow>>,
  loaded: Set<string>,
  ledger: KeyLedger,
  observe: Observe,
) {
  if (!wanted.size) return;
  const subjects = [...wanted.keys()];
  const read = await readDecisions(q, subjects);
  const prints = new Map(
    subjects.map((subject) => [
      decisionKey(subject),
      decisionPrint(read.get(subject)!),
    ]),
  );
  observe(prints);
  for (const subject of subjects) {
    loaded.add(subject);
    const rows = read.get(subject)!;
    decisions.set(subject, rows);
    const bySlot = new Map<string, DecisionRow>();
    for (const row of rows) {
      if (row.channel === "veto") continue;
      const key = `${row.channel}\u0000${row.slot}`;
      if (!bySlot.has(key)) bySlot.set(key, row);
    }
    decisionsBySlot.set(subject, bySlot);
  }
  for (const [subject, scopes] of wanted)
    for (const scope of scopes)
      ledger.record(scope, prints, [decisionKey(subject)], KERNEL_DECISIONS);
}

async function loadOwned(
  q: Q,
  reconciler: Reconciler,
  scopes: readonly ScopeRef[],
): Promise<Map<string, OwnedRecord[]>> {
  const owned = new Map<string, OwnedRecord[]>();
  const targets = reconciler.writes.filter((ref) => !isBindingWrite(ref));
  if (!targets.length || !scopes.length) return owned;
  const byEntity = new Map(
    targets.map((target) => [recordEntity(target), target]),
  );
  // includes-merged-record-key -- compute loads merged rows to mark them rejected below
  const keys = await q
    .select()
    .from(recordKey)
    .where(
      and(
        sql`${recordKey.scopeKind} = ${reconciler.scope}`,
        sql`${recordKey.scopeKey} = ANY(${textArrayParam(scopes.map((scope) => scope.key))})`,
        sql`${recordKey.entity} = ANY(${textArrayParam([...byEntity.keys()])})`,
      ),
    );
  const storedByTable = new Map<string, Map<string, ColumnValues>>();
  await Promise.all(
    targets.map(async (target) => {
      const ids = keys
        .filter((row) => row.entity === recordEntity(target))
        .map((row) => row.entityId);
      const rows: ColumnValues[] = ids.length
        ? await q
            .select()
            .from(target.table)
            .where(
              sql`${idColumn(target.table)} = ANY(${columnArrayParam(ids)})`,
            )
        : [];
      storedByTable.set(
        target.name,
        new Map(rows.map((row) => [rowIdentity(target.table, row), row])),
      );
    }),
  );
  for (const row of keys) {
    const target = byEntity.get(row.entity)!;
    const list = owned.get(row.scopeKey) ?? [];
    list.push({
      target,
      naturalKey: row.naturalKey,
      entityId: row.entityId,
      minted: row.minted,
      // A record merged into another scope's survivor is no longer this scope's to write.
      rejected: row.rejectedAt !== null || row.mergedAt !== null,
      stored: storedByTable.get(target.name)?.get(row.entityId) ?? null,
    });
    owned.set(row.scopeKey, list);
  }
  return owned;
}

const askActor = (kind: AskKind): KernelActor =>
  kind.producer === "source" ? sourceActor(kind.label) : "cubby";

/** The pure context for one scope's reconcile run. */
function createPure(
  registry: KernelRegistry,
  reconciler: Reconciler,
  state: {
    scope: ScopeRef;
    creations: Map<string, { id: string; shortcode: string | null }>;
    creationValues: Map<
      string,
      { inputs: ColumnValues[]; value: ColumnValues }
    >;
    shortcodeOwners: Map<string, string>;
    entityReferences: Map<string, EntityReference>;
    onSharedIdentityRead: () => void;
    owned: readonly OwnedRecord[];
    bindings: readonly Binding[];
    evidenceChanged: boolean | null;
    storedAnswersOnly: boolean;
    changedSinceAcceptance: Pure["changedSinceAcceptance"];
    answerText(envelope: AskEnvelope): string;
    answers: ReadonlyMap<string, AnswerRead>;
    decisions: ReadonlyMap<string, readonly DecisionRow[]>;
    decisionsBySlot: ReadonlyMap<string, ReadonlyMap<string, DecisionRow>>;
    tracked: Tracked;
    released: ReadonlySet<string>;
  },
): Pure {
  const records: DesiredRecord[] = [];
  const revivals = new Set<string>();
  const attachments: {
    target: ColumnRef;
    naturalKey: string;
    id: string;
    decision?: string;
  }[] = [];
  const disagreements: string[] = [];
  const patches: Desired["patches"][number][] = [];
  const retired: Desired["retired"][number][] = [];
  const bindings: Desired["bindings"][number][] = [];
  const keptBaselineBindings: NonNullable<
    Desired["keptBaselineBindings"]
  >[number][] = [];
  const merges: Desired["merges"][number][] = [];
  const emits: ScopeRef[] = [];
  const changeFollowups: ScopeRef[] = [];
  const gaps: KernelGap[] = [];
  const asks: Desired["asks"][number][] = [];
  const declaredAsks = new Set(reconciler.asks.map((kind) => kind.feature));
  const declaredWrites = new Map(
    reconciler.writes.map((ref) => [ref.name, ref]),
  );
  const writesBindings = reconciler.writes.find(isBindingWrite);
  const checkBindingKind = (fact: FactRef) => {
    if (writesBindings?.bindingKind && writesBindings.bindingKind !== fact.kind)
      throw new KernelContractError(
        `${reconciler.scope} cannot bind ${fact.kind}`,
      );
    if (
      !writesBindings?.bindingKind &&
      [...registry.reconcilers.values()].some((owner) =>
        owner.writes.some((ref) => ref.bindingKind === fact.kind),
      )
    )
      throw new KernelContractError(
        `${fact.kind} has a dedicated binding owner`,
      );
  };
  const rejected = new Set(
    state.owned
      .filter((record) => record.rejected)
      .map((record) => `${record.target.name}\u0000${record.naturalKey}`),
  );

  const requireTarget = (target: ColumnRef) => {
    const declared = declaredWrites.get(target.name);
    if (!declared)
      throw new KernelContractError(
        `Reconciler ${reconciler.scope} writes undeclared table ${target.name}`,
      );
    return declared;
  };
  const ownedRecord = (table: string, naturalKey: string) =>
    state.owned.find(
      (record) =>
        record.target.name === table && record.naturalKey === naturalKey,
    );
  const identityOf = (target: ColumnRef, naturalKey: string) => {
    const declared = requireTarget(target);
    const owned = ownedRecord(declared.name, naturalKey);
    const slot = `${declared.name}\u0000${naturalKey}`;
    let shared: { id: string; shortcode: string | null } | undefined;
    if (!owned && declared.coalesceCreation) {
      if (declared.columns.length || !declared.createOnly?.length)
        throw new KernelContractError(
          "Only authored Catalog creations may coalesce",
        );
      shared = state.creations.get(slot);
    }
    const id =
      owned?.entityId ??
      shared?.id ??
      recordIdentity(state.scope, declared.name, naturalKey);
    // Unowned identity probes read batch-level entityReferences for tombstones,
    // and newly minted shortcodes read/write shortcodeOwners; peers can populate
    // both in later demand rounds, so the scope must stay eligible to recompute.
    if (!owned && !shared) state.onSharedIdentityRead();
    // A derivation retirement leaves this scope's own identity a tombstone
    // with no RecordKey; declaring it again revives it. A member's rejection
    // keeps its RecordKey, so it never reaches here.
    const tombstone = state.entityReferences.get(id);
    const revived =
      !owned &&
      !shared &&
      !!tombstone?.deletedAt &&
      !tombstone.mergedIntoId &&
      tombstone.kind === declared.entity;
    if (revived) {
      revivals.add(id);
      const reference = { ...tombstone, deletedAt: null };
      state.entityReferences.set(id, reference);
      if (tombstone.shortcode)
        state.entityReferences.set(tombstone.shortcode, reference);
    }
    const existingCode =
      typeof owned?.stored?.shortcode === "string"
        ? owned.stored.shortcode
        : (shared?.shortcode ?? (revived ? tombstone.shortcode : null));
    if (!existingCode && declared.entity && isShortcodeEntity(declared.entity))
      state.onSharedIdentityRead();
    const code =
      existingCode ??
      (declared.entity && isShortcodeEntity(declared.entity)
        ? recordShortcode(declared.entity, id, state.shortcodeOwners)
        : null);
    if (code) {
      state.shortcodeOwners.set(code, id);
      if (
        !state.entityReferences.has(id) &&
        declared.entity &&
        isShortcodeEntity(declared.entity)
      ) {
        const reference = {
          id,
          kind: declared.entity,
          shortcode: code,
          mergedIntoId: null,
          deletedAt: null,
        };
        state.entityReferences.set(id, reference);
        state.entityReferences.set(code, reference);
      }
    }
    const result = { id, shortcode: code };
    if (!owned && declared.coalesceCreation) state.creations.set(slot, result);
    return result;
  };
  const gap = (
    kind: KernelGap["kind"],
    input: string,
    actor: KernelActor,
    options: GapOptions & {
      until?: Date | null;
      inputHash?: string | null;
      holdKind?: MemberHoldKind;
    },
  ) => {
    const actions = [...(options.actions ?? [])];
    const causeRev = reconciler.causes?.[options.cause];
    gaps.push({
      kind,
      input,
      ...gapClass(state.scope, {
        kind,
        actor,
        actions,
        ...(options.holdKind && {
          workClass: "member_hold",
          holdKind: options.holdKind,
        }),
      }),
      cause: options.cause,
      ...(causeRev !== undefined && { causeRev }),
      // A group answer stands for its group; its choices are rebuilt each visit.
      roster:
        options.roster ??
        (actions.some(({ field }) => field === GROUP_ANSWER_FIELD)
          ? "standing"
          : "stable"),
      ...(options.cohort && { cohort: options.cohort }),
      ...(options.relatedSubjects && {
        relatedSubjects: [...options.relatedSubjects],
      }),
      since: options.since?.toISOString() ?? null,
      until: options.until?.toISOString() ?? null,
      actions,
      inputHash: options.inputHash ?? null,
    });
  };

  const inForce = (
    subject: string,
    channel: string,
    slot: string | null,
  ): DecisionInForce | null => {
    if (channel === "veto") {
      const rows = state.decisions.get(subject) ?? [];
      const prefix = `${slot ?? ""}${VETO_SEPARATOR}`;
      const vetoes = rows.filter(
        (row) =>
          row.channel === "veto" &&
          row.slot.startsWith(prefix) &&
          row.kind === "veto",
      );
      if (!vetoes.length) return null;
      const newest = vetoes.reduce((a, b) => (a.at >= b.at ? a : b));
      return {
        id: newest.id,
        kind: "veto",
        value: null,
        values: vetoes.map((row) => row.value),
        at: new Date(newest.at),
      };
    }
    const row = state.decisionsBySlot
      .get(subject)
      ?.get(`${channel}\u0000${slot ?? ""}`);
    if (!row || row.kind === "release") return null;
    return {
      id: row.id,
      kind: decisionKind.parse(row.kind),
      value: row.value,
      values: [],
      at: new Date(row.at),
      system: row.actorKind === "system",
    };
  };

  const classifyPairs: Pure["classifyPairs"] = (
    subject,
    candidates,
    classifier,
  ) => {
    state.tracked.subjects.add(subject);
    const same: {
      row: (typeof candidates)[number];
      decision: DecisionInForce;
    }[] = [];
    const open: (typeof candidates)[number][] = [];
    for (const row of candidates) {
      const decision = inForce(subject, "identity", classifier.other(row));
      if (decision?.kind === "same") same.push({ row, decision });
      else if (decision?.kind === "distinct") continue;
      else if (classifier.classify(row).state === "open") open.push(row);
    }
    return { same, open };
  };

  return {
    identity: identityOf,
    disagree(input, options) {
      disagreements.push(input);
      if (!options?.asked)
        gap("decision", input, "agent", { cause: "kernel.disagreement" });
    },
    reference(entity, ref, options) {
      const chain = [ref];
      state.tracked.references.set(ref, chain);
      let row =
        state.entityReferences.get(ref) ??
        state.entityReferences.get(ref.toLowerCase()) ??
        state.entityReferences.get(ref.toUpperCase());
      const visited = new Set<string>();
      while (row?.mergedIntoId) {
        if (visited.has(row.id))
          throw new KernelContractError(
            "Entity identity redirects contain a cycle",
          );
        visited.add(row.id);
        chain.push(row.mergedIntoId);
        row = state.entityReferences.get(row.mergedIntoId);
      }
      return row && row.kind === entity && !row.deletedAt
        ? options?.format === "shortcode"
          ? row.shortcode
          : row.id
        : null;
    },
    assignments(subject) {
      state.tracked.subjects.add(subject);
      return new Map(
        (state.decisions.get(subject) ?? []).flatMap((row) => {
          if (
            row.channel !== "assignment" ||
            (row.kind !== "set" && row.kind !== "none") ||
            state.released.has(`${subject}\u0000${row.slot}`)
          )
            return [];
          return [
            [
              row.slot,
              {
                id: row.id,
                kind: row.kind,
                value: row.value,
                values: [],
                at: new Date(row.at),
                system: row.actorKind === "system",
              },
            ] as const,
          ];
        }),
      );
    },
    answer(kind, input, options) {
      if (!declaredAsks.has(kind.feature))
        throw new KernelContractError(
          `Reconciler ${reconciler.scope} reads undeclared ask ${kind.feature}`,
        );
      const untyped: AskKind = kind;
      const envelope = askEnvelope(untyped, input);
      const text = state.answerText(envelope);
      const request = !state.storedAnswersOnly && options?.request !== false;
      const previous = state.tracked.answers.get(text);
      state.tracked.answers.set(text, {
        kind: untyped,
        envelope,
        request: request || previous?.request === true,
        fill: options?.fill === true && (previous?.fill ?? true),
        optional: options?.optional === true && (previous?.optional ?? true),
      });
      const known = state.answers.get(text);
      if (known && known.output !== null)
        return {
          status: "answered",
          output: kind.output.parse(known.output),
          inputHash: known.inputHash,
        };
      if (known && request)
        gap("answer", untyped.label, askActor(untyped), {
          cause: askGapCause(untyped.feature),
          inputHash: known.inputHash,
        });
      if (request) asks.push({ kind: untyped, input });
      return { status: "missing", inputHash: null };
    },
    decision(channel, subject, slot) {
      state.tracked.subjects.add(subject);
      if (
        channel === "assignment" &&
        state.released.has(`${subject}\u0000${slot ?? ""}`)
      )
        return null;
      return inForce(subject, channel, slot ?? null);
    },
    identityDecisions(subject) {
      state.tracked.subjects.add(subject);
      const decisions = new Map<string, "same" | "distinct">();
      const seen = new Set<string>();
      for (const row of state.decisions.get(subject) ?? []) {
        if (row.channel !== "identity" || seen.has(row.slot)) continue;
        seen.add(row.slot);
        if (row.kind === "same" || row.kind === "distinct")
          decisions.set(row.slot, row.kind);
      }
      return decisions;
    },
    classifyPairs,
    resolvePairs(subject, candidates, classifier) {
      const { same, open } = classifyPairs(subject, candidates, classifier);
      if (same.length > 1)
        return { kind: "conflict", rows: same.map(({ row }) => row) };
      if (same[0]) return { kind: "same", ...same[0] };
      const proven = classifier.prove?.(open) ?? null;
      if (proven) return { kind: "proven", ...proven };
      if (open.length) return { kind: "open", rows: open };
      return { kind: "none" };
    },
    existing(target) {
      const declared = requireTarget(target);
      return state.owned
        .filter(
          (record) => record.target.name === declared.name && !record.rejected,
        )
        .map((record) => record.naturalKey);
    },
    recordId(target, naturalKey) {
      const declared = requireTarget(target);
      return ownedRecord(declared.name, naturalKey)?.entityId ?? null;
    },
    stored(target, naturalKey) {
      const declared = requireTarget(target);
      return ownedRecord(declared.name, naturalKey)?.stored ?? null;
    },
    attach(target, naturalKey, id, options) {
      const declared = requireTarget(target);
      state.tracked.references.set(id, [id]);
      if (!state.entityReferences.has(id)) return;
      const reference = state.entityReferences.get(id)!;
      if (
        !declared.entity ||
        reference.kind !== declared.entity ||
        reference.deletedAt ||
        reference.mergedIntoId
      )
        throw new KernelContractError(
          "Attach requires a live canonical entity identity",
        );
      attachments.push({ target: declared, naturalKey, id, ...options });
    },
    patch(target, id, values, options) {
      const declared = requireTarget(target);
      for (const column of Object.keys(values))
        if (
          !declared.columns.includes(column) &&
          !(
            declared.createOnly?.includes(column) &&
            declared.coalesceUpdate?.(column, [values[column]]) !== undefined
          )
        )
          throw new KernelContractError(
            `Reconciler ${reconciler.scope} writes undeclared column ${declared.name}.${column}`,
          );
      patches.push({
        target: declared,
        id,
        values: { ...values },
        provenance: options?.provenance ?? {},
      });
    },
    record(target, naturalKey, values, options) {
      const declared = requireTarget(target);
      if (declared.projection)
        throw new KernelContractError("Projection targets use patch");
      const { id, shortcode } = identityOf(declared, naturalKey);
      for (const column of Object.keys(values))
        if (
          !declared.columns.includes(column) &&
          !declared.createOnly?.includes(column)
        )
          throw new KernelContractError(
            `Reconciler ${reconciler.scope} writes undeclared column ${declared.name}.${column}`,
          );
      // A rejected record is not created again when its evidence returns.
      if (rejected.has(`${declared.name}\u0000${naturalKey}`)) return id;
      let proposed = { ...values };
      if (
        declared.coalesceCreation &&
        !ownedRecord(declared.name, naturalKey)
      ) {
        const slot = `${declared.name}:${id}`;
        const shared = state.creationValues.get(slot) ?? {
          inputs: [],
          value: {},
        };
        shared.inputs.push(proposed);
        const combined = declared.coalesceCreation(shared.inputs);
        for (const column of Object.keys(combined))
          if (!declared.createOnly?.includes(column))
            throw new KernelContractError(
              `Undeclared Catalog creation column ${column}`,
            );
        for (const column of Object.keys(shared.value))
          delete shared.value[column];
        Object.assign(shared.value, combined);
        state.creationValues.set(slot, shared);
        proposed = shared.value;
      }
      records.push({
        id,
        ...(revivals.has(id) ? { revives: true } : {}),
        shortcode,
        target: declared,
        naturalKey,
        values: proposed,
        provenance: { ...options?.provenance },
        authored: options?.authored ?? false,
      });
      return id;
    },
    retire(target, naturalKey, disposition, options) {
      retired.push({
        target: requireTarget(target),
        naturalKey,
        disposition,
        ...(options?.decision ? { decision: options.decision } : {}),
      });
    },
    evidenceChanged: state.evidenceChanged,
    storedAnswersOnly: state.storedAnswersOnly,
    changedSinceAcceptance: state.changedSinceAcceptance,
    existingBindings() {
      if (!writesBindings)
        throw new KernelContractError(
          `Reconciler ${reconciler.scope} reads owned bindings without declaring bindingWrites`,
        );
      return state.bindings;
    },
    bind(fact, eventKey, basis = "proven") {
      if (!writesBindings)
        throw new KernelContractError(
          `Reconciler ${reconciler.scope} binds evidence without declaring bindingWrites`,
        );
      checkBindingKind(fact);
      bindings.push({ fact, eventKey, basis });
    },
    keepBaselineBinding(fact, eventKey) {
      if (!writesBindings)
        throw new KernelContractError(
          `Reconciler ${reconciler.scope} keeps evidence without declaring bindingWrites`,
        );
      checkBindingKind(fact);
      keptBaselineBindings.push({ fact, eventKey });
    },
    merge(target, survivor, absorbed, basis, options) {
      const declared = requireTarget(target);
      if (!declared.merge)
        throw new KernelContractError(
          `${declared.name} declares no merge policy for reconciler ${reconciler.scope}`,
        );
      merges.push({
        target: declared,
        survivor,
        absorbed,
        basis,
        keepId: options?.keepId,
      });
    },
    emit(scope, options) {
      registry.laneOf(scope.kind);
      if (options?.when === "changed") changeFollowups.push(scope);
      else emits.push(scope);
    },
    gap: {
      evidence: (input, actor, options) =>
        gap("evidence", input, actor, options),
      answer: (input, actor, options) => gap("answer", input, actor, options),
      agent: (input, options) => gap("decision", input, "agent", options),
      hold: (input, options) => gap("decision", input, "you", options),
      choose(input, { holdKind, actions, since, cause, roster }) {
        const [first, ...rest] = actions;
        if (first)
          this.hold(input, {
            holdKind,
            actions: [first, ...rest],
            since,
            cause,
            roster,
          });
        else this.agent(input, { since, cause, roster });
      },
      time: (input, until, options) =>
        gap("time", input, "time", { ...options, until }),
      unsupported: (input, options) =>
        gap("unsupported", input, "agent", options),
    },
    done: () => ({
      attachments,
      disagreements,
      records,
      patches,
      retired,
      bindings,
      keptBaselineBindings,
      merges,
      emits,
      changeFollowups,
      gaps,
      asks,
    }),
  };
}

/** The inputs the scope used, in the order it used them, for the machinery read. */
export const usedInputs = (computed: Computed) => [
  ...computed.facts.map((fact) => ({ kind: "evidence" as const, fact })),
  ...computed.decisions.map((decision) => ({
    kind: "decision" as const,
    id: decision.id,
    subject: decision.subject,
  })),
  ...computed.answers.map((answer) => ({
    kind: "answer" as const,
    inputHash: answer.inputHash,
  })),
  ...computed.missing.map((missing) => ({
    kind: "answer" as const,
    inputHash: missing.inputHash,
    missing: true,
  })),
];

/** One fixed-statement load for all keys claimed together. */
export function computeBatch(
  q: Q,
  registry: KernelRegistry,
  reconciler: Reconciler,
  scopes: readonly ScopeRef[],
  mode: ComputeMode,
): Promise<Computed[]> {
  const load = () =>
    withDatabaseOperationPhase("load", () =>
      computeBatchInPhase(q, registry, reconciler, scopes, mode),
    );
  return withTrace("kernel.scope.load", async (span) => {
    if (!span.isRecording) return load();
    span.setAttributes({
      "kernel.scope.kind": reconciler.scope,
      "kernel.scope.count": scopes.length,
      "kernel.scope.locked": mode.locked,
    });
    return withDatabaseOperationMetrics(async (metrics) => {
      const result = await load();
      span.setAttribute("kernel.scope.load.queries", metrics.queryCount);
      return result;
    });
  });
}
