import type { ActorContext } from "@cubby/schemas/context";
import type { Entity } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-manifest";
import {
  ENTITY_NOT_FOUND_REASON,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { MachineryCapability } from "@cubby/schemas/kernel/capability";
import type { Machinery } from "@cubby/schemas/kernel/machinery";
import { GROUP_ANSWER_FIELD, groupAnswer } from "@cubby/schemas/kernel/stage";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { machineryContract } from "~/contracts/machinery.contract";
import type { Database } from "~/server/db/database";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import { runBackgroundWorkNow } from "~/server/domains/work/repo/background-work-control";
/**
 * The machinery read and the decisions it offers (ADR 0029 section 10). An
 * entity without a machinery capability reads null, so its clients keep the
 * state badge; a decision is accepted only when the record's current read
 * offers it or when it addresses a field of the record itself.
 */
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import { memberNeedsYouAdditional } from "~/server/domains/work/service/member-holds";
import { readRecordGaps } from "~/server/domains/work/service/record-gaps";
import {
  readMemberAgentEmailRecords,
  readMemberWorkRecords,
} from "~/server/domains/work/service/work-queue-read";
import { createAppError } from "~/server/errors/app-error";
import { authoredFieldWriter } from "~/server/generic/machinery/repo/field-decisions";
import { buildCrudServices } from "~/server/http/request-context";
import { ASK_BATCH_FIELD } from "~/server/kernel/ask-gap";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

const shortcodeEntity = z.enum(shortcodeEntities);

type DecideInput = z.output<typeof machineryContract.ops.decide.input>;

/** The entity's declared capability, or null when it has none. */
export async function machineryCapabilityOf(
  entity: string,
): Promise<MachineryCapability | null> {
  return (await import("~/server/kernel/api")).machineryCapability(entity);
}

async function recordOf(db: Database, entity: Entity, code: string) {
  const { resolveForRead } = await import("~/server/kernel/api");
  const resolved = await resolveForRead(db, code);
  if (!resolved || resolved.entity !== entity) {
    const shortcode = shortcodeEntity.safeParse(entity);
    throw createAppError(
      shortcode.success
        ? ENTITY_NOT_FOUND_REASON[shortcode.data]
        : "MACHINERY_DECISION_NOT_OFFERED",
      `${entity} not found: ${code}`,
    );
  }
  return resolved;
}

async function readMachinery(
  db: Database,
  viewer: ActorContext,
  input: { entity: Entity; id: string; field?: string },
): Promise<Machinery | null> {
  if (!(await machineryCapabilityOf(input.entity))) return null;
  const record = await recordOf(db, input.entity, input.id);
  const { machinery } = await import("~/server/kernel/api");
  const read = await machinery(
    db,
    viewer,
    { entity: input.entity, id: record.id },
    input.field ? { field: input.field } : undefined,
  );
  return read.scopes.length ? read : null;
}

/** A decision the record's read offers, or a field decision on the record. */
function admitted(
  read: Machinery,
  subject: string,
  decision: DecideInput["decisions"][number],
  pi: boolean,
) {
  const target = decision.subject ?? subject;
  if (pi && target !== subject) return false;
  if (!pi && target === subject && decision.channel !== "identity") return true;
  return read.gaps.items.some(
    (gap) =>
      (!pi || gap.actor === "agent") &&
      gap.actions.some(
        (action) =>
          action.channel === decision.channel &&
          action.kind === decision.kind &&
          action.subject === target &&
          action.field === (decision.field ?? null) &&
          isEqual(action.value ?? null, decision.value ?? null),
      ),
  );
}

/** Recheck the exact batch membership and price before recording its one answer. */
async function decideAskBatch(
  db: Database,
  viewer: ActorContext,
  memberPartyId: string | null,
  input: DecideInput,
) {
  requireMemberControl(viewer);
  const kernel = await import("~/server/kernel/api");
  const [selected] = input.decisions;
  if (
    !memberPartyId ||
    viewer.runId ||
    input.decisions.length !== 1 ||
    !selected ||
    !input.basis
  )
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "A member must answer the displayed retry batch.",
    );
  const basis = input.basis;
  return kernel.householdWrite(db, async (tx) => {
    const batches = await kernel.askRetryBatches(tx, memberPartyId);
    const batch = batches.find(
      ({ item }) =>
        item.entity === input.entity &&
        item.shortcode === input.id &&
        item.firstGap === basis.input &&
        item.since === basis.since &&
        isEqual(item.actions, basis.actions),
    );
    const answer = batch?.item.actions.find(
      (action) =>
        action.subject === selected.subject &&
        action.channel === selected.channel &&
        action.kind === selected.kind &&
        action.field === selected.field &&
        action.value === selected.value,
    );
    if (!batch || !answer)
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "The retry batch or its price changed. Refresh it before answering.",
      );
    const decisions = await kernel.decide(
      tx,
      viewer,
      batch.inputHashes.map((hash) => ({
        channel: answer.channel,
        kind: answer.kind,
        subject: kernel.askSubject(hash),
        field: kernel.ASK_OUTCOME_FIELD,
        value: answer.value ?? null,
      })),
      { paidAskBatchAuthorized: true },
    );
    return { decisions };
  });
}

async function decideForRecord(
  db: Database,
  viewer: ActorContext,
  input: DecideInput,
  memberPartyId?: Parameters<typeof readMemberWorkRecords>[1],
) {
  const group = input.decisions.filter(
    (decision) => decision.field === GROUP_ANSWER_FIELD,
  );
  if (group.length) {
    requireMemberControl(viewer);
    if (input.entity === "email" && (!memberPartyId || viewer.runId))
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "A household member must answer this purchaser group.",
      );
    const selected = group[0];
    if (
      input.decisions.length !== 1 ||
      !selected?.subject ||
      selected.channel !== "assignment" ||
      selected.kind !== "set"
    )
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "Choose one displayed group answer.",
      );
    const answer = groupAnswer.parse(selected.value);
    const { householdWrite, needsYou } = await import("~/server/kernel/api");
    await householdWrite(db, async (tx) => {
      const [record, page] = await Promise.all([
        readMachinery(tx, viewer, input),
        needsYou(tx, {
          cluster: answer.groupKey,
          selected: [{ entity: input.entity, shortcode: input.id }],
          limit: 1,
          memberPartyId,
          additional:
            input.entity === "email" && memberPartyId
              ? await memberNeedsYouAdditional(
                  tx,
                  memberPartyId,
                  (row) => row.entity === "email" && row.id === input.id,
                )
              : [],
        }),
      ]);
      const offered = page.items
        .flatMap((item) => item.actions)
        .concat(record?.gaps.items.flatMap((gap) => gap.actions) ?? []);
      if (
        !offered.some(
          (action) =>
            action.field === GROUP_ANSWER_FIELD &&
            action.subject === selected.subject &&
            isEqual(action.value, answer),
        )
      )
        throw createAppError(
          "MACHINERY_DECISION_NOT_OFFERED",
          "The question changed. Refresh it before answering.",
        );
      const { writeStandingAnswer } =
        await import("~/server/domains/work/repo/group-answers");
      await writeStandingAnswer(tx, viewer, selected.subject!, answer);
    });
    return { decisions: [], notice: "Group answer saved." };
  }
  if (!(await machineryCapabilityOf(input.entity)))
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      `${input.entity} records have no machinery to decide on`,
    );
  const { decide, machinery, recordSubject, householdWrite } =
    await import("~/server/kernel/api");
  const record = await recordOf(db, input.entity, input.id);
  const subject = recordSubject(input.entity, record.id);
  const read = await machinery(db, viewer, {
    entity: input.entity,
    id: record.id,
  });
  for (const decision of input.decisions)
    if (
      !read ||
      !admitted(read, subject, decision, !!viewer.agentId?.startsWith("pi:"))
    )
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        `${decision.channel} ${decision.kind} is not offered for ${input.id}`,
      );
  // A Member hold's offered approval applies its proposal, as approveDrift does.
  const approval = input.decisions.find(
    (decision) =>
      decision.field === "approval" && decision.subject?.startsWith("drift:"),
  );
  if (approval && input.decisions.length === 1) {
    if (input.basis)
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "Approve the current proposal from its record.",
      );
    const scope = /^drift:([^:]+):(.+)$/u.exec(approval.subject ?? "");
    const proposal = z
      .object({ proposalHash: z.string() })
      .parse(approval.value);
    if (!scope?.[1] || !scope[2])
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "Refresh the proposal before approving.",
      );
    const { approveDrift } = await import("~/server/kernel/api");
    const outcome = await approveDrift(
      db,
      viewer,
      { kind: scope[1], key: scope[2] },
      proposal.proposalHash,
    );
    return {
      decisions: [],
      ...(outcome === "stale" && {
        notice: "The proposal changed. Check the current difference.",
      }),
      ...(outcome === "missing" && { notice: "There is no current proposal." }),
      ...(outcome === "busy" && {
        notice: "The record is being worked on. Try approval again.",
      }),
    };
  }
  const decisions = await householdWrite(db, async (tx) => {
    if (input.basis) {
      const current = await machinery(tx, viewer, {
        entity: input.entity,
        id: record.id,
      });
      const matches = current.gaps.items.some(
        (gap) =>
          gap.input === input.basis?.input &&
          gap.since === input.basis.since &&
          isEqual(gap.actions, input.basis.actions),
      );
      if (!matches)
        throw createAppError(
          "MACHINERY_DECISION_NOT_OFFERED",
          "The question changed. Refresh it before answering.",
        );
      for (const decision of input.decisions) {
        if (
          !input.basis.actions.some(
            (action) =>
              action.channel === decision.channel &&
              action.kind === decision.kind &&
              action.subject === decision.subject &&
              action.field === (decision.field ?? null) &&
              isEqual(action.value ?? null, decision.value ?? null),
          )
        )
          throw createAppError(
            "MACHINERY_DECISION_NOT_OFFERED",
            "This answer is not offered by the displayed question.",
          );
      }
    }
    return decide(
      tx,
      viewer,
      input.decisions.map((decision) => ({
        channel: decision.channel,
        kind: decision.kind,
        subject: decision.subject ?? subject,
        field: decision.field ?? null,
        value: decision.value ?? null,
      })),
      {
        field: authoredFieldWriter({
          ...buildCrudServices(tx),
          db: tx,
          actorContext: viewer,
        }),
      },
    );
  });
  return { decisions };
}

async function approveForRecord(
  db: Database,
  viewer: ActorContext,
  input: z.output<typeof machineryContract.ops.approveDrift.input>,
) {
  requireMemberControl(viewer);
  const { approveDrift, approveDriftClass } =
    await import("~/server/kernel/api");
  const counts = { applied: 0, stale: 0, busy: 0, missing: 0 };
  const read = await readMachinery(db, viewer, input);
  if (
    !read?.drift ||
    (input.scope === "class" && read.drift.proposalHash !== input.proposalHash)
  ) {
    counts.missing = 1;
    return counts;
  }
  const scope = read.drift.scope;
  if (input.scope === "class") {
    return approveDriftClass(db, viewer, scope.kind, input.proposalHash);
  }
  const outcome = await approveDrift(db, viewer, scope, input.proposalHash);
  counts[outcome] += 1;
  return counts;
}

/** At most this many records take a cluster answer per call. */
const CLUSTER_PAGE = 50;

async function decidePurchaser(
  db: Database,
  viewer: ActorContext,
  memberPartyId: Parameters<typeof readMemberWorkRecords>[1],
  input: DecideInput,
) {
  const selected = input.decisions[0];
  if (!input.basis || !selected?.subject)
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "The answer has no displayed question or subject.",
    );
  const subject = selected.subject;
  const kernel = await import("~/server/kernel/api");
  const decisions = await kernel.householdWrite(db, async (tx) => {
    const current = (
      await memberNeedsYouAdditional(
        tx,
        memberPartyId,
        (row) => row.entity === input.entity && row.id === input.id,
      )
    ).find(
      (row) =>
        row.entity === input.entity &&
        row.shortcode === input.id &&
        row.firstGap === input.basis?.input,
    );
    if (
      !current ||
      !isEqual(current.actions ?? [], input.basis?.actions) ||
      current.since !== input.basis?.since ||
      !current.actions?.some(
        (action) =>
          action.channel === selected.channel &&
          action.kind === selected.kind &&
          action.subject === subject &&
          action.field === selected.field &&
          isEqual(action.value ?? null, selected.value ?? null),
      )
    )
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "The question changed. Refresh it before answering.",
      );
    return kernel.decide(tx, viewer, [
      {
        ...selected,
        subject,
        field: selected.field ?? null,
        value: selected.value ?? null,
      },
    ]);
  });
  return { decisions };
}

async function decideEmailPurchaseLink(
  db: Database,
  viewer: ActorContext,
  memberPartyId: Parameters<typeof readMemberWorkRecords>[1],
  input: DecideInput,
) {
  const selected = input.decisions[0];
  if (!memberPartyId || viewer.runId || !input.basis || !selected?.subject)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "A household member must choose whether this Email links to the Purchase or is distinct.",
    );
  const current = (
    await memberNeedsYouAdditional(
      db,
      memberPartyId,
      (row) => row.entity === input.entity && row.id === input.id,
    )
  ).find(
    (row) =>
      row.entity === input.entity &&
      row.shortcode === input.id &&
      row.firstGap === input.basis?.input,
  );
  if (
    !current ||
    current.since !== input.basis.since ||
    !isEqual(current.actions, input.basis.actions) ||
    !current.actions?.some(
      (action) =>
        action.channel === selected.channel &&
        action.kind === selected.kind &&
        action.subject === selected.subject &&
        action.field === selected.field &&
        isEqual(action.value ?? null, selected.value ?? null),
    )
  )
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "The Purchase-link question changed. Refresh it before answering.",
    );
  const rawValue = z
    .object({
      purchaseId: z.string(),
      choiceBasis: z.string().regex(/^v1:[a-f0-9]{64}$/u),
      expectedChecksum: z.string(),
      decision: z.enum(["linked", "distinct"]),
    })
    .parse(selected.value);
  const emailId = parseShortcodeFor("email", input.id);
  const value = {
    ...rawValue,
    purchaseId: parseShortcodeFor("purchase", rawValue.purchaseId),
  };
  const result = await (
    await import("~/server/domains/purchase-import/repo/email-purchase-decision")
  ).decideEmailPurchase(db, { id: emailId, ...value }, viewer);
  return { decisions: [{ id: result.id, subject: "emailPurchaseLink" }] };
}

async function decideCluster(
  db: Database,
  viewer: ActorContext,
  memberPartyId: Parameters<typeof readMemberWorkRecords>[1],
  input: z.output<typeof machineryContract.ops.decideCluster.input>,
) {
  requireMemberControl(viewer);
  const kernel = await import("~/server/kernel/api");
  if (
    input.action.field === "approval" ||
    input.action.field === GROUP_ANSWER_FIELD ||
    input.action.field === ASK_BATCH_FIELD
  )
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Approve each proposal from its record.",
    );
  if (
    new Set(input.selected.map((row) => `${row.entity}:${row.id}`)).size !==
    input.selected.length
  )
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Select each record once.",
    );
  return kernel.householdWrite(db, async (tx) => {
    const page = await kernel.needsYou(tx, {
      cluster: input.cluster,
      limit: CLUSTER_PAGE,
      selected: input.selected.map(({ entity, id }) => ({
        entity,
        shortcode: id,
      })),
      additional: await memberNeedsYouAdditional(tx, memberPartyId, (row) =>
        input.selected.some(
          (selected) =>
            selected.entity === row.entity && selected.id === row.id,
        ),
      ),
    });
    const selected = input.selected.map((row) => {
      const current = page.items.find(
        (item) => item.entity === row.entity && item.shortcode === row.id,
      );
      const matches = row.basis.actions.filter(
        (action) =>
          action.channel === input.action.channel &&
          action.kind === input.action.kind &&
          action.field === input.action.field &&
          action.label === input.action.label,
      );
      const action =
        row.basis.actions.length <= 2 && matches.length === 1
          ? matches[0]
          : undefined;
      if (
        !current ||
        current.firstGap !== row.basis.input ||
        current.since !== row.basis.since ||
        !isEqual(current.actions, row.basis.actions) ||
        !action
      )
        throw createAppError(
          "MACHINERY_DECISION_NOT_OFFERED",
          "The selection changed. Refresh it before answering.",
        );
      return { row, action };
    });
    let applied = 0;
    for (const { row, action } of selected) {
      const decision = {
        channel: action.channel,
        kind: action.kind,
        subject: action.subject,
        field: action.field,
        ...(action.value === undefined ? {} : { value: action.value }),
      };
      const args = {
        entity: row.entity,
        id: row.id,
        decisions: [decision],
        basis: row.basis,
      };
      if (row.entity === "email" && action.field === "purchaser")
        await decidePurchaser(tx, viewer, memberPartyId, args);
      else if (row.entity === "email" && action.field === "emailPurchaseLink")
        await decideEmailPurchaseLink(tx, viewer, memberPartyId, args);
      else await decideForRecord(tx, viewer, args);
      applied++;
    }
    return {
      applied,
      stale: 0,
      busy: 0,
      missing: 0,
      skipped: 0,
      remaining: Math.max(0, page.count - applied),
    };
  });
}

export const machineryHandlers = implementOperationDomain(machineryContract, {
  backgroundWork: (context, input) =>
    readBackgroundWork(context.db, context.actorContext, input),
  runNow: (context, input) =>
    runBackgroundWorkNow(context.db, context.actorContext, input.itemId),
  workSchedule: async () =>
    (await import("~/server/kernel/work-schedule")).readWorkSchedule(),
  updateWorkSchedule: async (context, input) => {
    if (context.actorContext.runId || !(await context.currentParty()))
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "A household member must edit the work schedule.",
      );
    return (await import("~/server/kernel/work-schedule")).editWorkSchedule(
      input,
    );
  },
  openWorkWindow: async (context, input) =>
    (await import("~/server/kernel/work-schedule")).openWorkWindowNow(
      context,
      input,
    ),
  needsYou: async (context, input) => {
    const kernel = await import("~/server/kernel/api");
    const memberPartyId = (await context.currentParty())?.id ?? null;
    return kernel.needsYou(context.db, {
      ...input,
      memberPartyId,
      additional:
        input.actor === "agent"
          ? (
              await readMemberAgentEmailRecords(context.db, memberPartyId)
            ).flatMap(({ entity, id, reason, since }) =>
              since
                ? [
                    {
                      entity,
                      shortcode: id,
                      firstGap: reason,
                      since,
                      reconciler: "email:import-gap",
                      gapKind: "decision" as const,
                      workClass: "agent_work" as const,
                      holdKind: null,
                    },
                  ]
                : [],
            )
          : input.actor === "evidence"
            ? []
            : await memberNeedsYouAdditional(context.db, memberPartyId),
    });
  },
  gaps: async (context, input) =>
    readRecordGaps(
      context.db,
      (await context.currentParty())?.id ?? null,
      input,
    ),
  runWork: async (context, input) => {
    const record = await recordOf(context.db, "run", input.runId);
    return (await import("~/server/kernel/api")).runWork(context.db, record.id);
  },
  read: async (context, input) => {
    if (!(await machineryCapabilityOf(input.entity)))
      return { machinery: null, absorbed: null };
    const record = await recordOf(context.db, input.entity, input.id);
    return {
      machinery: await readMachinery(context.db, context.actorContext, input),
      absorbed: record.absorbed
        ? { requested: record.absorbed, survivor: record.shortcode }
        : null,
    };
  },
  decide: async (context, input) => {
    if (input.decisions.some((decision) => decision.field === ASK_BATCH_FIELD))
      return decideAskBatch(
        context.db,
        context.actorContext,
        (await context.currentParty())?.id ?? null,
        input,
      );
    if (
      input.basis &&
      input.entity === "email" &&
      input.decisions.length === 1 &&
      input.decisions[0]?.field === "purchaser"
    ) {
      const party = context.actorContext.runId
        ? null
        : await context.currentParty();
      if (!party)
        throw createAppError(
          "HOUSEHOLD_MEMBER_REQUIRED",
          "A household member must answer this question.",
        );
      return decidePurchaser(context.db, context.actorContext, party.id, input);
    }
    if (
      input.basis &&
      input.entity === "email" &&
      input.decisions.length === 1 &&
      input.decisions[0]?.field === "emailPurchaseLink"
    ) {
      const party = context.actorContext.runId
        ? null
        : await context.currentParty();
      if (!party)
        throw createAppError(
          "HOUSEHOLD_MEMBER_REQUIRED",
          "A household member must choose whether this Email links to the Purchase or is distinct.",
        );
      return decideEmailPurchaseLink(
        context.db,
        context.actorContext,
        party.id,
        input,
      );
    }
    return decideForRecord(
      context.db,
      context.actorContext,
      input,
      input.entity === "email"
        ? ((await context.currentParty())?.id ?? null)
        : undefined,
    );
  },
  approveDrift: (context, input) =>
    approveForRecord(context.db, context.actorContext, input),
  decideCluster: async (context, input) => {
    const party = context.actorContext.runId
      ? null
      : await context.currentParty();
    if (!party)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "A household member must answer a Needs you cluster.",
      );
    return decideCluster(context.db, context.actorContext, party.id, input);
  },
});
