import { createHmac, timingSafeEqual } from "node:crypto";

import type { ActorContext } from "@cubby/schemas/context";
import type { Entity } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-manifest";
import {
  ENTITY_NOT_FOUND_REASON,
  type LedgerPartyId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { MachineryCapability } from "@cubby/schemas/kernel/capability";
import type { Machinery } from "@cubby/schemas/kernel/machinery";
import {
  ASK_BATCH_FIELD,
  GROUP_ANSWER_FIELD,
  groupAnswer,
  researchDuplicateMerge,
} from "@cubby/schemas/kernel/stage";
import {
  STATEMENT_SELLER_RESEARCH,
  statementSellerResearch,
} from "@cubby/schemas/statement-answers";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { machineryContract } from "~/contracts/machinery.contract";
import type { Database } from "~/server/db/database";
import {
  withWorkCauseBudget,
  withWorkStatementLimit,
} from "~/server/db/work-read-budget";
import {
  hydrateEmailImportHolds,
  readEmailImportHold,
} from "~/server/domains/email/service/import-hold";
import { accountAliasKeeperField } from "~/server/domains/financial-account/repo/account-alias-claims";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import { runBackgroundWorkNow } from "~/server/domains/work/repo/background-work-control";
/**
 * The machinery read and the decisions it offers (ADR 0029 section 10). An
 * entity without a machinery capability reads null, so its clients keep the
 * state badge; a decision is accepted only when the record's current read
 * offers it or when it addresses a field of the record itself.
 */
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import { readWorkFlow } from "~/server/domains/work/repo/work-flow";
import { readRecordGaps } from "~/server/domains/work/service/record-gaps";
import { createAppError } from "~/server/errors/app-error";
import { assertRecordWorkUnchanged } from "~/server/generic/audit-log/repo/audit-log";
import { resolveResearchDuplicate } from "~/server/generic/data-quality/repo/exceptions";
import { authoredFieldWriter } from "~/server/generic/machinery/repo/field-decisions";
import {
  workRead,
  workReadFailure,
} from "~/server/generic/work-queue/repo/work-read";
import { buildCrudServices } from "~/server/http/request-context";
import { getAuthSecret } from "~/server/lib/auth-configuration";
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
  resolved?: Awaited<ReturnType<typeof recordOf>>,
): Promise<Machinery | null> {
  if (!(await machineryCapabilityOf(input.entity))) return null;
  const record = resolved ?? (await recordOf(db, input.entity, input.id));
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
      (!pi || (gap.actor === "agent" && gap.workClass !== "member_hold")) &&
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
  const { withAskRetryPrices } = await import("~/server/kernel/ask-gap");
  const result = await withAskRetryPrices(async () => {
    await kernel.askRetryBatches(db, memberPartyId);
    const batchResult = await kernel.householdWrite(db, async (tx) => {
      const batches = await kernel.askRetryBatches(tx, memberPartyId, true);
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
      if (!batch || !answer) return null;
      if (batch.cohort && answer.value === "retry")
        await (
          await import("~/server/ai/priced-cohort")
        ).authorizeCohortRetry(tx, batch.cohort, true);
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
    if (!batchResult) {
      const { publishOwedAskRetries } =
        await import("~/server/kernel/ask-retry-publication");
      const { productionKernel } = await import("~/server/kernel/kernel");
      await publishOwedAskRetries(db, (await productionKernel()).registry);
    }
    return batchResult;
  });
  if (result) return result;
  throw createAppError(
    "MACHINERY_DECISION_NOT_OFFERED",
    "The retry batch or its price changed. Refresh it before answering.",
  );
}

async function decideForRecord(
  db: Database,
  viewer: ActorContext,
  input: DecideInput,
  memberPartyId?: LedgerPartyId | null,
) {
  const {
    RETAINED_ORDER_IDENTITY_FIELD,
    answerRetainedOrderIdentity,
    retainedOrderIdentityChoice,
  } =
    await import("~/server/domains/purchase-import/repo/reconciliation-publication");
  const retained = input.decisions[0];
  if (retained?.field === RETAINED_ORDER_IDENTITY_FIELD) {
    requireMemberControl(viewer);
    if (
      !memberPartyId ||
      viewer.runId ||
      input.entity !== "purchase" ||
      input.decisions.length !== 1 ||
      retained.channel !== "assignment" ||
      retained.kind !== "set"
    )
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "Choose one displayed retained order answer.",
      );
    return answerRetainedOrderIdentity(
      db,
      viewer,
      memberPartyId,
      input.id,
      retained.subject,
      retainedOrderIdentityChoice.parse(retained.value),
    );
  }
  const keeper = input.decisions.find(
    ({ field }) =>
      field === accountAliasKeeperField ||
      field === "transactionReferenceKeeper",
  );
  if (keeper) {
    requireMemberControl(viewer);
    if (viewer.runId || !memberPartyId)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "A household member must answer this claimant group.",
      );
    const accountAlias = keeper.field === accountAliasKeeperField;
    if (
      input.entity !==
        (accountAlias ? "financialAccount" : "financialTransaction") ||
      input.decisions.length !== 1 ||
      keeper.channel !== "assignment" ||
      keeper.kind !== "set"
    )
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "Choose a displayed keeper.",
      );
    const record = await recordOf(db, input.entity, input.id);
    if (accountAlias) {
      const { keepAccountAlias } =
        await import("~/server/domains/financial-account/repo/account-alias-claims");
      await keepAccountAlias(
        db,
        viewer,
        memberPartyId,
        keeper.value,
        record.id,
      );
      return { decisions: [], notice: "Account alias keeper saved." };
    }
    const { keepTransactionReference } =
      await import("~/server/domains/financial-transaction/service/source-ref-keeper");
    await keepTransactionReference(
      db,
      viewer,
      memberPartyId,
      keeper.value,
      record.id,
    );
    return { decisions: [], notice: "Reference keeper saved." };
  }
  const group = input.decisions.filter(
    (decision) => decision.field === GROUP_ANSWER_FIELD,
  );
  if (group.length) {
    const delegated = Boolean(
      viewer.runId || viewer.agentId?.startsWith("pi:"),
    );
    if (input.entity === "email" && (delegated || !memberPartyId))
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
    const research =
      answer.answerTarget === "vendor" &&
      answer.choice === STATEMENT_SELLER_RESEARCH
        ? statementSellerResearch.parse(selected.value)
        : null;
    const { householdWrite, needsYou } = await import("~/server/kernel/api");
    const checkedAt = new Date();
    const offered =
      input.entity === "email"
        ? ((await readEmailImportHold(db, memberPartyId ?? null, input.id))
            ?.actions ?? [])
        : await Promise.all([
            readMachinery(db, viewer, input),
            needsYou(db, {
              ...(delegated && {
                actor: "agent" as const,
              }),
              cluster: answer.groupKey,
              selected: [{ entity: input.entity, shortcode: input.id }],
              limit: 1,
              memberPartyId,
            }),
          ]).then(([record, page]) => [
            ...page.items.flatMap((item) => item.actions),
            ...(record?.gaps.items
              .filter((gap) => !delegated || gap.actor === "agent")
              .flatMap((gap) => gap.actions) ?? []),
          ]);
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
    const record = await recordOf(db, input.entity, input.id);
    await householdWrite(db, async (tx) => {
      await assertRecordWorkUnchanged(tx, [record], checkedAt);
      const { writeStandingAnswer } =
        await import("~/server/domains/work/repo/group-answers");
      await writeStandingAnswer(
        tx,
        viewer,
        selected.subject!,
        answer,
        research?.candidates,
      );
    });
    return { decisions: [], notice: "Group answer saved." };
  }
  const checkedAt = new Date();
  return applyPreparedDecision(
    db,
    checkedAt,
    await prepareRecordDecision(db, viewer, input),
  );
}

type PreparedDecision = {
  record: Awaited<ReturnType<typeof recordOf>>;
  write(
    tx: Database,
  ): Promise<{ decisions: { id: string; subject: string }[] }>;
};

async function applyPreparedDecision(
  db: Database,
  checkedAt: Date,
  prepared: PreparedDecision,
) {
  const { householdWrite } = await import("~/server/kernel/api");
  return householdWrite(db, async (tx) => {
    await assertRecordWorkUnchanged(tx, [prepared.record], checkedAt);
    return prepared.write(tx);
  });
}

async function prepareRecordDecision(
  db: Database,
  viewer: ActorContext,
  input: DecideInput,
): Promise<PreparedDecision> {
  if (!(await machineryCapabilityOf(input.entity)))
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      `${input.entity} records have no machinery to decide on`,
    );
  const { decide, machinery, recordSubject } =
    await import("~/server/kernel/api");
  const record = await recordOf(db, input.entity, input.id);
  const subject = recordSubject(input.entity, record.id);
  if (
    input.decisions.some(
      (decision) =>
        decision.kind === "same" &&
        researchDuplicateMerge.safeParse(decision.value).success,
    )
  )
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Open the reviewed merge for this pair and confirm its survivor.",
    );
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
  if (
    input.decisions.some(
      (decision) =>
        decision.field === "approval" && decision.subject?.startsWith("drift:"),
    )
  )
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Preview the exact writes with machinery.previewDrift before approving.",
    );
  const pi = viewer.agentId?.startsWith("pi:");
  const choice = input.decisions[0];
  const basis = input.basis;
  const matches =
    basis &&
    read.gaps.items.find(
      (gap) =>
        (!pi || (gap.actor === "agent" && gap.workClass !== "member_hold")) &&
        gap.input === basis.input &&
        gap.since === basis.since &&
        isEqual(gap.actions, basis.actions),
    );
  if (basis) {
    if (!matches)
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "The question changed. Refresh it before answering.",
      );
    for (const decision of input.decisions) {
      if (
        !basis.actions.some(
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
  return {
    record,
    async write(tx) {
      if (pi && choice?.channel === "identity" && matches) {
        const ruledOut =
          choice.kind === "distinct" &&
          matches.actions.filter(
            (action) =>
              action.channel === "identity" && action.field === choice.field,
          ).length === 1;
        const purchase = /^purchase:([0-9a-f-]+)$/u.exec(
          choice.field ?? "",
        )?.[1];
        if (
          !ruledOut &&
          !(
            choice.kind === "same" &&
            purchase &&
            input.entity === "financialTransaction" &&
            (await (
              await import("~/server/domains/purchase-import/repo/settlement-proof")
            ).provenPurchasePosting(tx, purchase, record.id))
          )
        )
          throw createAppError(
            "MACHINERY_DECISION_NOT_OFFERED",
            "The bank posting needs a unique retained order match or evidence that rules out this Purchase.",
          );
      }
      const decisions = await decide(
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
      for (const decision of input.decisions) {
        if (
          decision.channel === "identity" &&
          decision.kind === "distinct" &&
          decision.field &&
          (input.entity === "product" || input.entity === "vendor")
        )
          await resolveResearchDuplicate(
            tx,
            input.entity,
            decision.subject ?? subject,
            decision.field,
          );
      }
      return { decisions };
    },
  };
}

const signDriftPreview = (viewer: ActorContext, payload: string) =>
  createHmac("sha256", getAuthSecret())
    .update(JSON.stringify(["cubby.drift-preview.1", viewer.userId, payload]))
    .digest("base64url");

async function previewForRecord(
  db: Database,
  viewer: ActorContext,
  input: z.output<typeof machineryContract.ops.previewDrift.input>,
  memberPartyId: LedgerPartyId | null,
) {
  requireMemberControl(viewer);
  const { previewDrift } = await import("~/server/kernel/api");
  const read = await readMachinery(db, viewer, input);
  const proposal = read?.drift;
  const offered = read?.gaps.items.some(
    (gap) =>
      gap.actor === "you" &&
      gap.actions.some(
        ({ field, value }) =>
          field === "approval" &&
          isEqual(value, { proposalHash: input.proposalHash }),
      ),
  );
  if (!offered || !proposal || proposal.proposalHash !== input.proposalHash)
    return { token: null, proposals: [] };
  const group = input.scope === "class";
  const rows = await previewDrift(
    db,
    proposal.scope,
    input.proposalHash,
    memberPartyId,
    group,
  );
  const payload = Buffer.from(
    JSON.stringify({
      group,
      memberPartyId,
      reviewed: rows.map(({ review }) => review),
    }),
  ).toString("base64url");
  return {
    token: rows.length
      ? `${payload}.${signDriftPreview(viewer, payload)}`
      : null,
    proposals: rows.map(
      ({ review, record, difference, askCount, estimatedCostMicros }) => ({
        key: signDriftPreview(viewer, JSON.stringify(review.scope)),
        record: record ?? input.id,
        difference,
        askCount,
        estimatedCostMicros,
      }),
    ),
  };
}

async function approvePreview(
  db: Database,
  viewer: ActorContext,
  token: string,
  memberPartyId: LedgerPartyId | null,
) {
  requireMemberControl(viewer);
  const invalid = () =>
    createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Open a new preview before approving.",
    );
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) throw invalid();
  const expected = signDriftPreview(viewer, payload);
  if (
    !/^[\w-]{43}$/u.test(signature) ||
    !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  )
    throw invalid();
  const { approveReviewedDrift, reviewedDrift } =
    await import("~/server/kernel/api");
  const preview = z
    .object({
      group: z.boolean(),
      memberPartyId: z.string().nullable(),
      reviewed: reviewedDrift.array().min(1),
    })
    .parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
  if (preview.memberPartyId !== memberPartyId) throw invalid();
  return approveReviewedDrift(db, viewer, preview.reviewed, preview.group);
}

/** At most this many records take a cluster answer per call. */
const CLUSTER_PAGE = 50;

async function decidePurchaser(
  db: Database,
  viewer: ActorContext,
  memberPartyId: LedgerPartyId | null,
  input: DecideInput,
) {
  const checkedAt = new Date();
  return applyPreparedDecision(
    db,
    checkedAt,
    await preparePurchaser(db, viewer, memberPartyId, input),
  );
}

async function preparePurchaser(
  db: Database,
  viewer: ActorContext,
  memberPartyId: LedgerPartyId | null,
  input: DecideInput,
): Promise<PreparedDecision> {
  const selected = input.decisions[0];
  if (!input.basis || !selected?.subject)
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "The answer has no displayed question or subject.",
    );
  const subject = selected.subject;
  const kernel = await import("~/server/kernel/api");
  const record = await recordOf(db, "email", input.id);
  const current = await readEmailImportHold(db, memberPartyId, input.id);
  if (
    !current ||
    current.input !== input.basis?.input ||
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
  return {
    record,
    async write(tx) {
      const decisions = await kernel.decide(tx, viewer, [
        {
          ...selected,
          subject,
          field: selected.field ?? null,
          value: selected.value ?? null,
        },
      ]);
      return { decisions };
    },
  };
}

async function decideEmailPurchaseLink(
  db: Database,
  viewer: ActorContext,
  memberPartyId: LedgerPartyId | null,
  input: DecideInput,
) {
  const checkedAt = new Date();
  return applyPreparedDecision(
    db,
    checkedAt,
    await prepareEmailPurchaseLink(db, viewer, memberPartyId, input),
  );
}

async function prepareEmailPurchaseLink(
  db: Database,
  viewer: ActorContext,
  memberPartyId: LedgerPartyId | null,
  input: DecideInput,
): Promise<PreparedDecision> {
  const selected = input.decisions[0];
  if (!memberPartyId || viewer.runId || !input.basis || !selected?.subject)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "A household member must choose whether this Email links to the Purchase or is distinct.",
    );
  const record = await recordOf(db, "email", input.id);
  const current = await readEmailImportHold(db, memberPartyId, input.id);
  if (
    !current ||
    current.input !== input.basis.input ||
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
  return {
    record,
    async write(tx) {
      const result = await (
        await import("~/server/domains/email/repo/email-purchase-decision")
      ).decideEmailPurchase(tx, { id: emailId, ...value }, viewer);
      return { decisions: [{ id: result.id, subject: "emailPurchaseLink" }] };
    },
  };
}

async function decideCluster(
  db: Database,
  viewer: ActorContext,
  memberPartyId: LedgerPartyId | null,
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
  const checkedAt = new Date();
  const page = await hydrateEmailImportHolds(
    db,
    memberPartyId,
    await kernel.needsYou(db, {
      cluster: input.cluster,
      limit: CLUSTER_PAGE,
      selected: input.selected.map(({ entity, id }) => ({
        entity,
        shortcode: id,
      })),
      memberPartyId,
    }),
  );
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
      (row.basis.actions.length <= 2 ||
        input.action.field === "retainedOrderIdentity") &&
      matches.length === 1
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
  const {
    RETAINED_ORDER_IDENTITY_FIELD,
    answerRetainedOrderIdentity,
    retainedOrderIdentityChoice,
  } =
    await import("~/server/domains/purchase-import/repo/reconciliation-publication");
  if (input.action.field === RETAINED_ORDER_IDENTITY_FIELD) {
    if (!memberPartyId || viewer.runId)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "A household member must answer this question.",
      );
    for (const { row, action } of selected)
      await answerRetainedOrderIdentity(
        db,
        viewer,
        memberPartyId,
        row.id,
        action.subject,
        retainedOrderIdentityChoice.parse(action.value),
      );
    return {
      applied: selected.length,
      stale: 0,
      busy: 0,
      missing: 0,
      skipped: 0,
      remaining: Math.max(0, page.count - selected.length),
    };
  }
  const prepared = await Promise.all(
    selected.map(async ({ row, action }) => {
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
        return preparePurchaser(db, viewer, memberPartyId, args);
      else if (row.entity === "email" && action.field === "emailPurchaseLink")
        return prepareEmailPurchaseLink(db, viewer, memberPartyId, args);
      return prepareRecordDecision(db, viewer, args);
    }),
  );
  return kernel.householdWrite(db, async (tx) => {
    await assertRecordWorkUnchanged(
      tx,
      prepared.map(({ record }) => record),
      checkedAt,
    );
    for (const decision of prepared) await decision.write(tx);
    const applied = prepared.length;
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
  workFlow: (context, input) =>
    workRead(context.db, async (db) => {
      const [{ productionKernel }, { runnerAskKinds }] = await Promise.all([
        import("~/server/kernel/kernel"),
        import("~/server/kernel/claim"),
      ]);
      const { registry } = await productionKernel();
      const features = runnerAskKinds(registry).map((kind) => kind.feature);
      return withWorkCauseBudget(1_000, () =>
        readWorkFlow(db, input.days, features),
      );
    }),
  backgroundWork: (context, input) =>
    workRead(
      context.db,
      (db) =>
        withWorkStatementLimit(6, async () => {
          const drain =
            !input.groupKey && !context.actorContext.agentId?.startsWith("pi:")
              ? await (
                  await import("~/server/workflows/drain-pass")
                ).readDrainProgress(db)
              : undefined;
          try {
            const snapshot = await readBackgroundWork(
              db,
              context.actorContext,
              {
                ...input,
                summary: !input.groupKey && !input.itemId,
              },
            );
            return drain === undefined ? snapshot : { ...snapshot, drain };
          } catch (error) {
            const partialReason =
              error instanceof Error ? workReadFailure(error) : null;
            if (!partialReason) throw error;
            return {
              observedAt: new Date().toISOString(),
              ...(drain === undefined ? {} : { drain }),
              items: [],
              groups: [],
              nextRelevantAt: null,
              nextCursor: null,
              groupKey: input.groupKey,
              partialReason,
            };
          }
        }),
      undefined,
      true,
    ),
  drainNow: async (context) => {
    requireMemberControl(context.actorContext);
    const { requestDrainNow } = await import("~/server/workflows/drain-pass");
    return requestDrainNow(context.db);
  },
  runNow: (context, input) =>
    runBackgroundWorkNow(context.db, context.actorContext, input.itemId),
  needsYou: (context, input) =>
    workRead(context.db, async () => {
      const kernel = await import("~/server/kernel/api");
      const memberPartyId = (await context.currentParty())?.id ?? null;
      const page = await kernel.needsYou(context.db, {
        ...input,
        memberPartyId,
      });
      return hydrateEmailImportHolds(context.db, memberPartyId, page);
    }),
  gaps: (context, input) =>
    withWorkStatementLimit(6, () =>
      workRead<Awaited<ReturnType<typeof readRecordGaps>>>(
        context.db,
        async (db) =>
          readRecordGaps(db, (await context.currentParty())?.id ?? null, input),
        () => ({
          causes: [],
          nextCursor: null,
          items: [],
          coverage: {
            incompleteSources: [
              {
                source: input.cause ?? "work-read",
                label: "Work",
                count: null,
                message: "The Work read timed out. Retry this read.",
              },
            ],
          },
          partialReason: "time_budget" as const,
        }),
        !input.cause,
      ),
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
      machinery: await readMachinery(
        context.db,
        context.actorContext,
        input,
        record,
      ),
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
      (input.entity === "email" ||
        input.entity === "financialTransaction" ||
        input.entity === "purchase") &&
        !context.actorContext.runId
        ? ((await context.currentParty())?.id ?? null)
        : undefined,
    );
  },
  previewDrift: async (context, input) =>
    previewForRecord(
      context.db,
      context.actorContext,
      input,
      (await context.currentParty())?.id ?? null,
    ),
  approveDrift: async (context, input) =>
    approvePreview(
      context.db,
      context.actorContext,
      input.token,
      (await context.currentParty())?.id ?? null,
    ),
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
