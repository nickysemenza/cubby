import { suggestionFamily } from "@cubby/schemas/suggestion";
import { parseShortcode } from "@cubby/shared";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";

export const Route = createFileRoute("/_authenticated/automatic-decisions")({
  validateSearch: z.object({
    record: z.string().optional(),
    family: suggestionFamily.optional(),
  }),
  beforeLoad: ({ search, location }) => {
    const record = search.record ? parseShortcode(search.record) : null;
    throw redirect({
      to: "/work/suggestions",
      search: {
        status: "automatic",
        auditFamily: search.family,
        record: record ? `${record.type}:${record.shortcode}` : undefined,
      },
      hash: location.hash.replace(/^#/u, "") || undefined,
      replace: true,
    });
  },
});
