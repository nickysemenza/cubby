import type { BrowserLiveState } from "@cubby/schemas/browser-repair";
import { parseShortcodeFor, type RunId } from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  browserCompanionGrant,
  browserMediaReservation,
  browserRepairProposal,
  browserRunScreenshot,
} from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { image as imageTable } from "~/server/db/schema";

/**
 * Overlays live PostgreSQL proposal state (Undo, status transitions),
 * Run-scoped screenshots, and live staged-image preview availability onto
 * the agent's cached `BrowserLiveState` snapshot so Cubby web never renders
 * stale outcomes, broken released thumbnails, or misses attached screenshots
 * after refresh.
 */
export async function overlayLiveBrowserRepairState(
  db: Database,
  runId: RunId,
  browserState: BrowserLiveState,
): Promise<BrowserLiveState> {
  const q = repositoryQueries(db);
  const stagedKeys = Object.keys(browserState.stagedImages ?? {});
  const [pgProposal, pgScreenshots, liveImageRows] = await Promise.all([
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
    stagedKeys.length > 0
      ? q
          .select({
            id: imageTable.id,
            shortcode: imageTable.shortcode,
            status: imageTable.status,
          })
          .from(imageTable)
          .where(
            and(
              inArray(imageTable.shortcode, stagedKeys),
              notDeleted(imageTable),
            ),
          )
      : Promise.resolve([]),
  ]);

  let availableStagedImages: BrowserLiveState["stagedImages"];
  if (stagedKeys.length > 0 && browserState.stagedImages) {
    const uploadedShortcodes = new Set(
      liveImageRows
        .filter((row) => row.status === "UPLOADED")
        .map((row) => row.shortcode),
    );
    const pendingRows = liveImageRows.filter(
      (row) => row.status !== "UPLOADED",
    );
    const reservedImageIds = new Set<string>();
    if (pendingRows.length > 0) {
      const reservations = await q
        .select({ imageId: browserMediaReservation.imageId })
        .from(browserMediaReservation)
        .innerJoin(
          browserCompanionGrant,
          eq(browserCompanionGrant.id, browserMediaReservation.grantId),
        )
        .where(
          and(
            inArray(
              browserMediaReservation.imageId,
              pendingRows.map((row) => row.id),
            ),
            isNull(browserMediaReservation.consumedAt),
            isNull(browserCompanionGrant.revokedAt),
          ),
        );
      for (const row of reservations) reservedImageIds.add(row.imageId);
    }
    const availableShortcodes = new Set<string>(uploadedShortcodes);
    for (const row of pendingRows) {
      if (reservedImageIds.has(row.id)) availableShortcodes.add(row.shortcode);
    }
    const filtered: NonNullable<BrowserLiveState["stagedImages"]> = {};
    for (const [key, meta] of Object.entries(browserState.stagedImages)) {
      if (availableShortcodes.has(key)) filtered[key] = meta;
    }
    if (Object.keys(filtered).length > 0) {
      availableStagedImages = filtered;
    }
  }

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

  const { stagedImages: _staleStagedImages, ...restState } = browserState;
  return {
    ...restState,
    ...(availableStagedImages ? { stagedImages: availableStagedImages } : {}),
    ...(screenshots.length > 0 ? { screenshots } : {}),
    latestProposal,
  };
}
