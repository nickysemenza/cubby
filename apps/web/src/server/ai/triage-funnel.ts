import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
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
import type { StandingRuleRecord } from "@cubby/schemas/standing-rule";
import { getErrorMessage } from "@cubby/shared";
import { providerFor, type SupportedChatModel } from "@cubby/shared/ai/models";
import type { AiAvoidedUsage } from "@cubby/shared/ai/pricing";
import { sha256Hex } from "@cubby/shared/sha256";
import { inArray, sql } from "drizzle-orm";
import { z } from "zod";

import type { AiChatRequest } from "~/server/ai/policy/feature-identity";
import type { AiStructuredFeature } from "~/server/ai/policy/features";
import {
  DEFAULT_TRIAGE_MAX_COST_MICROS,
  duplicateJudgeSubject,
  statementKindSubject,
  TRIAGE_DUPLICATE_JUDGE_FEATURE,
  TRIAGE_P2P_COUNTERPARTY_FEATURE,
  TRIAGE_STATEMENT_KIND_FEATURE,
  type BankTriageBudget,
  type BankTriageJudge,
} from "~/server/ai/policy/triage-features";
import { estimateAiUsageCostUsd } from "~/server/ai/pricing";
import { runStructuredFeature } from "~/server/ai/run-feature";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { answer } from "~/server/db/tables/field-provenance";
import { liveHouseholdLoan } from "~/server/domains/financial-account/policy/purchaser";
import {
  isStoredValueP2pAccount,
  paymentAppVendorName,
} from "~/server/domains/financial-transaction/policy/p2p-stored-value";
import {
  POSTING_WINDOW_DAYS,
  withinPostingDateWindow,
} from "~/server/domains/financial-transaction/policy/settlement-window";
import { loadLiveEnrichedAccounts } from "~/server/domains/financial-transaction/repo/reconcile-bank-transaction";
import { matchFinanceStandingRule } from "~/server/domains/standing-rules/policy/match-standing-rule";
import { resolveRawDescription } from "~/server/domains/transaction-import/policy/source-intake-plan";
import { statementTransactionKind } from "~/server/domains/transaction-import/policy/statement-transaction-kind";
import { selectedAccountSql } from "~/server/domains/transaction-import/repo/statement-history";
import { WorkDeferredError } from "~/server/errors/work-errors";

export {
  DEFAULT_TRIAGE_MAX_COST_MICROS,
  HIGH_CONFIDENCE_THRESHOLD,
  isAutoApplyEligible,
  NON_SPENDING_AUTO_APPLY_CAP_MINOR,
  SPENDING_AUTO_APPLY_CAP_MINOR,
} from "~/server/ai/policy/triage-features";

/**
 * What one uncached fast-tier triage question is priced at before it runs:
 * a ~1k-token prompt and a short structured reply, rounded up. A live call
 * books its priced usage instead when the catalog can price it.
 */
const ESTIMATED_TRIAGE_CALL_COST_MICROS = 1_000;

/** Uncached questions one live funnel run keeps in flight at once. */
const DEFAULT_TRIAGE_CONCURRENCY = 20;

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

type TriageFeature<T> = AiStructuredFeature<T> & {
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

/** The in-memory key a judge and a page pre-warm share for one question. */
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
  context: { operation: string; runId?: RunId },
): TriageFunnelPorts {
  const q = repositoryQueries(db);
  return {
    async readAnswers(hashes) {
      if (!hashes.length) return new Map();
      const rows = await q
        .select({ inputHash: answer.inputHash, output: answer.output })
        .from(answer)
        .where(inArray(answer.inputHash, [...hashes]));
      return new Map(rows.map((row) => [row.inputHash, row.output]));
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
            ? ESTIMATED_TRIAGE_CALL_COST_MICROS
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
 * in order, up to `concurrency` at once. Each launch reserves the per-call
 * estimate on the shared counter until it settles, and a key whose launch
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
    /** Uncached questions in flight at once; defaults to 12. */
    concurrency?: number;
  },
  ports: TriageFunnelPorts = databasePorts(db, {
    operation: input.operation ?? input.feature.feature,
    runId: input.runId,
  }),
): Promise<TriageFunnelResult<TItem, TResult>> {
  const { feature } = input;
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

  const estimatedCostMicros =
    uncached.length * ESTIMATED_TRIAGE_CALL_COST_MICROS;
  let paidCalls = 0;
  if (input.dryRun) {
    for (const { key } of uncached)
      answers.set(key, { result: null, source: "dry_run" });
  } else {
    const reserved = reservationFor(spent);
    const funding: { stop: WorkDeferredError | null } = { stop: null };
    const ask = async ({ key, hash }: { key: string; hash: string }) => {
      if (
        spent.value + reserved.value + ESTIMATED_TRIAGE_CALL_COST_MICROS >
        maxCostMicros
      ) {
        answers.set(key, { result: null, source: "over_budget" });
        return;
      }
      reserved.value += ESTIMATED_TRIAGE_CALL_COST_MICROS;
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
        spent.value += ESTIMATED_TRIAGE_CALL_COST_MICROS;
        answers.set(key, {
          result: null,
          source: "failed",
          error: getErrorMessage(error),
        });
      } finally {
        reserved.value -= ESTIMATED_TRIAGE_CALL_COST_MICROS;
      }
    };
    let next = 0;
    const worker = async () => {
      while (!funding.stop && next < uncached.length)
        await ask(uncached[next++]!);
    };
    const concurrency = Math.max(
      1,
      Math.floor(input.concurrency ?? DEFAULT_TRIAGE_CONCURRENCY),
    );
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
 * budget. A question already in `prewarmed` (or answered by this judge)
 * returns from memory with no query and no call. Null when the budget is
 * spent or the answer failed; the row then stays with a member.
 */
export function createBankTriageJudge(
  db: Database,
  context: {
    runId?: RunId;
    ports?: TriageFunnelPorts;
    /** Answers `prewarmFinanceTriagePage` read or paid for outside the money lock. */
    prewarmed?: Map<string, unknown>;
  } = {},
): BankTriageJudge {
  const memo = context.prewarmed ?? new Map<string, unknown>();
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
 * Answer the kind and payment-app questions the next drain page will ask,
 * before its money lock is taken. Reads up to `limit` open, ready, unbooked,
 * non-zero heads after `after` in the page's own order and selection, keeps
 * only rows the reconciler would hand the model (resolved non-loan account,
 * no member kind Decision, no active StandingRule, a kind only the amount's
 * sign speaks to), then runs both funnels concurrently on the shared budget.
 * Returns every cached and freshly paid answer keyed for
 * `createBankTriageJudge`'s `prewarmed`. Rows it misreads simply fall back to
 * the judge's own funnel under the lock.
 */
export async function prewarmFinanceTriagePage(
  db: Database,
  input: {
    accountId?: string | null;
    from?: string | null;
    to?: string | null;
    after?: string | null;
    standingRules: readonly StandingRuleRecord[];
    maxCostMicros: number;
    spentCostMicros: { value: number };
    runId?: RunId;
    concurrency?: number;
    limit?: number;
  },
): Promise<Map<string, unknown>> {
  const prewarmed = new Map<string, unknown>();
  const roster = await loadLiveEnrichedAccounts(db);
  const selected = input.accountId
    ? roster.find((account) => account.shortcode === input.accountId)
    : null;
  if (input.accountId && !selected) return prewarmed;

  const assignment = sqlEnumConstant(decisionChannel, "assignment");

  const { rows } = await repositoryQueries(db).execute<{
    occurrenceId: string;
    statementDate: string;
    rawDescription: string | null;
    merchant: string | null;
    sourceCategory: string | null;
    providerData: unknown;
    source: string;
    amountMinor: string;
    account: string | null;
  }>(sql`
    SELECT o.id::text AS "occurrenceId",
      r."statementDate"::text AS "statementDate",
      r."rawDescription", r.merchant, r."sourceCategory",
      r."providerData" AS "providerData", r.source,
      r."providerAmountMinor"::text AS "amountMinor",
      CASE WHEN account.id IS NULL THEN o."accountId"::text ELSE account.value #>> '{}' END AS account
    -- includes-deleted: anchor event lifecycle uses retiredAt.
    FROM "SourceTransactionRecord" o
    JOIN "SourceTransactionRecord" r
      ON r.id = o."currentObservationId"
     AND r."eventId" = o.id
     AND ${notDeleted("r")}
    LEFT JOIN LATERAL (
      SELECT d.id, d.value, d.kind FROM "Decision" d
      WHERE d.subject IN ('bank:' || o.id, 'sourceTransactionRecord:' || o.id)
        AND d.channel = ${assignment} AND d.slot = 'accountId'
      ORDER BY d.at DESC, d.id DESC LIMIT 1
    ) account ON account.kind <> ${sqlEnumConstant(decisionKind, "release")}
    WHERE o.id = o."eventId"
      AND o."retiredAt" IS NULL
      AND o."acceptedTransactionId" IS NULL
      AND o.disposition = ${sqlEnumConstant(sourceTransactionRecordDisposition, "open")}
      AND o."reviewState" = ${sqlEnumConstant(sourceOccurrenceReviewState, "ready")}
      AND o."withdrawnAt" IS NULL
      AND o."supersededByEventId" IS NULL
      AND o."replacementObservationId" IS NULL
      AND r."providerAmountMinor" <> 0
      ${input.from ? sql`AND r."statementDate" >= ${input.from}::date` : sql``}
      ${input.to ? sql`AND r."statementDate" <= ${input.to}::date` : sql``}
      ${selectedAccountSql(selected?.id ?? null)}
      ${input.after ? sql`AND o.shortcode > ${input.after}` : sql``}
      AND (SELECT d.kind FROM "Decision" d
        WHERE d.subject = 'bank:' || o.id
          AND d.channel = ${sqlEnumConstant(decisionChannel, "rejection")}
        ORDER BY d.at DESC, d.id DESC LIMIT 1)
        IS DISTINCT FROM ${sqlEnumConstant(decisionKind, "reject")}
      AND NOT ${sourceOccurrenceHasUnresolvedHistory(sql`o.id`, sql`o."acceptedTransactionId"`)}
      AND NOT EXISTS (SELECT 1 FROM "Decision" d
        WHERE d.subject IN ('bank:' || o.id, 'sourceTransactionRecord:' || o.id, 'sourceTransactionRecord:' || r.id)
          AND d.channel = ${assignment} AND d.slot = ${"kind"})
    ORDER BY o.shortcode
    LIMIT ${input.limit ?? 100}
  `);

  const kindSubjects: string[] = [];
  const p2pSubjects: string[] = [];
  const dupProbeRows: {
    occurrenceId: string;
    accountId: string;
    statementDate: string;
    amountMinor: bigint;
    description: string;
    merchant: string | null;
    source: string;
  }[] = [];
  for (const row of rows) {
    const account = roster.find(
      (candidate) =>
        candidate.id === row.account || candidate.shortcode === row.account,
    );
    // A household loan reads its movement class first; the model never sees it.
    if (!account || liveHouseholdLoan(account)) continue;
    if (input.accountId && account.shortcode !== input.accountId) continue;
    const amountMinor = -BigInt(row.amountMinor);
    const accountKind = account.identity.kind;
    const description = resolveRawDescription(row);
    const direction = amountMinor > 0n ? "outflow" : "inflow";
    dupProbeRows.push({
      occurrenceId: row.occurrenceId,
      accountId: account.id,
      statementDate: row.statementDate,
      amountMinor,
      description,
      merchant: row.merchant,
      source: row.source,
    });
    const rule = matchFinanceStandingRule(input.standingRules, {
      accountId: account.shortcode,
      accountKind,
      source: row.source,
      direction,
      descriptor: description,
      merchant: row.merchant,
      category: row.sourceCategory,
    });
    if (rule) continue;
    const kind = statementTransactionKind({
      sourceCategory: row.sourceCategory,
      accountKind,
      rawDescription: description,
      amountMinor,
      movementClass: "standard",
    });
    if (kind.kindSource !== "sign") continue;
    const names = [
      account.name,
      ...(account.vendorName ? [account.vendorName] : []),
      ...(account.vendorAliases ?? []),
      ...account.institutions,
      ...account.sourceAliases.map((alias) => alias.alias),
    ];
    const app = isStoredValueP2pAccount({ kind: accountKind, names })
      ? paymentAppVendorName(names)
      : null;
    if (app)
      p2pSubjects.push(
        JSON.stringify({
          app,
          direction,
          amountMinor: amountMinor.toString(),
          description,
          merchant: row.merchant,
          category: row.sourceCategory,
        }),
      );
    else
      kindSubjects.push(
        statementKindSubject({
          rawDescription: description,
          merchant: row.merchant,
          sourceCategory: row.sourceCategory,
          accountKind,
          amountMinor,
        }),
      );
  }

  // Pre-warm candidate duplicate-judge prompts too so ambiguous duplicates
  // resolve from memory inside the money lock instead of stalling serially.
  const duplicateSubjects: string[] = [];
  if (dupProbeRows.length > 0) {
    const voidStatus = sqlEnumConstant(financialTransactionStatus, "void");
    const probes = sql`jsonb_to_recordset(${JSON.stringify(
      dupProbeRows.map((p) => ({
        accountId: p.accountId,
        amount: p.amountMinor.toString(),
        date: p.statementDate,
      })),
    )}::jsonb) AS p("accountId" uuid, amount bigint, date date)`;
    const { rows: candidateRows } = await repositoryQueries(db).execute<{
      id: string;
      accountId: string;
      amountMinor: string;
      transactionDate: string | null;
      postedDate: string | null;
      rawDescription: string | null;
      merchant: string | null;
      bookedBySources: string[] | null;
    }>(sql`
      SELECT ft.id::text AS id, ft."accountId"::text AS "accountId",
        ft."amountMinor"::text AS "amountMinor",
        ft."transactionDate"::text AS "transactionDate",
        ft."postedDate"::text AS "postedDate",
        ft."rawDescription" AS "rawDescription",
        ft.merchant AS merchant,
        (SELECT array_agg(o.source ORDER BY o.source)
         FROM "SourceTransactionRecord" o
         WHERE o."acceptedTransactionId" = ft.id
           AND o.id = o."eventId"
           AND o."retiredAt" IS NULL) AS "bookedBySources"
      FROM "FinancialTransaction" ft
      WHERE ${notDeleted("ft")}
        AND ft.status <> ${voidStatus}
        AND EXISTS (
          SELECT 1 FROM ${probes}
          WHERE ft."accountId" = p."accountId"
            AND ft."amountMinor" = p.amount
            AND ((ft."transactionDate" BETWEEN p.date - ${POSTING_WINDOW_DAYS}::int AND p.date + ${POSTING_WINDOW_DAYS}::int)
              OR (ft."postedDate" BETWEEN p.date - ${POSTING_WINDOW_DAYS}::int AND p.date + ${POSTING_WINDOW_DAYS}::int))
        )`);
    const candidatesByKey = new Map<string, typeof candidateRows>();
    for (const candidate of candidateRows) {
      const k = `${candidate.accountId}:${candidate.amountMinor}`;
      const list = candidatesByKey.get(k);
      if (list) list.push(candidate);
      else candidatesByKey.set(k, [candidate]);
    }
    for (const probe of dupProbeRows) {
      const pool =
        candidatesByKey.get(
          `${probe.accountId}:${probe.amountMinor.toString()}`,
        ) ?? [];
      const matching = pool.filter((candidate) => {
        const d = candidate.transactionDate ?? candidate.postedDate;
        return d !== null && withinPostingDateWindow(probe.statementDate, d);
      });
      if (matching.length === 0) continue;
      duplicateSubjects.push(
        duplicateJudgeSubject(
          {
            date: probe.statementDate,
            amountMinor: probe.amountMinor,
            description: probe.description,
            merchant: probe.merchant,
            source: probe.source,
          },
          matching.map((candidate) => ({
            id: candidate.id,
            transactionDate: candidate.transactionDate,
            postedDate: candidate.postedDate,
            description: candidate.rawDescription,
            merchant: candidate.merchant,
            bookedBySources: candidate.bookedBySources ?? [],
          })),
        ),
      );
    }
  }

  const warm = async <T>(feature: TriageFeature<T>, subjects: string[]) => {
    if (!subjects.length) return;
    const { items } = await runAiTriageFunnel(db, {
      feature,
      items: subjects,
      keyFor: (subject) => subject,
      maxCostMicros: input.maxCostMicros,
      spentCostMicros: input.spentCostMicros,
      runId: input.runId,
      concurrency: input.concurrency ?? DEFAULT_TRIAGE_CONCURRENCY,
    });
    for (const item of items)
      if (item.result !== null)
        prewarmed.set(triageMemoKey(feature, item.key), item.result);
  };
  // All three funnels share one counter and its reservations, so none can
  // launch past the ceiling; a funding stop rethrows once all settle.
  const settled = await Promise.allSettled([
    warm(TRIAGE_STATEMENT_KIND_FEATURE, kindSubjects),
    warm(TRIAGE_P2P_COUNTERPARTY_FEATURE, p2pSubjects),
    warm(TRIAGE_DUPLICATE_JUDGE_FEATURE, duplicateSubjects),
  ]);
  for (const outcome of settled)
    if (outcome.status === "rejected") throw outcome.reason;
  return prewarmed;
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
  const { rows } = await repositoryQueries(db).execute<{
    rawDescription: string | null;
    merchant: string | null;
    sourceCategory: string | null;
    amountMinor: string;
    accountKind: string | null;
  }>(sql`
    SELECT
      h."rawDescription",
      h.merchant,
      h."sourceCategory",
      h."amountMinor"::text AS "amountMinor",
      fa.identity->>'kind' AS "accountKind"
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
        amountMinor: BigInt(row.amountMinor),
      }),
    dryRun: true,
    maxCostMicros: input.maxCostMicros,
  });
  return {
    totalOpenHeads: rows.length,
    uniqueKeys: preview.uniqueKeys,
    cachedCount: preview.cachedCount,
    uncachedCount: preview.uncachedCount,
    estimatedCostMicros: preview.estimatedCostMicros,
    maxCostMicros: preview.maxCostMicros,
    exceedsBudget: preview.exceedsBudget,
  };
}
