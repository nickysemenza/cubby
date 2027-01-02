import { WAYFINDING_DOMAINS } from "@cubby/schemas/entity-definitions/definition-constants";
import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import { anyShortcodeSchema, nonEmptyTuple } from "@cubby/schemas/identifiers";
import {
  mcpToolCatalogOut,
  mcpUsageActivityInput,
  mcpUsageActivityOut,
  mcpUsageDashboardBrowserOut,
  mcpUsageDashboardInput,
} from "@cubby/schemas/telemetry";
import { z } from "zod";

import { defineContract, query } from "~/contracts/define";

export const ENTITY_PREVIEW_RESOURCE = "ui://cubby/entity-preview.html";

const entityPreviewShortcode = anyShortcodeSchema(
  nonEmptyTuple(shortcodeEntities),
);

export const ENTITY_PREVIEW_MAX_CARDS = 20;

export const entityCardsInput = z.strictObject({
  shortcodes: z
    .array(entityPreviewShortcode)
    .min(1)
    .max(ENTITY_PREVIEW_MAX_CARDS),
});

const previewFactSchema = z.object({
  label: z.string(),
  value: z.string(),
  mono: z.boolean(),
});

const previewLinkSchema = z.object({
  shortcode: z.string(),
  label: z.string(),
});

const previewBadgeSchema = z.object({
  label: z.string(),
  tone: z.enum(["positive", "warning", "destructive", "neutral"]),
});

export const entityCardsOutput = z.object({
  items: z.array(
    z.discriminatedUnion("status", [
      z.object({
        status: z.literal("available"),
        shortcode: entityPreviewShortcode,
        name: z.string(),
        entityLabel: z.string(),
        domain: z.enum(WAYFINDING_DOMAINS),
        glyph: z.string(),
        href: z.string().url().nullable(),
        imageUrl: z.string().url().nullable(),
        heroValue: z.string().nullable(),
        badge: previewBadgeSchema.nullable(),
        facts: z.array(previewFactSchema),
        links: z.array(previewLinkSchema),
      }),
      z.object({
        status: z.literal("unavailable"),
        shortcode: entityPreviewShortcode,
        reason: z.enum(["unsupported_entity", "not_found"]),
      }),
    ]),
  ),
});

export const mcpContract = defineContract(
  "mcp",
  {
    listTools: query({
      exposure: "view",
      note: "The Settings tool catalog; agents list tools over MCP itself",
      input: z.null(),
      output: mcpToolCatalogOut,
    }),
    usageDashboard: query({
      note: "MCP usage telemetry",
      description:
        "Read aggregate MCP tool usage for the requested time window, optionally for one surface (in_app_agent for Cubby's own agent). errorGroups groups failed calls by tool, action, surface, error kind and public AppError reason code, largest first. This is telemetry and does not include household record contents.",
      input: mcpUsageDashboardInput,
      output: mcpUsageDashboardBrowserOut,
    }),
    usageActivity: query({
      note: "MCP usage telemetry",
      description:
        "Read recent MCP tool-call activity for the requested filters, including each call's action, error kind and public reason code. Filter by action, errorKind or errorReason to list one usage_dashboard error group. Use usage_dashboard for aggregate counts and trends.",
      input: mcpUsageActivityInput,
      output: mcpUsageActivityOut,
    }),
  },
  { exposure: "capability", mcpToolGroup: "maintenance" },
);

const playbookOut = z.object({
  name: z.string(),
  description: z.string(),
  path: z.string(),
  files: z.array(z.string()),
});

export const playbookContract = defineContract(
  "playbook",
  {
    list: query({
      description:
        "Every playbook's name, when to use it (description), entry path, and the files it bundles.",
      input: z.undefined(),
      output: z.object({ playbooks: z.array(playbookOut) }),
    }),
    get: query({
      description:
        "One playbook's SKILL.md by name. Read any linked relative reference or shared doc path with playbook.read when a step needs it.",
      input: z.strictObject({ name: z.string().min(1) }),
      output: playbookOut.extend({ content: z.string() }),
    }),
    read: query({
      description:
        "A file a playbook links to, by linked relative path, skill:// URI, or repository path. Pass a link's #anchor (or the heading text) as heading to read just that section; a large file read without a heading returns its outline instead of its text.",
      input: z.strictObject({
        path: z.string().min(1),
        heading: z.string().min(1).optional(),
      }),
      output: z.object({
        path: z.string(),
        heading: z.string().nullable(),
        content: z.string().nullable(),
        outline: z.array(z.string()).nullable(),
      }),
    }),
  },
  { exposure: "capability", browserDomain: false },
);
