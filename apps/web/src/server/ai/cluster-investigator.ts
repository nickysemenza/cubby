/**
 * Tier 4 of the triage ladder: the strong-tier cluster investigator. Every
 * cluster is first offered to the deterministic Tier 2 prover (no model
 * call); only the rest are asked, through the shared triage funnel, with
 * their whole evidence packet. Cited shortcodes are checked against that
 * packet, induced rules auto-activate through the caller, and every outcome
 * carries a safe fallback kind so book-always never lacks one.
 */
import type { FinancialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import type { RunId } from "@cubby/schemas/identifiers";
import {
  standingRuleDraftSchema,
  type StandingRuleDraft,
} from "@cubby/schemas/standing-rule";
import { and, eq, gte, sql } from "drizzle-orm";

import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import {
  clusterInvestigatorSubject,
  DEFAULT_TRIAGE_MAX_COST_MICROS,
  HIGH_CONFIDENCE_THRESHOLD,
  ROUTINE_INVESTIGATOR_DAILY_CAP_MICROS,
  TRIAGE_CLUSTER_INVESTIGATOR_FEATURE,
  type ClusterEvidencePacket,
  type TriageClusterInvestigation,
} from "~/server/ai/policy/triage-features";
import {
  runAiTriageFunnel,
  type TriageFunnelPorts,
} from "~/server/ai/triage-funnel";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { aiUsage } from "~/server/db/tables/ai-usage";
import { proveFromEvidencePacket } from "~/server/domains/financial-transaction/repo/evidence-packet";
import { normalizeRuleText } from "~/server/domains/standing-rules/policy/match-standing-rule";

/**
 * What one uncached investigation is priced at before it runs: a few-thousand
 * token packet and a reasoned structured reply on the quality tier.
 */
export const ESTIMATED_INVESTIGATOR_CALL_COST_MICROS = 30_000;
/** Investigations in flight at once. */
const DEFAULT_INVESTIGATOR_CONCURRENCY = 8;
/** Account kinds whose unexplained outflows book as spending by default. */
const SPENDING_ACCOUNT_KINDS = new Set([
  "credit_card",
  "bank_account",
  "checking",
  "savings",
  "money_market",
  "stored_value",
  "cash",
]);

type MissingFact = NonNullable<TriageClusterInvestigation["missingFact"]>;

export type ClusterInvestigationResult =
  | {
      status: "proven";
      transactionKind: FinancialTransactionKind;
      citedShortcodes: string[];
      rationale: string;
    }
  | {
      status: "inferred";
      resolution: "classify" | "keep_distinct" | "ignore_pass_through";
      transactionKind: FinancialTransactionKind | null;
      confidence: number;
      rationale: string;
      citedShortcodes: string[];
      activatedRuleShortcode: string | null;
    }
  | {
      status: "missing_fact";
      fallbackKind: FinancialTransactionKind;
      missingFact: MissingFact;
      rationale: string;
    }
  | {
      status: "over_budget" | "dry_run" | "failed";
      fallbackKind: FinancialTransactionKind;
    };

/**
 * The kind a cluster books at when nothing better is known: spending for an
 * outflow on a spending account, so totals never under-count, otherwise
 * `other`.
 */
export function investigatorFallbackKind(
  packet: Pick<ClusterEvidencePacket, "direction" | "accountKind">,
): FinancialTransactionKind {
  return packet.direction === "outflow" &&
    SPENDING_ACCOUNT_KINDS.has(packet.accountKind)
    ? "purchase"
    : "other";
}

/** Every record shortcode the packet shows the model, by canonical case. */
function packetShortcodes(packet: ClusterEvidencePacket): Map<string, string> {
  const codes = [
    ...packet.sampleRows.map((row) => row.shortcode),
    ...packet.oppositeAccountTransfers.map((leg) => leg.transactionShortcode),
    ...packet.priorMerchantPurchases.map((buy) => buy.transactionShortcode),
    ...packet.matchingEmails.map((mail) => mail.shortcode),
    ...packet.matchingOrders.map((order) => order.shortcode),
  ];
  return new Map(codes.map((code) => [code.trim().toUpperCase(), code]));
}

/** The cited shortcodes the packet actually contains, deduplicated in order. */
function verifiedCitations(
  packet: ClusterEvidencePacket,
  cited: readonly string[],
): string[] {
  const known = packetShortcodes(packet);
  const kept = new Set<string>();
  for (const code of cited) {
    const real = known.get(code.trim().toUpperCase());
    if (real) kept.add(real);
  }
  return [...kept];
}

/** The proof's cited record ids as the shortcodes the packet carries. */
function proofShortcodes(
  packet: ClusterEvidencePacket,
  ids: readonly string[],
): string[] {
  const byId = new Map<string, string>();
  for (const leg of packet.oppositeAccountTransfers)
    byId.set(leg.transactionId, leg.transactionShortcode);
  for (const buy of packet.priorMerchantPurchases)
    byId.set(buy.transactionId, buy.transactionShortcode);
  return ids.flatMap((id) => {
    const code = byId.get(id);
    return code ? [code] : [];
  });
}

/**
 * The standing rule an investigation induced, as a finance draft, or null
 * when it is incomplete, scoped to another account or direction, or does not
 * match every sample row it would have settled.
 */
function inducedRuleDraft(
  packet: ClusterEvidencePacket,
  answer: TriageClusterInvestigation,
): StandingRuleDraft | null {
  const rule = answer.inducedRule;
  if (!rule) return null;
  const field = rule.matchDescriptorContains
    ? "descriptor"
    : rule.matchMerchantContains
      ? "merchant"
      : null;
  const pattern = (rule.matchDescriptorContains ?? rule.matchMerchantContains)
    ?.trim()
    .toLowerCase()
    .slice(0, 200);
  if (!field || !pattern || !normalizeRuleText(pattern)) return null;
  if (
    rule.matchAccountShortcode &&
    rule.matchAccountShortcode.trim().toUpperCase() !==
      packet.accountShortcode.toUpperCase()
  )
    return null;
  if (rule.direction && rule.direction !== packet.direction) return null;
  const needle = normalizeRuleText(pattern);
  const covers = packet.sampleRows.every((row) =>
    normalizeRuleText(
      (field === "descriptor"
        ? row.rawDescription
        : (row.merchant ?? row.rawDescription)) ?? "",
    ).includes(needle),
  );
  if (!covers) return null;
  const kind =
    rule.transactionKind ??
    (answer.resolution === "classify" ? answer.transactionKind : null);
  const outcome = rule.ignoreDisposition
    ? {
        domain: "finance" as const,
        disposition: "ignored" as const,
        dispositionReason: "not_a_purchase" as const,
      }
    : kind
      ? { domain: "finance" as const, kind }
      : null;
  if (!outcome) return null;
  const parsed = standingRuleDraftSchema.safeParse({
    label: rule.label.trim().slice(0, 200),
    match: {
      domain: "finance",
      accountId: rule.matchAccountShortcode?.trim().toUpperCase() ?? null,
      direction: rule.direction ?? "either",
      field,
      patternKind: "contains",
      pattern,
    },
    outcome,
  });
  return parsed.success ? parsed.data : null;
}

/** Read one model answer into the cluster's result; rule activation comes after. */
function readAnswer(
  packet: ClusterEvidencePacket,
  answer: TriageClusterInvestigation,
): ClusterInvestigationResult {
  const fallbackKind = investigatorFallbackKind(packet);
  if (answer.resolution === "missing_fact")
    return answer.missingFact
      ? {
          status: "missing_fact",
          fallbackKind,
          missingFact: answer.missingFact,
          rationale: answer.rationale,
        }
      : { status: "failed", fallbackKind };
  if (answer.resolution === "classify" && !answer.transactionKind)
    return { status: "failed", fallbackKind };
  return {
    status: "inferred",
    resolution: answer.resolution,
    transactionKind: answer.transactionKind,
    confidence: answer.confidence,
    rationale: answer.rationale,
    citedShortcodes: verifiedCitations(packet, answer.citedShortcodes),
    activatedRuleShortcode: null,
  };
}

/**
 * Investigate unresolved clusters: prove what the packet proves, ask the
 * strong tier about the rest (cached, budgeted, bounded by `concurrency`),
 * keep only citations the packet contains, and activate confident induced
 * rules through `activateRule` (never on a dry run). Results are keyed by
 * `clusterKey`.
 */
export async function investigateClusters(
  db: Database,
  packets: readonly ClusterEvidencePacket[],
  options: {
    maxCostMicros?: number;
    spentCostMicros?: { value: number };
    runId?: RunId;
    dryRun?: boolean;
    concurrency?: number;
    /** Activates a draft and returns its shortcode, or null when it did not. */
    activateRule?: (
      draft: StandingRuleDraft,
      confidence: number,
    ) => Promise<string | null>;
    ports?: TriageFunnelPorts;
  } = {},
): Promise<{
  results: Map<string, ClusterInvestigationResult>;
  provenCount: number;
  inferredCount: number;
  missingFactCount: number;
  rulesActivated: number;
  paidCalls: number;
  estimatedCostMicros: number;
  spentCostMicros: number;
  exceedsBudget: boolean;
}> {
  const spent = options.spentCostMicros ?? { value: 0 };
  const maxCostMicros = options.maxCostMicros ?? DEFAULT_TRIAGE_MAX_COST_MICROS;
  const results = new Map<string, ClusterInvestigationResult>();
  const escalated: ClusterEvidencePacket[] = [];
  for (const packet of packets) {
    const proof = proveFromEvidencePacket(packet);
    if (proof)
      results.set(packet.clusterKey, {
        status: "proven",
        transactionKind: proof.transactionKind,
        citedShortcodes: proofShortcodes(packet, proof.citedRecordIds),
        rationale: proof.rationale,
      });
    else escalated.push(packet);
  }

  let paidCalls = 0;
  let estimatedCostMicros = 0;
  let exceedsBudget = false;
  let rulesActivated = 0;
  if (escalated.length) {
    const funnel = await runAiTriageFunnel(
      db,
      {
        feature: TRIAGE_CLUSTER_INVESTIGATOR_FEATURE,
        items: escalated,
        keyFor: clusterInvestigatorSubject,
        dryRun: options.dryRun,
        maxCostMicros,
        spentCostMicros: spent,
        runId: options.runId,
        concurrency: options.concurrency ?? DEFAULT_INVESTIGATOR_CONCURRENCY,
        estimatedCallCostMicros: ESTIMATED_INVESTIGATOR_CALL_COST_MICROS,
      },
      options.ports,
    );
    paidCalls = funnel.paidCalls;
    estimatedCostMicros = funnel.estimatedCostMicros;
    exceedsBudget = funnel.exceedsBudget;
    // One activation per distinct draft, in cluster order.
    const activated = new Map<string, string | null>();
    for (const { item: packet, result: answer, source } of funnel.items) {
      const fallbackKind = investigatorFallbackKind(packet);
      if (!answer) {
        results.set(packet.clusterKey, {
          status:
            source === "dry_run" || source === "over_budget"
              ? source
              : "failed",
          fallbackKind,
        });
        continue;
      }
      const result = readAnswer(packet, answer);
      if (
        result.status === "inferred" &&
        options.activateRule &&
        !options.dryRun &&
        answer.confidence >= HIGH_CONFIDENCE_THRESHOLD
      ) {
        const draft = inducedRuleDraft(packet, answer);
        if (draft) {
          const key = JSON.stringify(draft);
          if (!activated.has(key)) {
            const shortcode = await options.activateRule(
              draft,
              answer.confidence,
            );
            activated.set(key, shortcode);
            if (shortcode) rulesActivated += 1;
          }
          result.activatedRuleShortcode = activated.get(key) ?? null;
        }
      }
      results.set(packet.clusterKey, result);
    }
  }

  let provenCount = 0;
  let inferredCount = 0;
  let missingFactCount = 0;
  for (const result of results.values()) {
    if (result.status === "proven") provenCount += 1;
    else if (result.status === "inferred") inferredCount += 1;
    else if (result.status === "missing_fact") missingFactCount += 1;
  }
  return {
    results,
    provenCount,
    inferredCount,
    missingFactCount,
    rulesActivated,
    paidCalls,
    estimatedCostMicros,
    spentCostMicros: spent.value,
    exceedsBudget,
  };
}

/**
 * Today's (household-local) investigator spend from `AiUsage` against the
 * routine $2/day cap. `allowed` is whether `additionalEstimateMicros` more
 * still fits; `remainingMicros` is the ceiling a routine run may pass as its
 * `maxCostMicros`. Backfill drains use their own run ceiling instead.
 */
export async function enforceRoutineDailyInvestigatorCap(
  db: Database,
  additionalEstimateMicros: number,
  now: Date = new Date(),
): Promise<{
  allowed: boolean;
  spentTodayMicros: number;
  remainingMicros: number;
  capMicros: number;
}> {
  const since = householdDateTime(householdLocalDate(now));
  const [row] = await repositoryQueries(db)
    .select({
      usd: sql<number>`coalesce(sum(coalesce(${aiUsage.chargedCost}, ${aiUsage.standardCost}, 0)), 0)::double precision`,
    })
    .from(aiUsage)
    .where(
      and(
        eq(aiUsage.feature, TRIAGE_CLUSTER_INVESTIGATOR_FEATURE.feature),
        gte(aiUsage.createdAt, since),
      ),
    );
  const spentTodayMicros = Math.ceil(Number(row?.usd ?? 0) * 1_000_000);
  const capMicros = ROUTINE_INVESTIGATOR_DAILY_CAP_MICROS;
  const remainingMicros = Math.max(0, capMicros - spentTodayMicros);
  return {
    allowed: Math.max(0, additionalEstimateMicros) <= remainingMicros,
    spentTodayMicros,
    remainingMicros,
    capMicros,
  };
}
