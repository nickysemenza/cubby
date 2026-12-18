import { CUBBY_MCP_SCRIPT_READS } from "@cubby/schemas/mcp-tools";
import { reversibleEditFields } from "@cubby/schemas/member-pi";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

import type {
  DynamicWorkerCodemodeSandbox,
  DynamicWorkerCodemodeSandboxOptions,
} from "~/server/mcp/dynamic-worker-sandbox";
import type { CubbyToolAnswer } from "~/server/mcp/member-pi-client";

const MAX_SOURCE = 8_000;
const MAX_READS = 8;
const WALL_MS = 5_000;
const MAX_READ_BYTES = 32_000;
const MAX_OUTPUT = 2_400;

const source = z.strictObject({ code: z.string().min(1).max(MAX_SOURCE) });
const recordRead = z.strictObject({
  action: z.literal("get"),
  input: z.strictObject({
    entity: z.string().max(40),
    id: z.string().max(40),
    fields: z.array(z.string().max(40)).min(1).max(8),
  }),
});
const traceRead = z.strictObject({
  action: z.literal("trace"),
  input: z.strictObject({
    id: z.string().max(40),
    referencesOnly: z.literal(true),
  }),
});
const recordChecksRead = z.strictObject({
  action: z.literal("record_checks"),
  input: z.strictObject({
    id: z.string().max(40),
  }),
});
const readSchemas = {
  entity_read: recordRead,
  entity_graph_read: traceRead,
  activity_read: recordChecksRead,
} as const;
type MemberPiReadTool = keyof typeof readSchemas;
const scriptReads = new Set<string>(CUBBY_MCP_SCRIPT_READS);
const selectedFields = z.record(z.string(), z.string().nullable());

export type MemberPiReadSandbox = (
  options: Omit<DynamicWorkerCodemodeSandboxOptions, "loader">,
) => Promise<Pick<DynamicWorkerCodemodeSandbox, "execute">>;

export async function runMemberPiReadCode(
  input: unknown,
  ports: {
    sandbox?: MemberPiReadSandbox;
    takeCall(): boolean;
    isLeased(id: string): Promise<boolean>;
    // This caller is bound to the current session's gated principal.
    call(name: string, args: Record<string, unknown>): Promise<CubbyToolAnswer>;
  },
): Promise<CubbyToolAnswer> {
  const parsed = source.safeParse(input);
  if (!parsed.success)
    return { ok: false, error: "Expected a script of 1 to 8,000 characters." };
  if (!ports.sandbox || !scriptReads.has("entity_read.get"))
    return { ok: false, error: "Code Mode reads are unavailable." };

  const deadline = Date.now() + WALL_MS;
  let finished = false;
  let limit: string | undefined;
  let calls = 0;
  let remainingBytes = MAX_READ_BYTES;
  function requireBudget() {
    if (finished || Date.now() >= deadline)
      limit ??= "Code Mode reached its deadline.";
    if (limit) throw new Error(limit);
  }

  async function read(
    name: MemberPiReadTool,
    args: unknown,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    requireBudget();
    if (calls++ >= MAX_READS || !ports.takeCall()) {
      limit = "Code Mode reached its read call limit.";
      throw new Error(limit);
    }
    const request = readSchemas[name].safeParse(args);
    if (!request.success || !scriptReads.has(`${name}.${request.data.action}`))
      throw new Error("Use a supported scoped read and explicit fields.");
    const { id } = request.data.input;
    const record = parseShortcode(id);
    if (
      !record ||
      record.shortcode !== id ||
      ("entity" in request.data.input &&
        request.data.input.entity !== record.type)
    )
      throw new Error("Use a canonical shortcode for the named entity.");
    if (
      "fields" in request.data.input &&
      !reversibleEditFields(record.type, request.data.input.fields)
    )
      throw new Error("These fields require the isolated extractor.");
    if (!(await ports.isLeased(id)))
      throw new Error("The record is outside the current session lease.");
    signal.throwIfAborted();
    requireBudget();
    const answer = await ports.call(name, request.data);
    signal.throwIfAborted();
    requireBudget();
    if (!answer.ok) throw new Error("The session gate refused the read.");
    let values = answer.value;
    if ("fields" in request.data.input) {
      const item = answer.value.item;
      if (typeof item !== "object" || item === null)
        throw new Error("The scoped read did not return a record.");
      values = selectedFields.parse(
        Object.fromEntries(
          request.data.input.fields.map((field) => [
            field,
            Reflect.get(item, field),
          ]),
        ),
      );
    }
    remainingBytes -= new TextEncoder().encode(
      JSON.stringify(values),
    ).byteLength;
    if (remainingBytes < 0) {
      limit = "Code Mode reached its read result limit.";
      throw new Error(limit);
    }
    return values;
  }
  try {
    const sandbox = await ports.sandbox({
      timeoutMs: WALL_MS,
      cpuMs: 500,
      subRequests: 32,
      fence: requireBudget,
      tools: [
        {
          name: "mcp__cubby__entity_read",
          description: "Get selected plain-text fields on one leased record.",
          execute: (args, { signal }) => read("entity_read", args, signal),
        },
        {
          name: "mcp__cubby__entity_graph_read",
          description: "Trace saved evidence by shortcode for a leased record.",
          execute: (args, { signal }) =>
            read("entity_graph_read", args, signal),
        },
        {
          name: "mcp__cubby__activity_read",
          description:
            "Read open Work check keys, counts, coverage and Cubby link for one leased record.",
          execute: (args, { signal }) => read("activity_read", args, signal),
        },
      ],
    });
    requireBudget();
    const result = await sandbox.execute(parsed.data.code, {
      timeoutMs: deadline - Date.now(),
    });
    requireBudget();
    if (!result.ok)
      return { ok: false, error: result.error.message.slice(0, MAX_OUTPUT) };

    let output = "";
    for (const entry of result.output) {
      if (entry.type !== "text")
        return { ok: false, error: "Code Mode accepts only text output." };
      output += (output ? "\n" : "") + entry.text;
      if (output.length > MAX_OUTPUT)
        return { ok: false, error: "Code Mode reached its output limit." };
    }
    return { ok: true, value: { output } };
  } catch {
    return {
      ok: false,
      error: limit ?? "Code Mode could not complete the read.",
    };
  } finally {
    finished = true;
  }
}
