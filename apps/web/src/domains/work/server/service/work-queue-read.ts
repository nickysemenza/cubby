import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import {
  type WorkCauseQueueInput,
  type WorkExecutor,
  type WorkQueueOut,
  type WorkRecordChecksOutput,
  workRecordChecksOutput,
} from "@cubby/schemas/work-queue";

import { generatedBrowserRoutes } from "~/entity/generated/entity-routes.gen";
import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import {
  readRecordWorkQueueWith,
  readWorkCausesWith,
} from "~/server/generic/work-queue/repo/work-queue";

import { workQueueComposition } from "./work-queue-composition";

export const readMemberWorkCauses = async (
  db: Database,
  memberPartyId: LedgerPartyId,
  input: WorkCauseQueueInput,
) =>
  readWorkCausesWith(db, await workQueueComposition(), {
    input,
    memberPartyId,
    memberOnly: true,
    recordsOnly: true,
    pageSummary: true,
  });

/** One record's rows of the same sources and routing, evaluated live. */
export const readRecordWorkQueue = async (
  db: Database,
  read: Parameters<typeof readRecordWorkQueueWith>[2],
) => readRecordWorkQueueWith(db, await workQueueComposition(), read);

/** Project one record's member-scoped Work rows to canonical keys, counts, coverage and Cubby path. */
export function projectMemberRecordChecks(
  entity: WorkRecordChecksOutput["entity"],
  id: string,
  work: WorkQueueOut,
): WorkRecordChecksOutput {
  const checkSet = new Set<string>();
  const byExecutor: Record<WorkExecutor, number> = {
    automatic: 0,
    agent: 0,
    human: 0,
    external: 0,
  };
  for (const item of work.items) {
    byExecutor[item.executor] += 1;
    for (const gap of item.gaps) checkSet.add(gap.check);
    for (const key of item.reasonKeys) checkSet.add(key);
  }
  const checks = [...checkSet].sort();
  const incompleteProjectCount = work.meta.incompleteProjectIds?.length ?? 0;
  const incompleteDiagnosticSources = (
    work.meta.incompleteDiagnosticSources ?? []
  )
    .map(({ key, state, pending }) => ({ key, state, pending }))
    .sort((a, b) => a.key.localeCompare(b.key));
  const incompleteSources = (work.meta.incompleteSources ?? [])
    .map(({ source, count }) => ({ source, count }))
    .sort((a, b) => a.source.localeCompare(b.source));
  const route = generatedBrowserRoutes[entity];
  const href = route
    ? route.routes.detail.replace("$shortcode", encodeURIComponent(id))
    : null;
  return workRecordChecksOutput.parse({
    entity,
    id,
    href,
    checks,
    counts: {
      checks: checks.length,
      rows: work.items.length,
      byExecutor,
    },
    coverage: {
      complete:
        incompleteProjectCount === 0 &&
        incompleteDiagnosticSources.length === 0 &&
        incompleteSources.length === 0,
      incompleteProjectCount,
      incompleteDiagnosticSources,
      incompleteSources,
    },
  });
}

/** One record's open Work check keys, counts, coverage and Cubby link for an authenticated member. */
export async function readMemberRecordChecks(
  db: Database,
  memberPartyId: LedgerPartyId,
  id: string,
): Promise<WorkRecordChecksOutput> {
  const parsed = parseShortcode(id);
  if (!parsed)
    throw createAppError(
      "INVALID_INPUT",
      "Record checks require a valid Cubby shortcode.",
    );
  const work = await readRecordWorkQueue(db, {
    id: parsed.shortcode,
    memberPartyId,
    memberOnly: true,
  });
  return projectMemberRecordChecks(parsed.type, parsed.shortcode, work);
}
