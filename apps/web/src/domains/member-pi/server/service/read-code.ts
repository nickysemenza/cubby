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
          execute: async (args, { signal }) => {
            signal.throwIfAborted();
            requireBudget();
            if (calls++ >= MAX_READS || !ports.takeCall()) {
              limit = "Code Mode reached its read call limit.";
              throw new Error(limit);
            }
            const request = recordRead.safeParse(args);
            if (!request.success)
              throw new Error("Use get with entity, id and explicit fields.");
            const { entity, id, fields } = request.data.input;
            const record = parseShortcode(id);
            if (record?.type !== entity || record.shortcode !== id)
              throw new Error(
                "Use a canonical shortcode for the named entity.",
              );
            if (!reversibleEditFields(entity, fields))
              throw new Error("These fields require the isolated extractor.");
            if (!(await ports.isLeased(id)))
              throw new Error(
                "The record is outside the current session lease.",
              );
            signal.throwIfAborted();
            requireBudget();
            const answer = await ports.call("entity_read", request.data);
            signal.throwIfAborted();
            requireBudget();
            if (!answer.ok)
              throw new Error("The session gate refused the read.");

            const item = answer.value.item;
            if (typeof item !== "object" || item === null)
              throw new Error("The scoped read did not return a record.");
            const values = selectedFields.parse(
              Object.fromEntries(
                fields.map((field) => [field, Reflect.get(item, field)]),
              ),
            );
            remainingBytes -= new TextEncoder().encode(
              JSON.stringify(values),
            ).byteLength;
            if (remainingBytes < 0) {
              limit = "Code Mode reached its read result limit.";
              throw new Error(limit);
            }
            return values;
          },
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
