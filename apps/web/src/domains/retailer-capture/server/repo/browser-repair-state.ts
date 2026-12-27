import {
  browserCaptureMs,
  browserPageReference,
  browserRepairProposalPayload,
  purchaseRepairRunInput,
  repairWritesLabel,
  type BrowserLiveState,
  type BrowserRepairProposalPayload,
} from "@cubby/schemas/browser-repair";
import { purchaseId, type RunId } from "@cubby/schemas/identifiers";
import { runPurpose } from "@cubby/schemas/run-fields";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserMediaReservation,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { image as imageTable, run, runOperation } from "~/server/db/schema";

import { browserDisplayLabel, isMemberCommand } from "../policy/browser-policy";
import type { CaptureMember } from "./grants";
import { currentRepairTarget } from "./purchase-scope";
import { readRunAsks } from "./repair-ask";
import { completedObservations } from "./repair-receipt";
import { waitingForChromeFor } from "./repair-retry";
import { readRunRepairWrites } from "./repair-writes";
import { checkImportOffers } from "./unassigned-orders";

/**
 * Overlays live PostgreSQL proposal state (Undo, status transitions) and live
 * staged-image preview availability onto the agent's cached `BrowserLiveState`
 * snapshot so Cubby web never renders stale outcomes or broken released
 * thumbnails after refresh.
 */
export async function overlayLiveBrowserRepairState(
  db: Database,
  runId: RunId,
  browserState: BrowserLiveState,
): Promise<BrowserLiveState> {
  const q = repositoryQueries(db);
  const stagedKeys = Object.keys(browserState.stagedImages ?? {});
  const [left, commands, pgProposal, liveImageRows] = await Promise.all([
    Promise.all([readRunRepairWrites(db, runId), readRunAsks(db, runId)]),
    q
      .select({
        browser: {
          id: browserCompanionGrant.id,
          deviceLabel: browserCompanionGrant.deviceLabel,
        },
        kind: browserAgentCommand.kind,
        status: browserAgentCommand.status,
        id: browserAgentCommand.id,
        host: browserAgentCommand.expectedHost,
        task: browserAgentCommand.piTaskId,
        createdAt: browserAgentCommand.createdAt,
        completedAt: browserAgentCommand.completedAt,
        phases: sql<unknown>`${browserAgentCommand.observation}->'captureMs'`,
        pickup: sql<unknown>`${browserAgentCommand.observation}->'pickupMs'`,
      })
      .from(browserAgentCommand)
      .leftJoin(
        browserCompanionGrant,
        and(
          eq(browserCompanionGrant.id, browserAgentCommand.targetGrantId),
          eq(browserCompanionGrant.userId, browserAgentCommand.userId),
          eq(
            browserCompanionGrant.ledgerPartyId,
            browserAgentCommand.ledgerPartyId,
          ),
        ),
      )
      .where(eq(browserAgentCommand.runId, runId))
      .orderBy(
        desc(browserAgentCommand.createdAt),
        desc(browserAgentCommand.id),
      ),
    q
      .select({
        id: browserRepairProposal.id,
        piTaskId: browserRepairProposal.piTaskId,
        generation: browserRepairProposal.generation,
        status: browserRepairProposal.status,
        proposal: browserRepairProposal.proposal,
        approvedActionIds: browserRepairProposal.approvedActionIds,
        applyResult: browserRepairProposal.applyResult,
      })
      .from(browserRepairProposal)
      .where(eq(browserRepairProposal.runId, runId))
      .orderBy(
        desc(browserRepairProposal.createdAt),
        desc(browserRepairProposal.id),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null),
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

  let latestProposal = browserState.latestProposal;
  if (pgProposal) {
    const proposal = await reviewedProposal(
      db,
      runId,
      pgProposal.generation,
      pgProposal.proposal,
    );
    latestProposal = {
      proposalId: pgProposal.id,
      taskId: pgProposal.piTaskId,
      status: pgProposal.status,
      proposal,
      approvedActionIds: pgProposal.approvedActionIds ?? null,
      applyResult: pgProposal.applyResult ?? null,
    };
  }

  const { stagedImages: _staleStagedImages, ...restState } = browserState;
  const [repairWrites, repairAsked] = left;
  const changed = repairWritesLabel(repairWrites, repairAsked.length);
  return {
    ...restState,
    ...(repairWrites.length > 0 && { repairWrites }),
    ...(repairAsked.length > 0 && { repairAsked }),
    // The proposal that ends the Run holds what is left, not what was done.
    ...(changed &&
      restState.stage === "completed" &&
      latestProposal?.status === "findings_only" && {
        stageLabel: changed,
      }),
    browserCommands: await Promise.all(
      commands.map(
        async ({
          id,
          task,
          browser,
          createdAt,
          completedAt,
          pickup,
          phases,
          ...command
        }) => {
          const elapsedMs =
            completedAt && completedAt >= createdAt && task !== "seed"
              ? completedAt.getTime() - createdAt.getTime()
              : undefined;
          const capture = browserCaptureMs.safeParse(phases);
          const pickupMs =
            elapsedMs !== undefined &&
            typeof pickup === "number" &&
            Number.isSafeInteger(pickup) &&
            pickup >= 0 &&
            pickup <= elapsedMs
              ? pickup
              : undefined;
          return {
            pageRef: await browserPageReference(id),
            deviceLabel: browser ? await browserDisplayLabel(browser) : null,
            ...command,
            ...(elapsedMs !== undefined ? { elapsedMs } : {}),
            ...(elapsedMs !== undefined &&
              capture.success && { captureMs: capture.data }),
            ...(pickupMs !== undefined ? { pickupMs } : {}),
            source:
              task === "seed"
                ? "Capture"
                : isMemberCommand(task)
                  ? "Member"
                  : ("Pi" as const),
          } as const;
        },
      ),
    ),
    ...(availableStagedImages ? { stagedImages: availableStagedImages } : {}),
    ...(latestProposal !== undefined ? { latestProposal } : {}),
  };
}

// Recheck older offers against the cited generation, including conflicting
// observations. Leave the stored proposal and its hash intact.
export async function reviewedProposal(
  db: Database,
  runId: RunId,
  generation: string,
  proposal: BrowserRepairProposalPayload,
): Promise<BrowserRepairProposalPayload> {
  const [scoped] = await repositoryQueries(db)
    .select({ purchaseId: sql<string | null>`${run.input}->>'purchaseId'` })
    .from(run)
    .where(
      and(
        eq(run.id, runId),
        eq(run.purpose, runPurpose.enum.purchase_repair),
        notDeleted(run),
      ),
    );
  const scopedPurchaseId = purchaseId.safeParse(scoped?.purchaseId);
  if (scopedPurchaseId.success) {
    const [away] = await repositoryQueries(db)
      .select({ reason: sql<string>`waiting.reason` })
      .from(sql`${waitingForChromeFor(scopedPurchaseId.data)} waiting`)
      .where(sql`waiting."lastRun" = ${runId}`);
    if (away) return { ...proposal, summary: away.reason.trim() };
  }
  if (!proposal.findings.some((f) => f.missingOrder && f.sourceUrl))
    return proposal;
  const observations = await completedObservations(db, runId, generation);
  const [owner] = await repositoryQueries(db)
    .select({
      input: run.input,
      userId: run.actorUserId,
      ledgerPartyId: run.ledgerPartyId,
    })
    .from(run)
    .where(
      and(
        eq(run.id, runId),
        eq(run.dispatchEventId, generation),
        eq(run.purpose, "purchase_repair"),
        isNull(run.deletedAt),
        isNull(run.retiredAt),
        currentRepairTarget(),
      ),
    );
  const target = purchaseRepairRunInput.safeParse(owner?.input);
  if (!target.success || !owner?.userId || !owner.ledgerPartyId)
    return {
      ...proposal,
      summary: "Run the investigation again before importing orders.",
      findings: proposal.findings.map(({ missingOrder, ...finding }) =>
        missingOrder ? { ...finding, severity: "warning" as const } : finding,
      ),
    };
  return checkImportOffers(
    db,
    { userId: owner.userId, ledgerPartyId: owner.ledgerPartyId },
    target.data,
    proposal,
    observations,
  );
}

/** A report without a target, as a completed operation of its Run. */
export const RUN_REPORT = "repair_report";
const runReport = z.object({
  generation: z.string(),
  piTaskId: z.string(),
  proposal: browserRepairProposalPayload,
});
export type RunReport = z.input<typeof runReport>;
export const runReportId = (proposalId: string) =>
  `${RUN_REPORT}:${proposalId}`;

/** The last report filed under the Run itself: any, that very one, or one of
 * this dispatch. */
export async function readRunReport(
  db: Database,
  runId: RunId,
  { proposalId, generation }: { proposalId?: string; generation?: string } = {},
) {
  const [row] = await repositoryQueries(db)
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        eq(runOperation.kind, RUN_REPORT),
        proposalId
          ? eq(runOperation.operationId, runReportId(proposalId))
          : undefined,
        generation
          ? sql`${runOperation.result}->>'generation' = ${generation}`
          : undefined,
      ),
    )
    .orderBy(desc(runOperation.completedAt), desc(runOperation.id))
    .limit(1);
  return row ? runReport.parse(row.result) : null;
}

// Snapshot reads need only the current owner's findings. Keep action payloads,
// page URLs, quotes and media in the review surface.
export async function readRepairFindings(
  db: Database,
  runId: RunId,
  member: CaptureMember,
) {
  const [saved] = await repositoryQueries(db)
    .select({
      generation: run.dispatchEventId,
      status: browserRepairProposal.status,
      proposal: browserRepairProposal.proposal,
    })
    .from(run)
    .leftJoin(
      browserRepairProposal,
      and(
        eq(browserRepairProposal.runId, run.id),
        eq(browserRepairProposal.generation, run.dispatchEventId),
        eq(browserRepairProposal.userId, run.actorUserId),
        eq(browserRepairProposal.ledgerPartyId, run.ledgerPartyId),
      ),
    )
    .where(
      and(
        eq(run.id, runId),
        eq(run.purpose, "purchase_repair"),
        eq(run.actorUserId, member.userId),
        eq(run.ledgerPartyId, member.ledgerPartyId),
        isNull(run.deletedAt),
        isNull(run.retiredAt),
        currentRepairTarget(),
      ),
    )
    .orderBy(
      desc(browserRepairProposal.createdAt),
      desc(browserRepairProposal.id),
    )
    .limit(1);
  if (!saved?.generation) return undefined;
  const { generation } = saved;
  const proposal =
    saved.proposal ??
    (await readRunReport(db, runId, { generation }))?.proposal;
  if (!proposal) return undefined;
  const { summary, findings } = await reviewedProposal(
    db,
    runId,
    generation,
    proposal,
  );
  return {
    status: saved.status ?? ("findings_only" as const),
    summary,
    findings: findings.map(({ severity, title, detail }) => ({
      severity,
      title,
      detail,
    })),
  };
}

// Read the retained report on demand. Never carry page bodies on the Run
// event stream, or serialize the claim token and browser grant identifiers.
export async function readCaptureExchange(
  db: Database,
  member: CaptureMember,
  shortcode: typeof run.$inferSelect.shortcode,
  pageRef: string,
) {
  const command = browserAgentCommand;
  const q = repositoryQueries(db);
  const scope = and(
    eq(run.shortcode, shortcode),
    eq(run.purpose, "purchase_repair"),
    eq(run.actorUserId, member.userId),
    eq(run.ledgerPartyId, member.ledgerPartyId),
    isNull(run.deletedAt),
    isNull(run.retiredAt),
    currentRepairTarget(),
    eq(command.userId, member.userId),
    eq(command.ledgerPartyId, member.ledgerPartyId),
  );
  const ids = await q
    .select({ id: command.id })
    .from(run)
    .innerJoin(command, eq(command.runId, run.id))
    .where(scope);
  for (const { id } of ids) {
    if ((await browserPageReference(id)) !== pageRef) continue;
    const [saved] = await q
      .select({
        kind: command.kind,
        url: command.url,
        expectedHost: command.expectedHost,
        sectionHint: command.sectionHint,
        task: command.piTaskId,
        createdAt: command.createdAt,
        completedAt: command.completedAt,
        status: command.status,
        errorCode: command.errorCode,
        errorMessage: command.errorMessage,
        observation: command.observation,
      })
      .from(run)
      .innerJoin(command, eq(command.runId, run.id))
      .where(and(scope, eq(command.id, id)));
    if (!saved) return null;
    const {
      kind,
      url,
      expectedHost,
      sectionHint,
      task,
      createdAt,
      completedAt,
      ...response
    } = saved;
    const seed = task === "seed";
    return {
      pageRef,
      createdAt,
      completedAt,
      seed,
      request: seed
        ? null
        : { id, runShortcode: shortcode, kind, url, expectedHost, sectionHint },
      response:
        response.observation || response.errorCode || response.errorMessage
          ? response
          : null,
    };
  }
  return null;
}
