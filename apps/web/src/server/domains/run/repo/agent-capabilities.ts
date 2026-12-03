import type { ActorContext } from "@cubby/schemas/context";
import type { AgentToolArguments } from "@cubby/schemas/import-run-agent";
import {
  ASK_BATCH_FIELD,
  GROUP_ANSWER_FIELD,
  groupAnswer,
  kernelGap,
  type KernelGapAction,
} from "@cubby/schemas/kernel/stage";
import type { CubbyMcpToolAction } from "@cubby/schemas/mcp-tools";
import {
  STATEMENT_SELLER_RESEARCH,
  statementSellerResearch,
} from "@cubby/schemas/statement-answers";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { createAppError } from "~/server/errors/app-error";

/** Originating these effects requires the member's own session. */
const memberControls = new Set<string>([
  "purchase_import.mail_search",
  "ai_funding.set_budget",
  "ai_funding.reset_funding_refusal",
  "ai.resume_automatic_work",
  "run.retry_step",
  "run.discover_mail",
  "run.promote_mail_discovery",
  "run.controlled_mail_import",
  "run.resume_controlled_mail_import",
  "run.set_mail_import",
  "purchase_import.email_import",
  "purchase_import.email_reclassify",
  "purchase_import.email_preview_rerun",
  "machinery.approve_drift",
  "machinery.decide_cluster",
  "machinery.drain_now",
  "purchase_import.email_purchase_decide",
  "suggestions.review",
  "suggestions.field_authority",
  "run.choose_existing",
  "run.approve_groups",
  "run.commit_group",
  "run.save_groups",
  "run.resolve_concern",
  "run.reject_candidate",
  "run.discard_group",
  "activity.delete_unused",
  "image.cull_pending_images",
  "maintenance.prune_orphaned_clients",
  "nutrition.delete_cookbook",
  "nutrition.remove_food",
  "nutrition.remove_recipe",
  "maintenance.run",
  "image.create_file_upload",
  "image.retry",
  "imports.fetch_logo",
  "nutrition.import_from_url",
  "nutrition_read.scrape_url",
  "entity.delete",
  "entity.bulk_discard",
  "product_enrichment.discard",
] satisfies CubbyMcpToolAction[]);

export function requireMemberControl(actor: ActorContext) {
  if (actor.agentId?.startsWith("pi:")) throw memberControlRequired();
}

function memberControlRequired() {
  return createAppError(
    "RUN_CONTROL_REFUSED",
    "This action requires the member's own session.",
  );
}

const disposesOriginal = z.object({ kind: z.literal("unrelated") });

const identityAnswer = z.tuple([
  z.object({
    channel: z.literal("identity"),
    kind: z.enum(["distinct", "same"]),
    subject: z.string(),
    field: z.string(),
  }),
]);

const fieldAnswers = z
  .array(
    z.object({
      channel: z.literal("assignment"),
      kind: z.literal("set"),
      field: z.string().min(1),
    }),
  )
  .min(1);

/** Shared by cohort admission and the write fence. */
export function cohortCanDecide(entity: string, a: KernelGapAction) {
  if (a.channel === "identity")
    return (
      entity === "financialTransaction" &&
      (a.kind === "same" || a.kind === "distinct")
    );
  if (entity === "financialTransaction" && a.field === GROUP_ANSWER_FIELD) {
    const answer = groupAnswer.safeParse(a.value);
    return (
      a.channel === "assignment" &&
      a.kind === "set" &&
      answer.data?.answerTarget === "vendor" &&
      answer.data.choice === STATEMENT_SELLER_RESEARCH
    );
  }
  return (
    a.channel === "assignment" &&
    a.kind === "set" &&
    !!a.field &&
    ![
      GROUP_ANSWER_FIELD,
      ASK_BATCH_FIELD,
      "approval",
      "transactionReferenceKeeper",
    ].includes(a.field) &&
    !(
      entity === "email" && ["purchaser", "emailPurchaseLink"].includes(a.field)
    )
  );
}

export function assertCohortDecision(work: unknown, args: AgentToolArguments) {
  const basis = z.object({
    input: z.string(),
    since: z.string(),
    actions: kernelGap.shape.actions,
  });
  const entry = z.object({
    record: z.string(),
    entity: z.string(),
    action: z.literal("machinery.decide"),
    workClass: z.literal("agent_work"),
    basis,
  });
  const offers = z.array(z.unknown()).parse(work);
  const saved = offers
    .map((row) => entry.safeParse(row).data)
    .find(
      (row) =>
        row?.record === args.id &&
        row?.entity === args.entity &&
        isEqual(row?.basis, args.basis),
    );
  const choices = z
    .array(kernelGap.shape.actions.element.omit({ label: true }).strict())
    .min(1)
    .safeParse(args.decisions);
  if (
    !saved ||
    !choices.success ||
    !choices.data.every((choice) =>
      saved.basis.actions.some(
        ({ label, ...offered }) =>
          cohortCanDecide(saved.entity, { label, ...offered }) &&
          (isEqual(offered, choice) ||
            (choice.field === GROUP_ANSWER_FIELD &&
              statementSellerResearch.safeParse(choice.value).success &&
              isEqual(offered, {
                ...choice,
                value: groupAnswer.parse(choice.value),
              }))),
      ),
    )
  )
    throw memberControlRequired();
}

export function assertPiControl(action: string, args: AgentToolArguments) {
  if (
    memberControls.has(action) ||
    (action === "purchase_import.mail_resolve" &&
      disposesOriginal.safeParse(args.disposition).success) ||
    (action === "machinery.decide" &&
      !fieldAnswers.safeParse(args.decisions).success &&
      !(
        args.entity === "financialTransaction" &&
        args.basis &&
        identityAnswer.safeParse(args.decisions).success
      )) ||
    (action === "entity.merge" && args.entity === "ingredient") ||
    (action === "run.lifecycle" && args.controlAction !== "cancel") ||
    Object.hasOwn(args, "paidAllowed") ||
    Object.hasOwn(args, "paidOverBudgetUsd")
  )
    throw memberControlRequired();
}

/** Source-order repair may act only on exact reviews named in the leased set. */
export const sourceOrderReviewOffer = z.object({
  action: z.literal("purchase_import.prepare_reconciliation"),
  entity: z.literal("purchase"),
  record: z.string(),
  reviewIds: z.array(z.uuid()).min(1),
});
