import { readNeedsYouForRecord } from "~/domains/needs-you/server/repo/read-needs-you";
import {
  readProductResearchActionAvailability,
  requestProductResearchAction,
} from "~/domains/retailer-capture/server/operations/product-capture-research-actions";
import { workQueueContract } from "~/domains/work-queue/work-queue.contract";
import {
  readKernelDiagnostics,
  retryKernelWork,
} from "~/domains/work/server/repo/kernel-diagnostics";
import {
  listStandingRules,
  removeStandingRule,
} from "~/domains/work/server/repo/standing-rules";
import {
  readMemberRecordChecks,
  readMemberWorkCauses,
} from "~/domains/work/server/service/work-queue-read";
import { readWorkResearch } from "~/domains/work/server/service/work-research";
import { readWorkStatus } from "~/domains/work/server/service/work-status";
import { createAppError } from "~/server/errors/app-error";
import { resolveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { isDirectMember } from "~/server/lib/member-actor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const workQueueHandlers = implementOperationDomain(workQueueContract, {
  research: async (context, input) => {
    if (!isDirectMember(context.actorContext))
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Research requires the member’s own session.",
      );
    const member = await context.currentParty();
    if (!member)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Sign in as a household member to read Research.",
      );
    return readWorkResearch(
      context.db,
      { ledgerPartyId: member.id, userId: context.actorContext.userId },
      input,
      readProductResearchActionAvailability,
    );
  },
  researchAction: async (context, input) => {
    if (!isDirectMember(context.actorContext))
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Research actions require the member’s own session.",
      );
    const member = await context.currentParty();
    if (!member)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Sign in as a household member to act on Research.",
      );
    return requestProductResearchAction(
      context.db,
      { ledgerPartyId: member.id, userId: context.actorContext.userId },
      input,
    );
  },
  causes: async (context, input) => {
    const actor = context.actorContext;
    if (!isDirectMember(actor))
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Open checks require the household member's own session.",
      );
    const member = await context.currentParty();
    if (!member)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Sign in as a household member to see open checks.",
      );
    return readMemberWorkCauses(context.db, member.id, input);
  },
  recordChecks: async (context, input) => {
    const actor = context.actorContext;
    // The Member Pi gate rechecks the assignment. Other Run principals
    // must not gain this read through the shared script catalog.
    if (
      !isDirectMember(actor) &&
      !(actor.runId && actor.agentId?.startsWith("member-pi:"))
    )
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Record checks require a member or a selected record in Member Pi.",
      );
    const member = await context.currentParty();
    if (!member)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Sign in as a household member to see open checks.",
      );
    return readMemberRecordChecks(context.db, member.id, input.id);
  },
  standingRules: async (context) => {
    const member = await context.currentParty();
    if (!member)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Standing rules are available to household members.",
      );
    return { rules: await listStandingRules(context.db, member.id) };
  },
  removeStandingRule: async (context, input) => {
    const actor = context.actorContext;
    if (actor.runId || actor.agentId || actor.channel === "system")
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "A household member must remove a standing rule directly.",
      );
    const member = await context.currentParty();
    if (!member)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "A household member must remove a standing rule directly.",
      );
    return {
      removed: await removeStandingRule(context.db, actor, member.id, input),
    };
  },
  diagnostics: (context) =>
    readKernelDiagnostics(context.db, context.actorContext),
  retry: (_context, input) => retryKernelWork(input),
  status: async (context) =>
    readWorkStatus(
      context.db,
      new Date(),
      (await context.currentParty())?.id ?? null,
    ),
  forRecord: async (context, input) => {
    const record = await resolveShortcode(context.db, input.id);
    if (!record) return { items: [] };
    return {
      items: await readNeedsYouForRecord(context.db, {
        entity: record.entity,
        entityId: record.id,
        memberPartyId: (await context.currentParty())?.id ?? null,
      }),
    };
  },
});
