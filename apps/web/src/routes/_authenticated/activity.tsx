import { auditEntitySchema } from "@cubby/schemas/audit";
import { auditChannelSchema } from "@cubby/schemas/context";
import { fieldRefreshLocator } from "@cubby/schemas/field-explanation";
import { runShortcode } from "@cubby/schemas/identifiers";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";

/**
 * Work's former path. These keys are links into the views it replaced
 * (`tab=now&refresh=…` and older filters), which still resolve in order;
 * anything else opens Work, keeping `from=jobs` and the fragment.
 */
const retiredSearch = z.object({
  tab: z
    .enum(["needs-you", "now", "improvements", "history", "maintenance"])
    .optional()
    .catch(undefined),
  entityKind: auditEntitySchema.optional().catch(undefined),
  channel: auditChannelSchema.optional().catch(undefined),
  kind: z.string().trim().min(1).max(100).optional().catch(undefined),
  runId: runShortcode.optional().catch(undefined),
  attention: z.boolean().optional().catch(undefined),
  refresh: fieldRefreshLocator.optional().catch(undefined),
  from: z.literal("jobs").optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/activity")({
  validateSearch: retiredSearch,
  beforeLoad: ({ search, location }) => {
    // Every destination keeps the link's fragment except Maintenance's own anchor.
    const hash = location.hash.replace(/^#/u, "") || undefined;
    // An exact Work locator named one value: its record's page explains it.
    // An old filter on one Run: its page shows that Run's kernel work.
    if (search.runId)
      throw redirect({
        to: "/runs/$shortcode",
        params: { shortcode: search.runId },
        replace: true,
      });
    if (search.refresh)
      throw redirect({
        to: "/$shortcode",
        params: { shortcode: search.refresh.entityId },
        hash,
        replace: true,
      });
    if (search.tab === "maintenance")
      throw redirect({ to: "/settings", hash: "maintenance", replace: true });
    if (search.tab === "improvements")
      throw redirect({ to: "/work/suggestions", hash, replace: true });
    if (search.tab === "history" || search.entityKind || search.channel)
      throw redirect({
        to: "/work/history",
        search: { entityKind: search.entityKind, channel: search.channel },
        hash,
        replace: true,
      });
    throw redirect({
      to: "/work",
      search: { from: search.from },
      hash,
      replace: true,
    });
  },
});
