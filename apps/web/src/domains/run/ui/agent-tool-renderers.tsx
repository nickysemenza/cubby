import type { AgentConversationPart } from "@cubby/schemas/agent-conversation";
import type { AgentConversationEntityRef } from "@cubby/schemas/agent-conversation";
import { dollars } from "@cubby/schemas/values/money";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  PUBLIC_SHORTCODE_PREFIXES,
  SHORTCODE_BODY_PATTERN,
  parseShortcode,
} from "@cubby/schemas/values/shortcode";
import type { ReactNode } from "react";
import { z } from "zod";

import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { formatCurrency } from "~/lib/number-format";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { EmptyState } from "~/ui/primitives/empty-state";

import { humanizeKey } from "../humanize-key";
import { displayToolAction } from "./agent-tool-names";

const jsonValue = z.json();
type JsonValue = z.infer<typeof jsonValue>;

export type ToolCategory =
  | "search"
  | "read"
  | "write"
  | "browser"
  | "photo"
  | "code"
  | "control"
  | "other";

interface ToolPresentation {
  category: ToolCategory;
  /** Human-readable verb phrase for completed or active state. */
  verb: string;
  activeVerb: string;
  /** Whether adjacent calls in this category can collapse into a single summary beat. */
  groupable: boolean;
  /** Plural noun for grouped beats (e.g. "queries", "records"). */
  groupUnit: string;
}

/** A recorded call under its display name (`tool.action`). */
export type ToolCall = {
  name: string;
  input: JsonValue;
  output: JsonValue | undefined;
};

type ToolRenderer = {
  attention?: (call: ToolCall) => string | null;
  /** The collapsed line's text after the tool name. */
  summary?: (call: ToolCall) => string | null;
  /** Replaces the JSON payloads for a successful call; the raw JSON stays one click away. */
  render?: (call: ToolCall) => ReactNode;
};

const STRUCTURED_PREFIX = "Structured content:\n";

/**
 * A tool payload as JSON. pi transcripts already hold parsed results; other
 * harnesses recorded MCP text, sometimes behind a "Structured content:" line.
 */
function parseToolValue(value: JsonValue | undefined): JsonValue | undefined {
  const text = z.string().safeParse(value);
  if (!text.success) return value;
  const source = text.data.startsWith(STRUCTURED_PREFIX)
    ? text.data.slice(STRUCTURED_PREFIX.length)
    : text.data;
  try {
    return jsonValue.parse(JSON.parse(source));
  } catch {
    return text.data;
  }
}

export function formatToolValue(value: JsonValue | undefined): string {
  if (value === undefined) return "No output";
  const parsed = parseToolValue(value);
  return typeof parsed === "string"
    ? parsed
    : (JSON.stringify(parsed, null, 2) ?? "null");
}

const SUMMARY_VALUE_CHARS = 72;

function truncate(text: string): string {
  return text.length > SUMMARY_VALUE_CHARS
    ? `${text.slice(0, SUMMARY_VALUE_CHARS - 1)}…`
    : text;
}

export function parseUrlHost(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./u, "");
  } catch {
    return null;
  }
}

function hostFromUrl(url: string): string {
  return parseUrlHost(url) ?? truncate(url);
}

const browserTool: ToolRenderer = {
  summary: ({ input, output }) => {
    const inp = z
      .object({
        url: z.string().optional(),
        title: z.string().optional(),
        pageRef: z.string().optional(),
      })
      .safeParse(input).data;
    const out = z
      .object({
        title: z.string().optional(),
        url: z.string().optional(),
      })
      .safeParse(parseToolValue(output)).data;
    const title = out?.title?.trim() || inp?.title?.trim();
    if (title) return truncate(title);
    const url = out?.url || inp?.url;
    if (url) return hostFromUrl(url);
    return inp?.pageRef ?? null;
  },
};

const finishTool: ToolRenderer = {
  summary: ({ input }) => {
    const parsed = z
      .object({
        summary: z.string().optional(),
        actions: z.array(z.unknown()).optional(),
        findings: z.array(z.unknown()).optional(),
      })
      .safeParse(input).data;
    if (!parsed) return null;
    const parts = [
      parsed.actions?.length
        ? countLabel(parsed.actions.length, "change")
        : null,
      parsed.findings?.length
        ? countLabel(parsed.findings.length, "finding")
        : null,
    ].filter((part): part is string => part !== null);
    if (parts.length > 0) return parts.join(" · ");
    if (parsed.summary?.trim()) return truncate(parsed.summary.trim());
    return null;
  },
};

const mailResolveTool: ToolRenderer = {
  summary: ({ input }) => {
    const parsed = z
      .object({
        resolutions: z.array(z.unknown()).optional(),
        orderId: z.string().optional(),
        disposition: z.string().optional(),
      })
      .safeParse(input).data;
    if (!parsed) return null;
    if (parsed.resolutions?.length)
      return countLabel(parsed.resolutions.length, "email");
    if (parsed.orderId) return `Order #${parsed.orderId}`;
    if (parsed.disposition) return humanizeKey(parsed.disposition);
    return null;
  },
};

// ── entity.commands ─────────────────────────────────────────────────────

const commandsInput = z.object({
  commands: z.array(
    z.object({
      action: z.string(),
      entity: z.string(),
      id: z.string().optional(),
      data: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
});
const commandsOutput = z.object({
  summary: z.object({
    succeeded: z.number(),
    failed: z.number(),
    notStarted: z.number().optional(),
  }),
  results: z.array(
    z.object({
      index: z.number(),
      status: z.enum(["succeeded", "failed", "not_started"]),
      reference: z.string().optional(),
      error: z.object({ message: z.string() }).optional(),
    }),
  ),
});

const entityCommands: ToolRenderer = {
  summary: ({ input, output }) => {
    const commands = commandsInput.safeParse(input).data?.commands;
    const result = commandsOutput.safeParse(parseToolValue(output)).data;
    if (!commands) return null;
    const kinds = [
      ...new Set(commands.map((c) => `${c.action} ${c.entity}`)),
    ].join(", ");
    const outcome = result
      ? ` · ${result.summary.succeeded} ok${result.summary.failed ? ` · ${result.summary.failed} failed` : ""}${result.summary.notStarted ? ` · ${result.summary.notStarted} not started` : ""}`
      : "";
    return `${countLabel(commands.length, "command")} (${truncate(kinds)})${outcome}`;
  },
  render: ({ input, output }) => {
    const commands = commandsInput.safeParse(input).data?.commands;
    const result = commandsOutput.safeParse(parseToolValue(output)).data;
    if (!commands) return null;
    return (
      <ResultList label="Commands">
        {commands.map((command, index) => {
          const outcome = result?.results.find((r) => r.index === index);
          const name = z
            .string()
            .safeParse(command.data?.name ?? command.data?.title).data;
          return (
            <ResultRow
              // Commands are positional; the index is their identity.
              // oxlint-disable-next-line react/no-array-index-key
              key={index}
              ok={
                outcome && outcome.status !== "not_started"
                  ? outcome.status === "succeeded"
                  : undefined
              }
              primary={`${command.action} ${command.entity}`}
              secondary={[
                outcome?.reference ?? command.id,
                name ? JSON.stringify(truncate(name)) : null,
                command.data ? Object.keys(command.data).join(", ") : null,
                outcome?.error?.message,
                outcome?.status === "not_started" ? "not started" : null,
              ]}
            />
          );
        })}
      </ResultList>
    );
  },
};

// ── search and entity reads ─────────────────────────────────────────────

const searchHit = z.object({
  id: z.string(),
  entityKind: z.string(),
  title: z.string(),
  subtitle: z.string().nullish(),
});
type SearchHit = z.infer<typeof searchHit>;
const hitsOutput = z.union([
  z.object({
    results: z.array(z.union([searchHit, z.object({ entity: searchHit })])),
    related: z.array(searchHit).optional(),
  }),
  z.object({
    lexical: z.array(searchHit),
    semantic: z.object({ results: z.array(searchHit) }).optional(),
  }),
]);
const itemsOutput = z.object({
  entity: z.string(),
  item: z.object({ id: z.string(), name: z.string().optional() }).nullish(),
  items: z
    .array(z.object({ id: z.string(), name: z.string().optional() }))
    .optional(),
});

type ReadRecord = { id: string; kind: string; title: string };

function readRecords(output: JsonValue | undefined): ReadRecord[] | null {
  const value = parseToolValue(output);
  const hits = hitsOutput.safeParse(value).data;
  if (hits) {
    const list: SearchHit[] =
      "lexical" in hits
        ? [...hits.lexical, ...(hits.semantic?.results ?? [])]
        : [
            ...hits.results.map((hit) => ("entity" in hit ? hit.entity : hit)),
            ...(hits.related ?? []),
          ];
    const seen = new Set<string>();
    return list.flatMap((hit) => {
      if (seen.has(hit.id)) return [];
      seen.add(hit.id);
      return [{ id: hit.id, kind: hit.entityKind, title: hit.title }];
    });
  }
  const items = itemsOutput.safeParse(value).data;
  if (!items) return null;
  return [...(items.item ? [items.item] : []), ...(items.items ?? [])].map(
    (item) => ({
      id: item.id,
      kind: items.entity,
      title: item.name ?? item.id,
    }),
  );
}

const readBatchOutput = z.object({
  summary: z.object({
    succeeded: z.number(),
    failed: z.number(),
    omitted: z.number().optional(),
    notStarted: z.number().optional(),
  }),
});

const entityReads: ToolRenderer = {
  summary: (call) => {
    const batch = readBatchOutput.safeParse(parseToolValue(call.output)).data;
    if (batch) {
      const { succeeded, failed, omitted, notStarted } = batch.summary;
      return [
        countLabel(succeeded, "result"),
        failed ? `${failed} failed` : null,
        omitted ? `${omitted} omitted from response` : null,
        notStarted ? `${notStarted} not started` : null,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    const inp = z
      .object({
        query: z.string().optional(),
        entity: z.string().optional(),
      })
      .safeParse(call.input).data;
    const records = readRecords(call.output);
    const head = inp?.query
      ? JSON.stringify(truncate(inp.query))
      : inp?.entity
        ? humanizeKey(inp.entity)
        : null;
    if (!records) return head;
    return [head, countLabel(records.length, "result")]
      .filter(Boolean)
      .join(" · ");
  },
  render: ({ output }) => {
    const records = readRecords(output);
    if (!records) return null;
    if (!records.length)
      return <EmptyState size="inline">No records.</EmptyState>;
    return (
      <ResultList label="Records">
        {records.map((record) => (
          <ResultRow
            key={record.id}
            primary={record.title}
            secondary={[record.id, record.kind]}
          />
        ))}
      </ResultList>
    );
  },
};

// ── purchase_import.commit ──────────────────────────────────────────────

const receiptCents = z
  .string()
  .regex(/^-?\d{1,15}$/u)
  .transform((value) =>
    formatCurrency(dollars(Number(value)), 2, { fixedCents: true }),
  );
const commitOutput = z.object({
  status: z.string(),
  items: z.array(
    z.object({
      stableOrderId: z.string(),
      outcome: z.string(),
      purchaseId: z.string().nullable(),
      findingCount: z.number(),
      totalMismatch: z
        .object({ printedMinor: receiptCents, linesMinor: receiptCents })
        .optional()
        .catch(undefined),
    }),
  ),
});

const extractionCommit = z.object({
  kind: z.literal("commit_result"),
  result: commitOutput,
});
function blockedOrder(item: { outcome: string }) {
  return item.outcome === "conflict" || item.outcome === "waiting";
}

function importReceipt(call: ToolCall) {
  const output = parseToolValue(call.output);
  if (call.name === "import_extracted_order") {
    // Successful extractions can carry the next Email. Keep that handoff visible.
    const receipt = extractionCommit.safeParse(output).data?.result;
    return receipt?.items.some(blockedOrder) ? receipt : undefined;
  }
  return commitOutput.safeParse(output).data;
}
const purchaseCommit: ToolRenderer = {
  attention: (call) =>
    importReceipt(call)?.items.some(blockedOrder)
      ? "Import needs attention"
      : null,
  summary: (call) => {
    const { input } = call;
    const result = importReceipt(call);
    if (!result) {
      const resolutions = z
        .object({ resolutions: z.array(z.unknown()) })
        .safeParse(input).data?.resolutions;
      return resolutions ? countLabel(resolutions.length, "resolution") : null;
    }
    const counts = new Map<string, number>();
    for (const item of result.items)
      counts.set(item.outcome, (counts.get(item.outcome) ?? 0) + 1);
    return [
      countLabel(result.items.length, "order"),
      ...[...counts].map(([outcome, count]) => `${count} ${outcome}`),
      result.status,
    ].join(" · ");
  },
  render: (call) => {
    const result = importReceipt(call);
    if (!result) return null;
    return (
      <ResultList label="Order results">
        {result.items.map((item) => (
          <ResultRow
            key={item.stableOrderId}
            ok={
              item.outcome === "waiting"
                ? undefined
                : item.outcome !== "conflict"
            }
            wrap={!!item.totalMismatch}
            primary={`${item.outcome} ${item.stableOrderId}`}
            secondary={[
              item.purchaseId,
              item.totalMismatch && item.outcome === "conflict"
                ? `Printed ${item.totalMismatch.printedMinor} · Lines ${item.totalMismatch.linesMinor}`
                : null,
              item.findingCount
                ? countLabel(item.findingCount, "finding")
                : null,
            ]}
          />
        ))}
      </ResultList>
    );
  },
};

const RENDERERS = {
  "entity.commands": entityCommands,
  "search.*": entityReads,
  "entity_read.get": entityReads,
  "entity_read.list": entityReads,
  "entity_read.search": entityReads,
  "purchase_import.commit": purchaseCommit,
  import_extracted_order: purchaseCommit,
  "purchase_import.mail_resolve": mailResolveTool,
  mail_resolve: mailResolveTool,
  propose_purchase_repair: finishTool,
  finish_investigation: finishTool,
  finish_run: finishTool,
  "browser.*": browserTool,
  "chrome.*": browserTool,
  open_page: browserTool,
  read_page: browserTool,
  inspect_order_page: browserTool,
  "product_enrichment_read.fetch_page_markdown": browserTool,
} satisfies Record<string, ToolRenderer>;

/** The renderer for `tool.action`, falling back to a `tool.*` registration. */
function toolRenderer(name: string): ToolRenderer | undefined {
  const key = [name, `${name.split(".")[0]}.*`].find((candidate) =>
    Object.hasOwn(RENDERERS, candidate),
  );
  // SAFETY: `Object.hasOwn` just proved `key` is one of the registry's keys.
  return key ? RENDERERS[key as keyof typeof RENDERERS] : undefined;
}

/** The tool transport can succeed while every order still needs review. */
export function traceTool(
  part: Extract<AgentConversationPart, { type: "tool" }>,
  live = false,
) {
  const call: ToolCall = {
    name: displayToolAction(part.toolName, part.input),
    input: part.input,
    output: part.output,
  };
  const presentation = toolPresentation(call.name);
  const failed = part.state === "output-error";
  const pending = part.state === "input-available";
  const renderer =
    part.state === "output-available" ? toolRenderer(call.name) : undefined;
  const attention = renderer?.attention?.(call);
  const headline = failed
    ? "Call failed"
    : pending
      ? live
        ? presentation.activeVerb
        : "No result"
      : (attention ?? presentation.verb);
  return {
    call,
    presentation,
    failed,
    pending,
    renderer,
    attention,
    headline,
    needsAttention: failed || !!attention,
  };
}

export function toolSummary(call: ToolCall): string | null {
  return toolRenderer(call.name)?.summary?.(call) ?? null;
}

const TOOL_PRESENTATIONS: Record<string, ToolPresentation> = {
  "search.global": {
    category: "search",
    verb: "Searched",
    activeVerb: "Searching",
    groupable: true,
    groupUnit: "query",
  },
  "search.similar": {
    category: "search",
    verb: "Compared similar",
    activeVerb: "Comparing",
    groupable: true,
    groupUnit: "query",
  },
  "entity_read.search": {
    category: "search",
    verb: "Searched",
    activeVerb: "Searching",
    groupable: true,
    groupUnit: "query",
  },
  "entity_read.get": {
    category: "read",
    verb: "Read",
    activeVerb: "Reading",
    groupable: true,
    groupUnit: "record",
  },
  "entity_read.list": {
    category: "read",
    verb: "Listed",
    activeVerb: "Listing",
    groupable: true,
    groupUnit: "list",
  },
  "entity_read.resolve": {
    category: "search",
    verb: "Resolved",
    activeVerb: "Resolving",
    groupable: true,
    groupUnit: "lookup",
  },
  "finance_read.match": {
    category: "search",
    verb: "Matched ledger",
    activeVerb: "Matching ledger",
    groupable: true,
    groupUnit: "match",
  },
  "product_enrichment_read.search": {
    category: "search",
    verb: "Searched catalog",
    activeVerb: "Searching catalog",
    groupable: true,
    groupUnit: "query",
  },
  "product_enrichment_read.fetch_page_markdown": {
    category: "browser",
    verb: "Fetched page",
    activeVerb: "Fetching page",
    groupable: false,
    groupUnit: "page",
  },
  "run_read.run_context": {
    category: "read",
    verb: "Loaded run context",
    activeVerb: "Loading run context",
    groupable: true,
    groupUnit: "read",
  },
  "run_read.repair_context": {
    category: "read",
    verb: "Loaded repair context",
    activeVerb: "Loading repair context",
    groupable: true,
    groupUnit: "read",
  },
  "run_read.repair_products": {
    category: "read",
    verb: "Read repair products",
    activeVerb: "Reading repair products",
    groupable: true,
    groupUnit: "read",
  },
  "run_read.product_candidates": {
    category: "search",
    verb: "Checked candidates",
    activeVerb: "Checking candidates",
    groupable: true,
    groupUnit: "lookup",
  },
  "image_read.status": {
    category: "photo",
    verb: "Checked image analysis",
    activeVerb: "Checking image analysis",
    groupable: true,
    groupUnit: "check",
  },
  "entity.create": {
    category: "write",
    verb: "Created",
    activeVerb: "Creating",
    groupable: false,
    groupUnit: "record",
  },
  "entity.update": {
    category: "write",
    verb: "Updated",
    activeVerb: "Updating",
    groupable: false,
    groupUnit: "record",
  },
  "entity.commands": {
    category: "write",
    verb: "Applied changes",
    activeVerb: "Applying changes",
    groupable: false,
    groupUnit: "batch",
  },
  "purchase_import.prepare": {
    category: "write",
    verb: "Prepared order",
    activeVerb: "Preparing order",
    groupable: false,
    groupUnit: "order",
  },
  "purchase_import.commit": {
    category: "write",
    verb: "Committed import",
    activeVerb: "Committing import",
    groupable: false,
    groupUnit: "import",
  },
  import_extracted_order: {
    category: "write",
    verb: "Imported order",
    activeVerb: "Importing order",
    groupable: false,
    groupUnit: "order",
  },
  "purchase_import.mail_resolve": {
    category: "write",
    verb: "Resolved email",
    activeVerb: "Resolving email",
    groupable: false,
    groupUnit: "email",
  },
  propose_purchase_repair: {
    category: "write",
    verb: "Proposed repair",
    activeVerb: "Proposing repair",
    groupable: false,
    groupUnit: "proposal",
  },
  finish_investigation: {
    category: "control",
    verb: "Finished investigation",
    activeVerb: "Finishing investigation",
    groupable: false,
    groupUnit: "summary",
  },
  finish_run: {
    category: "control",
    verb: "Finished run",
    activeVerb: "Finishing run",
    groupable: false,
    groupUnit: "summary",
  },
  save_order_page: {
    category: "write",
    verb: "Saved order page",
    activeVerb: "Saving order page",
    groupable: false,
    groupUnit: "page",
  },
  save_product_cover: {
    category: "write",
    verb: "Saved cover photo",
    activeVerb: "Saving cover photo",
    groupable: false,
    groupUnit: "photo",
  },
  link_products: {
    category: "write",
    verb: "Linked product",
    activeVerb: "Linking product",
    groupable: false,
    groupUnit: "link",
  },
  "run.propose_groups": {
    category: "photo",
    verb: "Proposed photo groups",
    activeVerb: "Proposing photo groups",
    groupable: false,
    groupUnit: "proposal",
  },
  claim_next_import_work: {
    category: "control",
    verb: "Claimed work",
    activeVerb: "Claiming work",
    groupable: false,
    groupUnit: "claim",
  },
  codemode: {
    category: "code",
    verb: "Ran script",
    activeVerb: "Running script",
    groupable: false,
    groupUnit: "script",
  },
};

export function toolPresentation(name: string): ToolPresentation {
  const exact = TOOL_PRESENTATIONS[name];
  if (exact) return exact;
  if (name.startsWith("search.") || name.includes("_search")) {
    return {
      category: "search",
      verb: "Searched",
      activeVerb: "Searching",
      groupable: true,
      groupUnit: "query",
    };
  }
  if (
    name.includes("_read.") ||
    name.endsWith(".get") ||
    name.endsWith(".list") ||
    name.endsWith(".status")
  ) {
    return {
      category: "read",
      verb: "Read",
      activeVerb: "Reading",
      groupable: true,
      groupUnit: "read",
    };
  }
  if (
    name.includes("browser") ||
    name.includes("chrome") ||
    name.includes("page") ||
    name.includes("screenshot")
  ) {
    return {
      category: "browser",
      verb: "Browsed",
      activeVerb: "Reading page",
      groupable: false,
      groupUnit: "page",
    };
  }
  if (name.includes("image") || name.includes("photo")) {
    return {
      category: "photo",
      verb: "Processed photo",
      activeVerb: "Processing photo",
      groupable: false,
      groupUnit: "photo",
    };
  }
  if (
    name.startsWith("entity.") ||
    name.includes("commit") ||
    name.includes("propose") ||
    name.includes("update") ||
    name.includes("create") ||
    name.includes("apply")
  ) {
    return {
      category: "write",
      verb: "Updated",
      activeVerb: "Updating",
      groupable: false,
      groupUnit: "change",
    };
  }
  const readable = humanizeKey(name.split(".").at(-1) ?? name);
  return {
    category: "other",
    verb: readable,
    activeVerb: readable,
    groupable: false,
    groupUnit: "call",
  };
}

const CLIENT_SHORTCODE_RE = new RegExp(
  `\\b(?:${PUBLIC_SHORTCODE_PREFIXES.join("|")})${SHORTCODE_BODY_PATTERN}\\b`,
  "gu",
);

/** Fallback shortcode extraction when a historical snapshot lacks server-side `refs[]`. */
export function fallbackToolRefs(
  call: ToolCall,
  limit = 4,
): AgentConversationEntityRef[] {
  const seen = new Set<string>();
  const out: AgentConversationEntityRef[] = [];
  const scan = (val: unknown, depth = 0) => {
    if (out.length >= limit || depth > 4 || val == null) return;
    if (typeof val === "string") {
      const exact = parseShortcode(val);
      if (exact) {
        if (!seen.has(exact.shortcode)) {
          seen.add(exact.shortcode);
          out.push({ entity: exact.type, id: exact.shortcode });
        }
        return;
      }
      if (val.length <= 800) {
        for (const match of val.matchAll(CLIENT_SHORTCODE_RE)) {
          if (out.length >= limit) break;
          const parsed = parseShortcode(match[0]);
          if (parsed && !seen.has(parsed.shortcode)) {
            seen.add(parsed.shortcode);
            out.push({ entity: parsed.type, id: parsed.shortcode });
          }
        }
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        if (out.length >= limit) break;
        scan(item, depth + 1);
      }
      return;
    }
    if (typeof val === "object") {
      for (const entry of Object.values(val)) {
        if (out.length >= limit) break;
        scan(entry, depth + 1);
      }
    }
  };
  scan(call.output);
  scan(call.input);
  return out;
}

function ResultList({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <ul aria-label={label} className="grid gap-0.5 text-xs">
      {children}
    </ul>
  );
}

function ResultRow({
  ok,
  primary,
  secondary,
  wrap,
}: {
  wrap?: boolean;
  ok?: boolean;
  primary: string;
  secondary: ReadonlyArray<string | null | undefined>;
}) {
  const detail = secondary.filter(Boolean).join(" · ");
  return (
    <li
      className={
        wrap
          ? "flex min-w-0 flex-wrap items-baseline gap-1.5"
          : "flex min-w-0 items-baseline gap-1.5"
      }
    >
      {ok === undefined ? null : ok ? (
        <CheckIcon
          aria-label="Succeeded"
          className="size-3 shrink-0 self-center text-positive"
        />
      ) : (
        <CloseIcon
          aria-label="Failed"
          className="size-3 shrink-0 self-center text-destructive"
        />
      )}
      <span
        className={
          wrap
            ? "min-w-0 font-medium break-all text-foreground"
            : "shrink-0 font-medium text-foreground"
        }
      >
        {primary}
      </span>
      {detail ? (
        <span
          title={wrap ? undefined : detail}
          className={
            wrap
              ? "min-w-0 text-muted-foreground"
              : "min-w-0 truncate text-muted-foreground"
          }
        >
          <ShortcodeProse>{detail}</ShortcodeProse>
        </span>
      ) : null}
    </li>
  );
}
