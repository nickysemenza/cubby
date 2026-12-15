import type { BrowserLiveState } from "@cubby/schemas/browser-repair";
import { parseShortcodeFor, type RunId } from "@cubby/schemas/identifiers";
import { desc, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  browserRepairProposal,
  browserRunScreenshot,
} from "~/server/db/browser-companion-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

/**
 * Overlays live PostgreSQL proposal state (Undo, status transitions) and
 * Run-scoped screenshots onto the agent's cached `BrowserLiveState` snapshot
 * so Cubby web never renders stale outcomes or misses attached screenshots
 * after refresh.
 */
export async function overlayLiveBrowserRepairState(
  db: Database,
  runId: RunId,
  browserState: BrowserLiveState,
): Promise<BrowserLiveState> {
  const q = repositoryQueries(db);
  const [pgProposal, pgScreenshots] = await Promise.all([
    q
      .select({
        id: browserRepairProposal.id,
        piTaskId: browserRepairProposal.piTaskId,
        status: browserRepairProposal.status,
        proposal: browserRepairProposal.proposal,
        approvedActionIds: browserRepairProposal.approvedActionIds,
        applyResult: browserRepairProposal.applyResult,
      })
      .from(browserRepairProposal)
      .where(eq(browserRepairProposal.runId, runId))
      .orderBy(desc(browserRepairProposal.createdAt))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    q
      .select({
        imageShortcode: browserRunScreenshot.imageShortcode,
        pageUrl: browserRunScreenshot.pageUrl,
        title: browserRunScreenshot.title,
        note: browserRunScreenshot.note,
        createdAt: browserRunScreenshot.createdAt,
      })
      .from(browserRunScreenshot)
      .where(eq(browserRunScreenshot.runId, runId))
      .orderBy(desc(browserRunScreenshot.createdAt))
      .limit(20),
  ]);

  const screenshots = pgScreenshots.map((s) => ({
    imageShortcode: parseShortcodeFor("image", s.imageShortcode),
    pageUrl: s.pageUrl,
    title: s.title,
    capturedAt: s.createdAt.toISOString(),
    ...(s.note ? { note: s.note } : {}),
  }));

  let latestProposal = browserState.latestProposal;
  if (
    pgProposal &&
    (!latestProposal || latestProposal.proposalId === pgProposal.id)
  ) {
    latestProposal = {
      proposalId: pgProposal.id,
      taskId: latestProposal?.taskId ?? pgProposal.piTaskId,
      status: pgProposal.status,
      proposal: latestProposal?.proposal ?? pgProposal.proposal,
      approvedActionIds: pgProposal.approvedActionIds ?? null,
      applyResult: pgProposal.applyResult ?? null,
    };
  }

  return {
    ...browserState,
    ...(screenshots.length > 0 ? { screenshots } : {}),
    latestProposal,
  };
}
