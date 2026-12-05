import type { ActorContext } from "@cubby/schemas/context";
import type { AgentToolArguments } from "@cubby/schemas/import-run-agent";
import { GROUP_ANSWER_FIELD } from "@cubby/schemas/kernel/stage";
import type { CubbyMcpToolAction } from "@cubby/schemas/mcp-tools";
import { z } from "zod";

import { createAppError } from "~/server/errors/app-error";

/** Originating these effects requires the member's own session. */
const memberControls = new Set<string>([
  "purchase_import.mail_search",
  "ai_funding.reset_funding_refusal",
  "shop_read.search_live_orders",
  "shop_read.get_live_order",
  "run.retry_step",
  "purchase_import.discover_mail",
  "purchase_import.crawl_mail_history",
  "run.commit_prepared",
  "purchase_import.promote_mail_discovery",
  "purchase_import.controlled_mail_import",
  "purchase_import.resume_controlled_mail_import",
  "purchase_import.set_mail_import",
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
  "maintenance.do_sql_write",
  "maintenance_read.do_sql_read",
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

const fieldAnswers = z
  .array(
    z.object({
      channel: z.literal("assignment"),
      kind: z.literal("set"),
      field: z
        .string()
        .min(1)
        .refine((field) => field !== GROUP_ANSWER_FIELD),
    }),
  )
  .min(1);

export function assertPiControl(action: string, args: AgentToolArguments) {
  if (
    memberControls.has(action) ||
    (action === "purchase_import.mail_resolve" &&
      disposesOriginal.safeParse(args.disposition).success) ||
    (action === "machinery.decide" &&
      !fieldAnswers.safeParse(args.decisions).success) ||
    (action === "entity.merge" && args.entity === "ingredient") ||
    (action === "run.lifecycle" && args.controlAction !== "cancel")
  )
    throw memberControlRequired();
}
