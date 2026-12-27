import { runShortcode, type RunId } from "@cubby/schemas/identifiers";
import { REPAIR_CONTEXT_MAX_BYTES } from "@cubby/schemas/purchase-agent-services";
import {
  runPurpose,
  runStatus,
  isExecutedRunPurpose,
} from "@cubby/schemas/run-fields";
import type { SweepFamilyScope } from "@cubby/schemas/run-fields";
import type { SweepStartInput } from "@cubby/schemas/sweep";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { and, eq, isNull } from "drizzle-orm";
import type { z } from "zod";

import { loadMailAttachmentPdfMarkdown } from "~/domains/purchase-import/server/operations/mail-tool";
import {
  previewImportUndo,
  undoImport,
} from "~/domains/purchase-import/server/repo/undo-import";
import { readLiveDuplicateFold } from "~/domains/purchase-money/server/repo/duplicate-fold";
import { previewReceiptNumber } from "~/domains/purchase/server/repo/order-number-correction";
import {
  loadActivePurchaseRepairRun,
  loadRepairRun,
  isOriginAllowedForRun,
} from "~/domains/retailer-capture/server/operations/browser-command-lifecycle";
import {
  loadPurchaseRepairContext,
  readInitialBrowserPage,
  readRepairImages,
  repairImageSources,
  searchRepairProductCandidates,
  loadSavedOrderContext,
  startPurchaseRepairRun,
  startPurchaseInvestigation,
} from "~/domains/retailer-capture/server/operations/browser-repair";
import { fillFromBilling } from "~/domains/retailer-capture/server/operations/fill-from-billing";
import { itemizePurchase } from "~/domains/retailer-capture/server/operations/itemize-purchase";
import { linkProducts } from "~/domains/retailer-capture/server/operations/link-products";
import {
  requestMemberPage,
  readMemberPage,
} from "~/domains/retailer-capture/server/operations/member-browser";
import type { EnterRepair } from "~/domains/retailer-capture/server/operations/repair-target";
import {
  saveOrderPage,
  undoRepairWrite,
} from "~/domains/retailer-capture/server/operations/save-order-page";
import { saveProductCover } from "~/domains/retailer-capture/server/operations/save-product-cover";
import { isUnattended } from "~/domains/retailer-capture/server/policy/unattended-repair";
import { readRepairFindings } from "~/domains/retailer-capture/server/repo/browser-repair-state";
import { readInvestigationTarget } from "~/domains/retailer-capture/server/repo/investigation-target";
import { setRepairWritesSwitch } from "~/domains/retailer-capture/server/repo/itemization-switch";
import { offeredMails } from "~/domains/retailer-capture/server/repo/order-mail";
import { isOrderRepair } from "~/domains/retailer-capture/server/repo/purchase-scope";
import {
  repairReceiptSource,
  readRepairReceipt,
} from "~/domains/retailer-capture/server/repo/repair-receipt";
import { repairShopScope } from "~/domains/retailer-capture/server/repo/repair-shop";
import {
  readRunRepairWrites,
  readUndoableWrites,
} from "~/domains/retailer-capture/server/repo/repair-writes";
import { runContract } from "~/domains/run/run.contract";
import { configuredPublicManualRunner } from "~/domains/run/server/operations/research-pickup-handler";
import { joinActiveManualRun } from "~/domains/run/server/repo/active-manual-run";
import {
  findActivePurchaseAgentGrant,
  PURCHASE_AGENT_OAUTH_CLIENT_ID,
} from "~/domains/run/server/repo/agent-auth";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import {
  startMemberSession,
  completeMemberSessionAssignment,
  readMemberSession,
} from "~/domains/run/server/repo/member-session";
import {
  handBackPublicManualPickup,
  queuePublicManualPickup,
  readPublicManualCase,
} from "~/domains/run/server/repo/research-pickup";
import {
  controlRun,
  loadAgentMcpAuth,
  ownsPrivatePurchaseRepair,
  pauseAuthorizedRuns,
} from "~/domains/run/server/repo/run-control";
import {
  loadRunDetail,
  loadRunLog,
} from "~/domains/run/server/repo/run-detail";
import { readRunRollups } from "~/domains/run/server/repo/run-rollup";
import { readRunSteps } from "~/domains/run/server/repo/run-step";
import {
  listRuns,
  listProductRuns,
  reportRunTargetDeviceWork,
  resolveProductImportTarget,
  resolvePurchaseImportTarget,
} from "~/domains/run/server/repo/run-target";
import { getRunWorkProgress } from "~/domains/run/server/repo/work-progress";
import {
  readLinkedShopOrder,
  searchRepairShop,
} from "~/domains/shop/server/operations/repair-shop";
import {
  linkedShopEvidence,
  repairShopMatches,
} from "~/domains/shop/server/policy/repair-matches";
import { memberRecordStillOwed } from "~/domains/work/server/service/member-record-work";
import { listAiUsageForRun } from "~/server/ai/repo/ai-usage";
import {
  getDb,
  withTransactionDatabase,
  withTransaction,
  databaseForTransaction,
} from "~/server/db/helpers/core";
import { checkPiWriteScope } from "~/server/db/pi-write-context";
import { oauthRefreshToken, run as runTable } from "~/server/db/schema";
import { appErrorFromUnknown, createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  bindWriteContext,
  type AuthenticatedRequestContext,
} from "~/server/http/request-context";
import { isDirectMember } from "~/server/lib/member-actor";
import { readExternalGateForRun } from "~/server/machinery/cron-gate/read-all";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { controlWorkflowRun } from "~/server/workflows/runs/control";
import {
  readRunConversation,
  readRunPurposeSnapshot,
  commitPreparedRunImport,
} from "~/server/workflows/runs/run-purposes";

import { retryRunStep } from "../service/step-run";
import {
  startSweep,
  estimateSweep,
  normalizeFieldTargets,
} from "../service/sweep";
import {
  type InvestigationRun,
  retainInvestigationMail,
  searchInvestigationMail,
} from "./investigation-mail";
import { repairContextPage } from "./repair-context-page";

/** Import runs belong to a household member's ledger party. */
async function memberParty(context: AuthenticatedRequestContext) {
  const party = await context.currentParty();
  if (!party)
    throw new Error("This login is not linked to a member ledger party yet.");
  return party;
}

async function withPrivateRepair<T>(
  context: AuthenticatedRequestContext,
  shortcode: z.output<typeof runShortcode> | undefined,
  read: (
    db: Parameters<typeof loadPurchaseRepairContext>[0],
    id: RunId,
    dispatch: string | null,
    auth: Awaited<ReturnType<typeof loadAgentMcpAuth>>,
  ) => Promise<T>,
  lock: true | "no key update" = true,
) {
  const actor = context.actorContext;
  const delegated = actor.agentId?.startsWith("pi:");
  if (
    delegated
      ? shortcode || !actor.runId || !actor.generation
      : !shortcode ||
        !isDirectMember(actor) ||
        (actor.channel !== "web" && actor.channel !== "mcp")
  ) {
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Supply your private repair Run shortcode. Delegated reads use only their current Run.",
    );
  }
  const runId = delegated
    ? actor.runId!
    : await resolveOrThrow(context.db, "run", shortcode!);
  const generation = delegated ? actor.generation : undefined;
  return withTransactionDatabase(context.db, async (tx) => {
    const auth = await loadAgentMcpAuth(tx, runId, lock);
    if (
      auth.deletedAt ||
      auth.retiredAt ||
      !ownsPrivatePurchaseRepair(auth, context.actorContext.userId) ||
      (generation &&
        (auth.status !== "running" ||
          auth.dispatchEventId !== generation ||
          !auth.grantId)) ||
      // A member may still look at a Run that has to stop. Its agent may not.
      (delegated &&
        (isUnattended(auth) || auth.savedPage) &&
        !(await loadActivePurchaseRepairRun(tx, runId)))
    )
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "The private repair Run's authorization is no longer current.",
      );
    return read(
      tx,
      runId,
      auth.status === "running" && auth.grantId ? auth.dispatchEventId : null,
      auth,
    );
  });
}

function withInvestigation<T>(
  context: AuthenticatedRequestContext,
  repair: boolean,
  work: (
    tx: AuthenticatedRequestContext["db"],
    run: InvestigationRun,
  ) => Promise<T>,
) {
  return withPrivateRepair(
    context,
    undefined,
    async (tx, id, generation, auth) => {
      const loaded = generation && (await loadRepairRun(tx, id));
      const input = loaded && loaded.input;
      if (
        !generation ||
        !auth.grantId ||
        !loaded ||
        !input ||
        auth.trigger !== "manual" ||
        !("investigation" in input) ||
        !input.investigation ||
        (repair && input.mode !== "repair")
      )
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "This call requires your current Pi investigation and its authorized mode.",
        );
      const scope = await readInvestigationTarget(
        tx,
        loaded.member,
        input.investigation.target,
        "purchaseShortcode" in input ? input.purchaseShortcode : undefined,
      );
      return work(tx, {
        id,
        generation,
        grantId: auth.grantId,
        member: loaded.member,
        scope,
        wasUnlinked: input.targetKind === "investigation",
      });
    },
    "no key update",
  );
}

/**
 * How a direct repair write enters its Run. The write opens its own
 * transactions: the money lock comes before the Run row, as in every
 * delegated write, and a model may read a page between two of them.
 */
const enterRepair =
  (
    context: AuthenticatedRequestContext,
    shortcode: z.output<typeof runShortcode> | undefined,
  ): EnterRepair =>
  (db, work) =>
    withPrivateRepair(
      bindWriteContext(context, db),
      shortcode,
      async (tx, runId, generation) => {
        await checkPiWriteScope(tx);
        return work(tx, { runId, generation });
      },
      "no key update",
    );

/** Store the public selection. The Run resolves it in bounded pages. */
function sweepScopes(input: SweepStartInput): SweepFamilyScope[] {
  if (
    new Set(input.families.map(({ family }) => family)).size !==
    input.families.length
  )
    throw new Error("Select each Sweep family once");
  return input.families.map((entry) => {
    if (entry.family === "field")
      return {
        family: entry.family,
        scope: entry.targets?.length
          ? { targets: normalizeFieldTargets(entry.targets) }
          : {},
      };
    const records = new Map(
      entry.records.map((record) => {
        if (parseShortcode(record.id)?.type !== record.entity)
          throw new Error(
            `Record ${record.id} does not belong to ${record.entity}`,
          );
        return [record.id, record];
      }),
    );
    return { family: entry.family, scope: { records: [...records.values()] } };
  });
}

async function controlRunOperation(
  context: AuthenticatedRequestContext,
  { runId, ...input }: z.infer<typeof runContract.ops.control.input>,
): Promise<z.input<typeof runContract.ops.control.output>> {
  await memberParty(context);
  if (input.action !== "cancel") requireMemberControl(context.actorContext);
  const [target] = await getDb(context.db)
    .select({ id: runTable.id, purpose: runTable.purpose })
    .from(runTable)
    .where(eq(runTable.shortcode, runShortcode.parse(runId)))
    .limit(1);
  if (
    context.actorContext.agentId?.startsWith("pi:") &&
    target?.id !== context.actorContext.runId
  )
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "The Pi can cancel only its own Run.",
    );
  if (target?.purpose === "mail_search")
    throw new Error(
      "Historical vendor-search Runs cannot execute again; start current research instead.",
    );
  // A Workflow executes these Runs: cancel and retry act on its instance.
  if (
    target &&
    isExecutedRunPurpose(target.purpose) &&
    input.action !== "wake_now" &&
    input.action !== "retry_failed_slice"
  ) {
    await controlWorkflowRun(
      context.db,
      context.actorContext,
      { runPublicId: runId, ...input },
      target.purpose,
    );
    return { run: await loadRunDetail(context.db, runId), successor: null };
  }
  const control = await controlRun(context.db, context.actorContext, {
    runPublicId: runId,
    ...input,
  });
  return {
    run: await loadRunDetail(context.db, runId),
    successor:
      "successorRunPublicId" in control && control.successorRunPublicId
        ? {
            publicId: control.successorRunPublicId,
            status: control.successorStatus,
            created: control.created,
          }
        : null,
  };
}

export const runHandlers = implementOperationDomain(runContract, {
  memberSessionStart: async (context, input) => {
    await memberParty(context);
    return startMemberSession(context.db, context.actorContext, input.records);
  },
  memberSessionComplete: async (context, input) => {
    const party = await memberParty(context);
    return completeMemberSessionAssignment(
      context.db,
      context.actorContext,
      input.run,
      input.record,
      (db, id) =>
        memberRecordStillOwed(db, {
          actor: context.actorContext,
          id,
          memberPartyId: party.id,
        }),
    );
  },
  memberSessionRead: (context, input) =>
    readMemberSession(context.db, context.actorContext, input.run),
  transcript: async (context, input) => {
    const party = await memberParty(context);
    const conversation = await readRunConversation(context, input.runId, party);
    if (!conversation)
      return runContract.ops.transcript.output.parse({
        status: "absent",
        messages: [],
        settlements: [],
        nextCursor: null,
      });
    const end = input.cursor + input.limit;
    return {
      status: conversation.status,
      messages: conversation.messages.slice(input.cursor, end),
      settlements: conversation.settlements.slice(input.cursor, end),
      nextCursor:
        end <
        Math.max(conversation.messages.length, conversation.settlements.length)
          ? end
          : null,
    };
  },
  queueManual: async (context, { product, identity }) => {
    const runner = configuredPublicManualRunner();
    const runId =
      runner && isDirectMember(context.actorContext)
        ? await queuePublicManualPickup(
            context.db,
            context.actorContext,
            runner,
            product,
            identity,
          )
        : null;
    if (!runId)
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "Manual pickup requires a direct member session, current runner permission and a confirmed product with an open manual gap.",
      );
    return { runId };
  },
  handBackManual: async (context, { runId }) => {
    const actor = context.actorContext;
    if (
      !isDirectMember(actor) ||
      (actor.channel !== "web" && actor.channel !== "mcp") ||
      !(await handBackPublicManualPickup(context.db, actor.userId, runId))
    )
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "Only the owner can continue a pending manual search.",
      );
    return { runId };
  },
  startRepair: async (context, input) => {
    requireMemberControl(context.actorContext);
    const party = await memberParty(context);
    const result = await startPurchaseRepairRun(
      context.db,
      { userId: context.actorContext.userId, name: party.name, email: null },
      party,
      input,
    );
    return { runId: result.runShortcode, created: result.created };
  },
  startInvestigation: async (context, input) => {
    const actor = context.actorContext;
    if (
      !isDirectMember(actor) ||
      (actor.channel !== "web" && actor.channel !== "mcp")
    )
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "Start an investigation from the member's session.",
      );
    const party = await memberParty(context);
    const result = await startPurchaseInvestigation(
      context.db,
      { userId: actor.userId, name: party.name, email: null },
      party,
      input,
    );
    return { runId: result.runShortcode, created: result.created };
  },
  browser: async (context, input) => {
    requireMemberControl(context.actorContext);
    return withPrivateRepair(
      context,
      input.runId,
      (tx, id, dispatch) => requestMemberPage(tx, id, dispatch, input),
      "no key update",
    );
  },
  browserPage: async (context, input) => {
    requireMemberControl(context.actorContext);
    return withPrivateRepair(context, input.runId, (tx, id, dispatch, auth) =>
      readMemberPage(
        tx,
        id,
        isUnattended(auth) ? auth.dispatchEventId : dispatch,
        input.pageRef,
      ),
    );
  },
  itemizePurchase: async (context, { runId, ...request }) =>
    itemizePurchase(
      context.db,
      { ...context.actorContext, writeSource: "pi_repair" },
      enterRepair(context, runId),
      request,
      { readPdf: (pdf) => loadMailAttachmentPdfMarkdown(context.db, pdf) },
    ),
  fillFromBilling: async (context, { runId, ...request }) =>
    fillFromBilling(
      context.db,
      { ...context.actorContext, writeSource: "pi_repair" },
      enterRepair(context, runId),
      request,
    ),
  saveOrderPage: async (context, { runId, ...request }) =>
    saveOrderPage(
      context.db,
      { ...context.actorContext, writeSource: "pi_repair" },
      enterRepair(context, runId),
      request,
    ),
  linkProducts: async (context, { runId, ...request }) =>
    linkProducts(
      context.db,
      { ...context.actorContext, writeSource: "pi_repair" },
      enterRepair(context, runId),
      request,
    ),
  saveProductCover: async (context, { runId, ...request }) =>
    saveProductCover(
      context.db,
      { ...context.actorContext, writeSource: "pi_repair" },
      enterRepair(context, runId),
      request,
    ),
  undoRepairWrite: async (context, input) => {
    requireMemberControl(context.actorContext);
    const party = await memberParty(context);
    const { replayed } = await undoRepairWrite(
      context.db,
      { ...context.actorContext, writeSource: "repair_undo" },
      party.id,
      input,
    );
    return { ...input, replayed };
  },
  setRepairWrites: async (context, input) => {
    requireMemberControl(context.actorContext);
    const { id } = await memberParty(context);
    return setRepairWritesSwitch(context.db, input, id);
  },
  repairImage: async (context, { runId, stagedMediaKeys }) =>
    readRepairImages(() =>
      withPrivateRepair(context, runId, (tx, id, dispatch) =>
        repairImageSources(tx, id, dispatch, stagedMediaKeys),
      ),
    ),
  repairShop: async (context, { runId }) => {
    const scope = () =>
      withPrivateRepair(context, runId, async (tx, id, dispatch) => {
        const active = dispatch && (await loadRepairRun(tx, id));
        if (!dispatch || !active || !isOrderRepair(active.input))
          throw createAppError(
            "RUN_CONTROL_REFUSED",
            "An active private order repair is required.",
          );
        return repairShopScope(
          tx,
          active.member,
          active.input,
          id,
          dispatch,
          (host) => isOriginAllowedForRun(host, active.input.allowedOrigins),
        );
      });
    const initial = await scope();
    if (!initial) return { status: "no_scope" as const, orders: [] };
    // Release the Run lock during the provider request. Match against fresh evidence.
    const result = initial.direct
      ? await readLinkedShopOrder(initial.partyId, initial.direct.id)
      : await searchRepairShop(initial.partyId, initial.query);
    const current = await scope();
    if (
      !current ||
      current.partyId !== initial.partyId ||
      current.dispatch !== initial.dispatch ||
      current.query !== initial.query ||
      current.direct?.id !== initial.direct?.id ||
      current.direct?.purchaseId !== initial.direct?.purchaseId ||
      current.direct?.orderId !== initial.direct?.orderId
    )
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "The private repair changed during the Shop read.",
      );
    if (!result) return { status: "unavailable" as const, orders: [] };
    if (current.direct) {
      const evidence = linkedShopEvidence(result, current.direct);
      return evidence
        ? { status: "matched" as const, orders: [], linkedOrders: [evidence] }
        : { status: "unavailable" as const, orders: [] };
    }
    const orders = repairShopMatches(result.orders ?? [], current);
    const page = result.pagination;
    const complete =
      page &&
      typeof page === "object" &&
      !Array.isArray(page) &&
      page.has_next_page === false;
    return {
      status: !complete
        ? ("partial" as const)
        : orders.length
          ? ("matched" as const)
          : ("no_match" as const),
      orders,
    };
  },
  repairReceipt: async (context, { runId, ...request }) =>
    readRepairReceipt(
      request,
      (phase) =>
        withPrivateRepair(context, runId, async (tx, id, dispatch) => {
          const active = dispatch && (await loadRepairRun(tx, id));
          if (!dispatch || !active || !isOrderRepair(active.input))
            throw createAppError(
              "RUN_CONTROL_REFUSED",
              "An active private order repair is required.",
            );
          return {
            dispatch,
            ...(await repairReceiptSource(
              tx,
              active.member,
              active.input,
              request,
              id,
              dispatch,
              phase,
              (purchaseId) => offeredMails(tx, active, purchaseId),
            )),
          };
        }),
      (pdf) => loadMailAttachmentPdfMarkdown(context.db, pdf),
    ),
  investigationMailSearch: async (context, input) => {
    const run = await withInvestigation(
      context,
      false,
      async (_tx, run) => run,
    );
    return searchInvestigationMail(
      { db: context.db, userId: run.member.userId },
      run,
      input,
      (write) => withInvestigation(context, false, write),
    );
  },
  investigationMailAcquire: async (
    context,
    { candidate, statusOnly, importOrder },
  ) => {
    const run = await withInvestigation(context, true, async (_tx, run) => run);
    return retainInvestigationMail(
      context.db,
      run,
      candidate,
      statusOnly === true,
      importOrder === true,
      async (db) => {
        await checkPiWriteScope(db);
        return withInvestigation(
          { ...context, db },
          true,
          async (_tx, current) => current,
        );
      },
    );
  },
  repairProducts: async (context, { runId, items }) =>
    withPrivateRepair(context, runId, (tx, id) =>
      searchRepairProductCandidates(tx, id, { items }),
    ),
  repairContext: async (context, input) => {
    const actor = context.actorContext;
    if (input.purchaseShortcode) {
      if (
        input.runId ||
        input.accountRevision ||
        input.orderNumbers ||
        input.afterPurchase ||
        !isDirectMember(actor) ||
        (actor.channel !== "web" && actor.channel !== "mcp")
      )
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Only a direct member can inspect a saved Purchase without a Run. Supply only its shortcode and optional evidence cursor.",
        );
      const party = await memberParty(context);
      const shortcode = input.purchaseShortcode;
      const result = await withTransaction(context.db, async (tx) => {
        const saved = await loadSavedOrderContext(
          databaseForTransaction(tx),
          { userId: actor.userId, ledgerPartyId: party.id },
          { shortcode },
        );
        if (
          !saved.purchase?.vendorAccountShortcode ||
          saved.purchase.orderId !== null
        )
          return saved;
        const receiptNumber = await previewReceiptNumber(tx, shortcode, actor);
        return receiptNumber ? { ...saved, receiptNumber } : saved;
      });
      return repairContextPage(result, input.evidenceCursor);
    }
    return withPrivateRepair(
      context,
      input.runId,
      async (tx, id, generation, auth) => {
        const preloadGeneration =
          (input.includeInitialPage || auth.savedPage) &&
          actor.agentId?.startsWith("pi:") &&
          !input.accountRevision &&
          !input.orderNumbers &&
          !input.afterPurchase &&
          !input.evidenceCursor
            ? generation
            : undefined;
        const result = await loadPurchaseRepairContext(
          tx,
          id,
          input,
          preloadGeneration,
        );
        const page = await repairContextPage(
          result,
          input.evidenceCursor,
          input.afterPurchase,
          input.scriptPage && generation && actor.agentId?.startsWith("pi:")
            ? "script"
            : "direct",
        );
        if (!preloadGeneration || !result.initialUrl) return page;
        const initialPage = await readInitialBrowserPage(
          tx,
          id,
          preloadGeneration,
          result.initialUrl,
          auth.savedPage,
        );
        if (!initialPage) return page;
        // The optional seed must never displace the saved evidence or change its cursor.
        const combined = { ...page, initialPage };
        return new TextEncoder().encode(JSON.stringify(combined)).byteLength <=
          REPAIR_CONTEXT_MAX_BYTES
          ? combined
          : page;
      },
    );
  },
  workSnapshot: async (context, input) => {
    const party = await context.currentParty();
    const { mailDiscovery, mailReclassification } =
      await readRunPurposeSnapshot(
        context.db,
        input.runId,
        party ? { userId: context.auth.userId, ledgerPartyId: party.id } : null,
        { cursor: input.emailCursor, limit: input.emailLimit },
      );
    const run = await loadRunDetail(context.db, input.runId);
    const runId = await resolveOrThrow(context.db, "run", input.runId);
    const workProgress = await getRunWorkProgress(context.db, input.runId);
    const steps = await readRunSteps(context.db, runId);
    const [rollup] = await readRunRollups(context.db, [runId]);
    if (!workProgress) throw new Error("Run progress was not found");
    return {
      runId: input.runId,
      purpose: runPurpose.parse(run.purpose),
      status: runStatus.parse(run.status),
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      retirementReason: run.retirementReason,
      coordinatorModel: run.coordinatorModel,
      agentModelMs: run.agentModelMs,
      ordersSeen: run.ordersSeen,
      imported: run.imported,
      updated: run.updated,
      skipped: run.skipped,
      reportedWork: run.reportedWork,
      targetsTotal: run.targets.length,
      targetsCompleted: run.targets.filter(
        (target) => target.state === "completed" || target.state === "skipped",
      ).length,
      workProgress,
      waitingOn: rollup?.waitingOn ?? null,
      targets: run.targets.map((target) => ({
        targetType: target.targetType,
        targetShortcode: target.targetShortcode,
        targetName: target.targetName,
        state: target.state,
        outcome: target.outcome,
        warning: target.warning,
        category: target.category ?? null,
        completedAt: target.completedAt,
      })),
      progress: run.progress,
      operations: run.operations,
      stepFailures: steps
        .filter((step) => step.failed > 0)
        .map((step) => ({
          key: step.key,
          label: step.label,
          failed: step.failed,
          errors: step.errors ?? [],
        })),
      mailDiscovery,
      mailReclassification,
      repair:
        party && run.purpose === "purchase_repair"
          ? await readRepairFindings(context.db, runId, {
              userId: context.auth.userId,
              ledgerPartyId: party.id,
            })
          : undefined,
      repairWrites:
        party && run.purpose === "purchase_repair"
          ? await readRunRepairWrites(context.db, runId, context.auth.userId)
          : undefined,
      publicManual:
        party && run.purpose === "background"
          ? await readPublicManualCase(context.db, context.auth.userId, runId)
          : undefined,
    };
  },
  history: async (context, input) => {
    const party = await memberParty(context);
    const purchaseId = input.purchaseId
      ? await resolvePurchaseImportTarget(context.db, input.purchaseId)
      : undefined;
    if (purchaseId === null) throw new Error("Purchase was not found");
    const productId = input.productId
      ? await resolveProductImportTarget(context.db, input.productId)
      : undefined;
    if (productId === null) throw new Error("Product was not found");
    const runs = productId
      ? await listProductRuns(context.db, party.id, productId)
      : await listRuns(context.db, party.id, purchaseId);
    return {
      runs: runs.map((run) => ({
        ...run,
        purpose: runPurpose.parse(run.purpose),
        startedAt: run.startedAt.toISOString(),
        endedAt: run.endedAt?.toISOString() ?? null,
      })),
    };
  },
  work: async (context, input) => {
    await memberParty(context);
    return loadRunDetail(
      context.db,
      input.runId,
      undefined,
      (run) => readExternalGateForRun(context.db, run),
      context.auth.userId,
    );
  },
  importUndoPreview: async ({ db, ...context }, { purchaseId }) => {
    const { id } = await memberParty({ db, ...context });
    const [receiptImport, repairWrites, duplicateFold] = await Promise.all([
      previewImportUndo(db, context.actorContext, id, purchaseId),
      readUndoableWrites(db, id, purchaseId),
      readLiveDuplicateFold(db, purchaseId),
    ]);
    return { receiptImport, repairWrites, duplicateFold };
  },
  undoPrepared: async (context, input) =>
    undoImport(
      context.db,
      context.actorContext,
      (await memberParty(context)).id,
      input,
    ),
  commitPrepared: async (context, { runId, operationId, ...input }) => {
    await memberParty(context);
    return commitPreparedRunImport(context, {
      ...input,
      _runExecution: { run: runId, operationId },
    });
  },
  control: controlRunOperation,
  sweep: async (context, input) => {
    let families: SweepFamilyScope[];
    let party: Awaited<ReturnType<typeof memberParty>>;
    try {
      party = await memberParty(context);
      if (!context.actorContext.runId)
        requireMemberControl(context.actorContext);
      families = sweepScopes(input);
    } catch (error) {
      if (appErrorFromUnknown(error)?.reason === "DATABASE_CONNECTION_TIMEOUT")
        throw createAppError(
          "DATABASE_CONNECTION_TIMEOUT",
          "No Sweep was created. Retry this request with the same operation ID.",
          error,
        );
      throw error;
    }
    return withTransactionDatabase(context.db, async (database) => {
      if (!context.actorContext.runId) {
        const active = await joinActiveManualRun(
          getDb(database),
          { userId: context.actorContext.userId, ledgerPartyId: party.id },
          { kind: "sweep", families },
        );
        if (active) return { runId: active.runShortcode };
      }
      const runId = await startSweep(database, context.actorContext, {
        trigger: context.actorContext.runId ? "scheduled" : "manual",
        parentRunId: context.actorContext.runId ?? undefined,
        families,
      });
      const [row] = await getDb(database)
        .select({ shortcode: runTable.shortcode })
        .from(runTable)
        .where(eq(runTable.id, runId));
      return { runId: runShortcode.parse(row?.shortcode) };
    });
  },
  sweepEstimate: async (context, input) => {
    await memberParty(context);
    return {
      families: await estimateSweep(context, sweepScopes(input)),
    };
  },
  retryStep: async (context, { runId, stepKey }) => {
    requireMemberControl(context.actorContext);
    await memberParty(context);
    const [target] = await getDb(context.db)
      .select({ id: runTable.id })
      .from(runTable)
      .where(eq(runTable.shortcode, runShortcode.parse(runId)))
      .limit(1);
    if (!target) throw new Error(`Run ${runId} was not found`);
    await retryRunStep(context.db, target.id, stepKey);
    return { run: await loadRunDetail(context.db, runId) };
  },
  lifecycle: (context, { controlAction, ...input }) =>
    controlRunOperation(context, { ...input, action: controlAction }),
  logs: async (context, input) => {
    await memberParty(context);
    return loadRunLog(context.db, input.runId);
  },
  agentConnection: async (context) => {
    const grant = await findActivePurchaseAgentGrant(
      context.db,
      context.auth.userId,
    );
    return { authorized: grant !== null };
  },
  disconnectAgent: async (context) => {
    await getDb(context.db)
      .update(oauthRefreshToken)
      .set({ revoked: new Date() })
      .where(
        and(
          eq(oauthRefreshToken.clientId, PURCHASE_AGENT_OAUTH_CLIENT_ID),
          eq(oauthRefreshToken.userId, context.auth.userId),
          isNull(oauthRefreshToken.revoked),
        ),
      );
    await pauseAuthorizedRuns(context.db, context.auth.userId);
    return { authorized: false };
  },
  aiUsage: async (context, input) =>
    listAiUsageForRun(
      context.db,
      await resolveOrThrow(context.db, "run", input.runId),
      {
        cursor: input.cursor,
        limit: input.limit,
        includeTimeline: input.includeTimeline,
      },
    ),
  reportDeviceWork: async (context, input) => {
    await memberParty(context);
    return reportRunTargetDeviceWork(context.db, {
      run: input.run,
      image: input.image,
      state: input.state,
      error: input.error,
    });
  },
});
