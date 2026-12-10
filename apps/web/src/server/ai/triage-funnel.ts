/**
 * The shared AI triage funnel: one cheap, cached, budgeted path from many
 * held records to a few model questions. Items collapse onto their canonical
 * key before any call, each key reads its stored `Answer` first, a dry run
 * prices the remainder without placing a call, and a live run stops before
 * the call that would cross its spend ceiling. Finance is the first caller;
 * any domain with a structured fast-tier feature can reuse it.
 *
 * The triage features answer outside the model Ask catalog, so the funnel
 * owns their `Answer` rows (`ownAsk`), keyed by feature, prompt version and
 * canonical key.
 */
import type { RunId } from "@cubby/schemas/identifiers";
import { sourceOccurrenceReviewState } from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import { getErrorMessage } from "@cubby/shared";
import { providerFor, type SupportedChatModel } from "@cubby/shared/ai/models";
import type { AiAvoidedUsage } from "@cubby/shared/ai/pricing";
import { sha256Hex } from "@cubby/shared/sha256";
import { inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { createConcurrencyLimiter } from "~/lib/concurrency-limiter";
import type { AiChatRequest } from "~/server/ai/policy/feature-identity";
import type { AiStructuredFeature } from "~/server/ai/policy/features";
import {
  DEFAULT_TRIAGE_MAX_COST_MICROS,
  statementKindSubject,
  TRIAGE_DUPLICATE_JUDGE_FEATURE,
  TRIAGE_P2P_COUNTERPARTY_FEATURE,
  TRIAGE_STATEMENT_KIND_FEATURE,
  type BankTriageBudget,
  type BankTriageJudge,
  type BankTriagePrompts,
} from "~/server/ai/policy/triage-features";
import { estimateAiUsageCostUsd } from "~/server/ai/pricing";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { answer } from "~/server/db/tables/field-provenance";
import { WorkDeferredError } from "~/server/errors/work-errors";

export {
  DEFAULT_TRIAGE_MAX_COST_MICROS,
  HIGH_CONFIDENCE_THRESHOLD,
  isAutoApplyEligible,
  NON_SPENDING_AUTO_APPLY_CAP_MINOR,
  ROUTINE_INVESTIGATOR_DAILY_CAP_MICROS,
  SPENDING_AUTO_APPLY_CAP_MINOR,
} from "~/server/ai/policy/triage-features";

/**
 * What one uncached fast-tier triage question is priced at before it runs:
 * a ~1k-token prompt and a short structured reply, rounded up. A live call
 * books its priced usage instead when the catalog can price it. A heavier
 * feature passes its own `estimatedCallCostMicros`.
 */
const ESTIMATED_TRIAGE_CALL_COST_MICROS = 1_000;

/**
 * Uncached questions in flight at once, across every funnel sharing one
 * limiter. Each call holds its prompt, provider response and cache round
 * trips in memory, so this bounds a stateless 128 MiB Worker invocation.
 */
export const DEFAULT_TRIAGE_CONCURRENCY = 5;

/** A slot pool every funnel of one caller draws its paid questions from. */
export type TriageCallLimiter = {
  run<T>(work: () => Promise<T>): Promise<T>;
};

/**
 * A FIFO limiter funnels share so their combined in-flight questions never
 * pass `limit`, however many funnels run beside each other.
 */
export function createTriageCallLimiter(
  limit: number = DEFAULT_TRIAGE_CONCURRENCY,
): TriageCallLimiter {
  const limiter = createConcurrencyLimiter(Math.max(1, Math.floor(limit)));
  // Funnel work is never cancelled mid-queue; a funding stop is checked per slot.
  const signal = new AbortController().signal;
  return { run: (work) => limiter.run(work, signal) };
}

/**
 * Estimates reserved by calls still in flight, per shared spend counter, so
 * concurrent funnel runs that share one counter never launch past the ceiling.
 */
const inFlightReservations = new WeakMap<
  { value: number },
  { value: number }
>();

function reservationFor(spent: { value: number }) {
  let reserved = inFlightReservations.get(spent);
  if (!reserved) {
    reserved = { value: 0 };
    inFlightReservations.set(spent, reserved);
  }
  return reserved;
}

/** `Answer` input hashes bound per cache read. */
const ANSWER_READ_PAGE = 1_000;

export type TriageFeature<T> = AiStructuredFeature<T> & {
  request: (subject: string) => AiChatRequest;
};

/** The funnel's three side effects, replaced by fakes in unit tests. */
export interface TriageFunnelPorts {
  /** Stored outputs for the given `Answer` input hashes. */
  readAnswers(hashes: readonly string[]): Promise<Map<string, unknown>>;
  writeAnswer(row: {
    inputHash: string;
    feature: string;
    promptVersion: string;
    output: unknown;
    model: string | null;
    tier: string;
    costMicros: number;
    runId: RunId | null;
  }): Promise<void>;
  /** One paid model call; `costMicros` is what it cost. */
  call<T>(
    feature: TriageFeature<T>,
    subject: string,
  ): Promise<{ value: T; model: string | null; costMicros: number }>;
}

type ItemSource = "cache" | "model" | "dry_run" | "over_budget" | "failed";

type TriageFunnelItem<TItem, TResult> = {
  item: TItem;
  key: string;
  result: TResult | null;
  source: ItemSource;
  /** The failure that left `result` null, for `source: "failed"`. */
  error?: string;
};

type TriageFunnelResult<TItem, TResult> = {
  items: TriageFunnelItem<TItem, TResult>[];
  uniqueKeys: number;
  cachedCount: number;
  uncachedCount: number;
  paidCalls: number;
  /** Uncached keys priced at the per-call estimate. */
  estimatedCostMicros: number;
  /** Spend on the shared counter after this run. */
  spentCostMicros: number;
  maxCostMicros: number;
  exceedsBudget: boolean;
};

/** The in-memory key a judge and a page's planned answers share for one question. */
const triageMemoKey = (
  feature: { feature: string; promptVersion: string },
  subject: string,
) => `${feature.feature}:${feature.promptVersion}:${subject}`;

const answerHash = (
  feature: { feature: string; promptVersion: string },
  key: string,
) =>
  sha256Hex(
    JSON.stringify([
      "triage-funnel",
      feature.feature,
      feature.promptVersion,
      key,
    ]),
  );

function databasePorts(
  db: Database,
  context: { operation: string; runId?: RunId; estimatedCostMicros: number },
): TriageFunnelPorts {
  const q = repositoryQueries(db);
  return {
    async readAnswers(hashes) {
      const found = new Map<string, unknown>();
      // A whole-backlog preview can carry tens of thousands of keys; bind
      // them a page at a time, well under Postgres's parameter limit.
      for (let at = 0; at < hashes.length; at += ANSWER_READ_PAGE) {
        const rows = await q
          .select({ inputHash: answer.inputHash, output: answer.output })
          .from(answer)
          .where(
            inArray(answer.inputHash, hashes.slice(at, at + ANSWER_READ_PAGE)),
          );
        for (const row of rows) found.set(row.inputHash, row.output);
      }
      return found;
    },
    async writeAnswer(row) {
      await q
        .insert(answer)
        .values({
          inputHash: row.inputHash,
          feature: row.feature,
          producer: "model",
          promptVersion: row.promptVersion,
          output: z.json().parse(row.output),
          model: row.model,
          tier: row.tier,
          costMicros: row.costMicros,
          runId: row.runId,
        })
        .onConflictDoNothing({ target: answer.inputHash });
    },
    async call(feature, subject) {
      const seen: { model?: SupportedChatModel; usage?: AiAvoidedUsage } = {};
      const value = await runStructuredFeature(
        feature,
        feature.request(subject),
        {
          db,
          operation: context.operation,
          runId: context.runId,
          ownAsk: true,
          interactive: false,
          onAnswered: (answered) => {
            seen.model = answered;
          },
          onUsage: (reported) => {
            seen.usage = reported;
          },
        },
      );
      const answeredBy = seen.model ?? feature.model;
      const usd = seen.usage
        ? await estimateAiUsageCostUsd(
            providerFor(answeredBy),
            answeredBy,
            seen.usage,
          )
        : null;
      return {
        value,
        model: answeredBy,
        costMicros:
          usd === null
            ? context.estimatedCostMicros
            : Math.ceil(usd * 1_000_000),
      };
    },
  };
}

/**
 * Answer `items` through `feature`, one question per distinct `keyFor`
 * value. The key is the whole question: it is what the model reads and what
 * the stored `Answer` is keyed by, so two items with one key share one
 * answer. `dryRun` places no call and returns the exact unique-key, cached
 * and uncached counts and the estimated spend. A live run asks uncached keys
 * in order, each holding a slot of `limiter` (shared with sibling funnels) or
 * of its own `concurrency`-slot limiter. Each launch reserves the per-call
 * estimate (`estimatedCallCostMicros`, default the fast-tier
 * `ESTIMATED_TRIAGE_CALL_COST_MICROS`) on the shared counter until it settles, and a key whose launch
 * would take spent plus reserved past `maxCostMicros` comes back
 * `over_budget`. A funding stop starts no further key, lets launched calls
 * settle (their paid answers are stored), then rethrows.
 */
export async function runAiTriageFunnel<TItem, TResult>(
  db: Database,
  input: {
    feature: TriageFeature<TResult>;
    items: readonly TItem[];
    keyFor: (item: TItem) => string;
    dryRun?: boolean;
    maxCostMicros?: number;
    /** A counter shared across funnel runs of one drain. */
    spentCostMicros?: { value: number };
    operation?: string;
    runId?: RunId;
    /** Uncached questions in flight at once without a `limiter`; defaults to 5. */
    concurrency?: number;
    /** Slots shared with sibling funnels; bounds their combined calls. */
    limiter?: TriageCallLimiter;
    /** What one uncached question is priced at before it runs. */
    estimatedCallCostMicros?: number;
  },
  ports: TriageFunnelPorts = databasePorts(db, {
    operation: input.operation ?? input.feature.feature,
    runId: input.runId,
    estimatedCostMicros:
      input.estimatedCallCostMicros ?? ESTIMATED_TRIAGE_CALL_COST_MICROS,
  }),
): Promise<TriageFunnelResult<TItem, TResult>> {
  const { feature } = input;
  const perCall =
    input.estimatedCallCostMicros ?? ESTIMATED_TRIAGE_CALL_COST_MICROS;
  const maxCostMicros = input.maxCostMicros ?? DEFAULT_TRIAGE_MAX_COST_MICROS;
  const spent = input.spentCostMicros ?? { value: 0 };
  const keys = [...new Set(input.items.map(input.keyFor))];
  const hashes = await Promise.all(keys.map((key) => answerHash(feature, key)));
  const stored = await ports.readAnswers(hashes);

  const answers = new Map<
    string,
    { result: TResult | null; source: ItemSource; error?: string }
  >();
  const uncached: { key: string; hash: string }[] = [];
  keys.forEach((key, index) => {
    const hash = hashes[index]!;
    const parsed = stored.has(hash)
      ? feature.schema.safeParse(stored.get(hash))
      : null;
    if (parsed?.success)
      answers.set(key, { result: parsed.data, source: "cache" });
    else uncached.push({ key, hash });
  });

  const estimatedCostMicros = uncached.length * perCall;
  let paidCalls = 0;
  if (input.dryRun) {
    for (const { key } of uncached)
      answers.set(key, { result: null, source: "dry_run" });
  } else {
    const reserved = reservationFor(spent);
    const funding: { stop: WorkDeferredError | null } = { stop: null };
    const ask = async ({ key, hash }: { key: string; hash: string }) => {
      if (spent.value + reserved.value + perCall > maxCostMicros) {
        answers.set(key, { result: null, source: "over_budget" });
        return;
      }
      reserved.value += perCall;
      paidCalls += 1;
      try {
        const called = await ports.call(feature, key);
        spent.value += called.costMicros;
        await ports.writeAnswer({
          inputHash: hash,
          feature: feature.feature,
          promptVersion: feature.promptVersion,
          output: called.value,
          model: called.model,
          tier: feature.tier,
          costMicros: called.costMicros,
          runId: input.runId ?? null,
        });
        answers.set(key, { result: called.value, source: "model" });
      } catch (error) {
        // A funding stop pauses the whole drain; one unusable answer holds only its key.
        if (error instanceof WorkDeferredError) {
          funding.stop ??= error;
          return;
        }
        spent.value += perCall;
        answers.set(key, {
          result: null,
          source: "failed",
          error: getErrorMessage(error),
        });
      } finally {
        reserved.value -= perCall;
      }
    };
    const concurrency = Math.max(
      1,
      Math.floor(input.concurrency ?? DEFAULT_TRIAGE_CONCURRENCY),
    );
    const limiter = input.limiter ?? createTriageCallLimiter(concurrency);
    let next = 0;
    // Each worker queues one key at a time; a key still waiting for its slot
    // when this funnel's funding stop lands never launches.
    const worker = async () => {
      while (!funding.stop && next < uncached.length) {
        const entry = uncached[next++]!;
        await limiter.run(async () => {
          if (!funding.stop) await ask(entry);
        });
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, uncached.length) }, worker),
    );
    if (funding.stop) throw funding.stop;
  }

  return {
    items: input.items.map((item) => {
      const key = input.keyFor(item);
      return { item, key, ...answers.get(key)! };
    }),
    uniqueKeys: keys.length,
    cachedCount: keys.length - uncached.length,
    uncachedCount: uncached.length,
    paidCalls,
    estimatedCostMicros,
    spentCostMicros: spent.value,
    maxCostMicros,
    exceedsBudget:
      spent.value + (input.dryRun ? estimatedCostMicros : 0) > maxCostMicros,
  };
}

/**
 * The bank reconciler's model judge: each question runs as a one-item funnel,
 * so it reads and writes the same `Answer` cache and spends from the caller's
 * budget. A question already in `preloaded` (or answered by this judge)
 * returns from memory with no query and no call. Null when the budget is
 * spent or the answer failed; the row then stays with a member.
 */
export function createBankTriageJudge(
  db: Database,
  context: {
    runId?: RunId;
    ports?: TriageFunnelPorts;
    /** Answers `resolveBankTriagePrompts` read or paid for outside the money lock. */
    preloaded?: Map<string, unknown>;
  } = {},
): BankTriageJudge {
  const memo = context.preloaded ?? new Map<string, unknown>();
  const ask =
    <T>(feature: TriageFeature<T>) =>
    async (subject: string, budget: BankTriageBudget): Promise<T | null> => {
      const memoKey = triageMemoKey(feature, subject);
      if (memo.has(memoKey)) {
        const remembered = feature.schema.safeParse(memo.get(memoKey));
        if (remembered.success) return remembered.data;
      }
      const { items } = await runAiTriageFunnel(
        db,
        {
          feature,
          items: [subject],
          keyFor: (item) => item,
          maxCostMicros: budget.maxCostMicros,
          spentCostMicros: budget.spentCostMicros,
          runId: context.runId,
        },
        context.ports,
      );
      const result = items[0]?.result ?? null;
      if (result !== null) memo.set(memoKey, result);
      return result;
    };
  return {
    statementKind: ask(TRIAGE_STATEMENT_KIND_FEATURE),
    p2pCounterparty: ask(TRIAGE_P2P_COUNTERPARTY_FEATURE),
    duplicate: ask(TRIAGE_DUPLICATE_JUDGE_FEATURE),
  };
}

/**
 * Answer one page's planned model questions before its money lock is taken.
 * Runs the kind, payment-app and duplicate funnels concurrently on one shared
 * spend counter, so their reservations together never launch past
 * `maxCostMicros`; a funding stop rethrows once every in-flight call settles
 * and stores its answer. Returns every cached and freshly paid answer keyed
 * for `createBankTriageJudge`'s `preloaded`; a question it could not answer
 * falls back to the judge's own funnel under the lock.
 */
export async function resolveBankTriagePrompts(
  db: Database,
  prompts: BankTriagePrompts,
  input: {
    maxCostMicros: number;
    spentCostMicros: { value: number };
    runId?: RunId;
    concurrency?: number;
    ports?: TriageFunnelPorts;
  },
): Promise<Map<string, unknown>> {
  return warmTriageQuestions(
    db,
    [
      {
        feature: TRIAGE_STATEMENT_KIND_FEATURE,
        subjects: prompts.kindSubjects,
      },
      {
        feature: TRIAGE_P2P_COUNTERPARTY_FEATURE,
        subjects: prompts.p2pSubjects,
      },
      {
        feature: TRIAGE_DUPLICATE_JUDGE_FEATURE,
        subjects: prompts.duplicateSubjects,
      },
    ],
    input,
    input.ports,
  );
}

/** One feature's questions for `warmTriageQuestions`. */
type TriageQuestions<T = unknown> = {
  feature: TriageFeature<T>;
  subjects: readonly string[];
};

/**
 * Run every feature's funnel at once on one spend counter and one call
 * limiter, so their combined in-flight model calls never pass `concurrency`
 * (default 5) however many features a page warms. Returns each answer keyed
 * for `createBankTriageJudge`'s `preloaded`; a funding stop rethrows once
 * every funnel settles.
 */
export async function warmTriageQuestions(
  db: Database,
  questions: readonly TriageQuestions[],
  budget: {
    maxCostMicros: number;
    spentCostMicros: { value: number };
    runId?: RunId;
    concurrency?: number;
  },
  ports?: TriageFunnelPorts,
): Promise<Map<string, unknown>> {
  const preloaded = new Map<string, unknown>();
  const limiter = createTriageCallLimiter(
    budget.concurrency ?? DEFAULT_TRIAGE_CONCURRENCY,
  );
  const settled = await Promise.allSettled(
    questions.map(async ({ feature, subjects }) => {
      if (!subjects.length) return;
      const { items } = await runAiTriageFunnel(
        db,
        {
          feature,
          items: subjects,
          keyFor: (subject) => subject,
          maxCostMicros: budget.maxCostMicros,
          spentCostMicros: budget.spentCostMicros,
          runId: budget.runId,
          limiter,
        },
        ports,
      );
      for (const item of items)
        if (item.result !== null)
          preloaded.set(triageMemoKey(feature, item.key), item.result);
    }),
  );
  for (const outcome of settled)
    if (outcome.status === "rejected") throw outcome.reason;
  return preloaded;
}

/**
 * The dry-run price of triaging every open, unbooked, ready statement head
 * (optionally one account and statement-date range) through the kind
 * classifier: open heads, the distinct questions they collapse to, how many
 * already have a stored answer, and the estimated spend for the rest. Every
 * open head counts, including ones rules would settle first, so the estimate
 * is an upper bound. Places no call.
 */
export async function previewFinanceDrainAiCost(
  db: Database,
  input: {
    accountId?: string | null;
    from?: string | null;
    to?: string | null;
    maxCostMicros?: number;
  },
): Promise<{
  totalOpenHeads: number;
  uniqueKeys: number;
  cachedCount: number;
  uncachedCount: number;
  estimatedCostMicros: number;
  maxCostMicros: number;
  exceedsBudget: boolean;
}> {
  // Heads that share every subject input collapse in SQL, so a large backlog
  // reaches JS as its distinct questions plus a count, not one row per head.
  const { rows } = await repositoryQueries(db).execute<{
    rawDescription: string | null;
    merchant: string | null;
    sourceCategory: string | null;
    outflow: boolean;
    accountKind: string | null;
    heads: string;
  }>(sql`
    SELECT
      h."rawDescription",
      h.merchant,
      h."sourceCategory",
      h."amountMinor" > 0 AS outflow,
      fa.identity->>'kind' AS "accountKind",
      count(*)::text AS heads
    -- includes-deleted: anchor event lifecycle uses retiredAt.
    FROM "SourceTransactionRecord" o
    JOIN "SourceTransactionRecord" h
      ON h.id = o."currentObservationId"
     AND ${notDeleted("h")}
    LEFT JOIN "FinancialAccount" fa
      ON fa.id = o."accountId"
     AND ${notDeleted("fa")}
    WHERE o.id = o."eventId"
      AND o."retiredAt" IS NULL
      AND o."withdrawnAt" IS NULL
      AND o."supersededByEventId" IS NULL
      AND o."acceptedTransactionId" IS NULL
      AND o.disposition = ${sqlEnumConstant(sourceTransactionRecordDisposition, "open")}
      AND o."reviewState" = ${sqlEnumConstant(sourceOccurrenceReviewState, "ready")}
      AND (${input.accountId ?? null}::uuid IS NULL OR o."accountId" = ${input.accountId ?? null}::uuid)
      AND (${input.from ?? null}::date IS NULL OR h."statementDate" >= ${input.from ?? null}::date)
      AND (${input.to ?? null}::date IS NULL OR h."statementDate" <= ${input.to ?? null}::date)
    GROUP BY 1, 2, 3, 4, 5
  `);
  const preview = await runAiTriageFunnel(db, {
    feature: TRIAGE_STATEMENT_KIND_FEATURE,
    items: rows,
    keyFor: (row) =>
      statementKindSubject({
        rawDescription: row.rawDescription,
        merchant: row.merchant,
        sourceCategory: row.sourceCategory,
        accountKind: row.accountKind ?? "unknown",
        // Only the sign reaches the subject.
        amountMinor: row.outflow ? 1n : -1n,
      }),
    dryRun: true,
    maxCostMicros: input.maxCostMicros,
  });
  return {
    totalOpenHeads: rows.reduce((total, row) => total + Number(row.heads), 0),
    uniqueKeys: preview.uniqueKeys,
    cachedCount: preview.cachedCount,
    uncachedCount: preview.uncachedCount,
    estimatedCostMicros: preview.estimatedCostMicros,
    maxCostMicros: preview.maxCostMicros,
    exceedsBudget: preview.exceedsBudget,
  };
}
