import { problemQuery } from "@cubby/schemas/entity-definitions/problems/problem-registry";
import type { ProblemKey } from "@cubby/schemas/problems-raw-read";

import type { Database } from "~/server/db";
import { runDiagnostic } from "~/server/generic/problems/service/problem-diagnostics.service";
import {
  PROBLEM_SAMPLE_SIZE,
  type ProblemRunOptions,
  type ProblemRunResult,
} from "~/server/generic/problems/service/problem-types";
import { executeEntityProblem } from "~/server/generic/problems/service/problem-views.service";

export {
  type ProblemRunOptions,
  type ProblemRunResult,
} from "~/server/generic/problems/service/problem-types";

/**
 * Run a registered Problem through its one canonical source declaration.
 * Entity membership compiles to the ordinary list path; derived membership is
 * delegated only by typed DiagnosticKey, never a callback in the manifest.
 */
export const executeProblem = async (
  db: Database,
  key: ProblemKey,
  options: ProblemRunOptions = {},
): Promise<ProblemRunResult> => {
  const definition = problemQuery(key);
  if (!definition) throw new Error(`No registered Problem declares "${key}"`);
  if (definition.source.kind === "derived") {
    const size = options.sampleSize ?? PROBLEM_SAMPLE_SIZE;
    const offset = (options.pageIndex ?? 0) * size;
    const diagnostic = await runDiagnostic(
      db,
      definition.source.diagnostic,
      options.diagnostic ?? {},
      options.mode === "count"
        ? { kind: "count" }
        : { kind: "sample", limit: offset + size },
    );
    return {
      // Derived rows intentionally have no common list row contract. Keeping
      // this empty prevents entity presenters from treating a pair/group as an
      // entity; consumers use `items` and the declared grain instead.
      data: [],
      items:
        "items" in diagnostic && Array.isArray(diagnostic.items)
          ? diagnostic.items.slice(offset, offset + size)
          : [],
      count: diagnostic.count,
      source: definition.source,
      status: diagnostic.status,
    };
  }
  return executeEntityProblem(
    db,
    key,
    definition.source,
    definition.freshness,
    options,
  );
};
