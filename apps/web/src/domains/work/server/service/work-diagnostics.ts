import { problemQueryDeclarations } from "@cubby/schemas/entity-definitions/problems/problem-registry";
import { PROBLEM_DECISION, type ProblemKey } from "@cubby/schemas/problems";
import { problemDetectors } from "@cubby/schemas/problems-raw-read";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type {
  IncompleteWorkDiagnosticSource,
  WorkDiagnosticFacts,
} from "@cubby/schemas/work-diagnostic-facts";
import { decisionExecutor } from "@cubby/schemas/work-queue";

import {
  LIVE_DIAGNOSTIC_BUDGET_MS,
  livePrivateDiagnosticCandidates,
  runBoundedDiagnosticRead,
} from "~/domains/work/server/repo/work-diagnostic-facts";
import { diagnosticWorkCandidates } from "~/domains/work/server/repo/work-diagnostics";
import { runDiagnostic } from "~/server/generic/problems/service/problem-diagnostics.service";
import { workProblemActions } from "~/server/generic/work-queue/repo/work-declarations";
import type { WorkSource } from "~/server/generic/work-queue/repo/work-source";

const excludedDiagnostics = new Set([
  "products-with-better-upc-data",
  "referential-liveness-violations",
  "incomplete-transaction-imports",
]);
const privateDiagnosticKeys = new Set([
  "invalidFinancialJson",
  "conflictingOrderLineDecisions",
]);

type PrivateReference =
  WorkDiagnosticFacts["privateEntries"][string][number]["refs"][number];

const privateProblemEntry = (
  key: ProblemKey,
  item: unknown,
): {
  reason: string;
  refs: PrivateReference[];
  fingerprintPayload: string;
} => {
  switch (key) {
    case "conflictingOrderLineDecisions": {
      const parsed =
        problemDetectors.conflictingOrderLineDecisions.item.parse(item);
      return {
        refs: [
          { type: "purchase", shortcode: parsed.purchaseId },
          ...(parsed.expenseId
            ? [{ type: "expense" as const, shortcode: parsed.expenseId }]
            : []),
        ],
        fingerprintPayload: JSON.stringify([
          parsed.purchaseId,
          parsed.expenseId,
          parsed.currentKind,
          parsed.missingShares,
        ]),
        reason: parsed.description,
      };
    }
    case "invalidFinancialJson": {
      const parsed = problemDetectors.invalidFinancialJson.item.parse(item);
      return {
        refs: [{ type: parsed.entity, shortcode: parsed.id }],
        fingerprintPayload: JSON.stringify(parsed),
        reason: `${parsed.field}: ${parsed.message}`,
      };
    }
    default:
      throw new Error(
        `Private Work diagnostic ${key} has no declared references`,
      );
  }
};

const definitions = () =>
  problemQueryDeclarations().flatMap((definition) =>
    definition.source.kind === "derived" &&
    !excludedDiagnostics.has(definition.source.diagnostic)
      ? [{ ...definition, source: definition.source }]
      : [],
  );

export const diagnosticWorkSources = () => {
  const incomplete = new Map<string, IncompleteWorkDiagnosticSource>();
  const sources: WorkSource[] = definitions().map((definition) => {
    const source: WorkSource = {
      id: definition.key,
      family: "problem",
      executor: decisionExecutor(PROBLEM_DECISION[definition.key]),
      entity: null,
      link: { kind: "reason" },
      reasons: [{ key: definition.key, label: definition.title }],
      actions: workProblemActions(definition.key),
      candidates: async (db, scope) => {
        if (scope.record) return null;
        const isPrivate = privateDiagnosticKeys.has(definition.key);
        const run = await runBoundedDiagnosticRead(
          db,
          LIVE_DIAGNOSTIC_BUDGET_MS,
          async (tx) =>
            isPrivate
              ? {
                  kind: "sample" as const,
                  result: await runDiagnostic(
                    tx,
                    definition.source.diagnostic,
                    {},
                    { kind: "sample", limit: Number.POSITIVE_INFINITY },
                  ),
                }
              : {
                  kind: "count" as const,
                  result: await runDiagnostic(
                    tx,
                    definition.source.diagnostic,
                    {},
                    { kind: "count" },
                  ),
                },
        );
        if (run.timedOut || run.value.result.status.state !== "healthy") {
          incomplete.set(definition.key, {
            key: definition.key,
            state:
              !run.timedOut && run.value.result.status.state === "stale"
                ? "stale"
                : "unavailable",
            pending: false,
            error: run.timedOut ? "Diagnostic query timed out" : null,
            computedAt: null,
          });
          return null;
        }
        if (run.value.kind === "sample") {
          if (run.value.result.items.length === 0) return null;
          const entries = await Promise.all(
            run.value.result.items.map(async (item) => {
              const entry = privateProblemEntry(definition.key, item);
              return {
                key: `problem:${definition.key}:${await sha256Hex(entry.fingerprintPayload)}`,
                name: `${definition.title} · ${entry.refs.map((ref) => ref.shortcode).join(", ")}`,
                reason: entry.reason,
                refs: entry.refs,
              };
            }),
          );
          return livePrivateDiagnosticCandidates(db, source, entries);
        }
        if (run.value.result.count === 0) return null;
        return diagnosticWorkCandidates(db, source, {
          key: `problem:${definition.key}`,
          name: definition.title,
          reason: `${run.value.result.count} work items. ${definition.description}`,
        });
      },
    };
    return source;
  });
  return {
    sources,
    incompleteDiagnosticSources: async () => [...incomplete.values()],
  };
};
