import type { ProblemQuery } from "@cubby/schemas/entity-definitions/problems/problem-query";

/**
 * Tracker attention lives on `/projects` and the entity lists; no separate
 * Problems detector duplicates `date_window_drift`.
 */
export const trackerProblemQueries: readonly ProblemQuery[] = [];
