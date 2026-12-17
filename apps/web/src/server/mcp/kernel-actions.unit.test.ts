import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";
import { describe, expect, it } from "vite-plus/test";

import { mcpTestPrincipal } from "../testing/mcp-test-utils";
import {
  createKernelMcpActions,
  type KernelUnitRunner,
  type McpEntityExecutor,
  type McpEntityUpdatesExecutor,
} from "./kernel-actions";

const ids = ["PUR-ABCD", "PUR-BCDE", "PUR-CDEF"];
const updates = ids.map((id, index) => ({
  action: "update",
  entity: "purchase",
  id,
  data: { notes: `Synthetic note ${index}` },
}));

const updateResult = (command: { entity: string; id?: string }) => ({
  action: "update",
  entity: command.entity,
  item: { id: command.id ?? "PUR-ZZZZ", notes: "Synthetic saved" },
  appliedFields: ["notes"],
  sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
});

function harness(
  options: {
    updates?: McpEntityUpdatesExecutor | null;
    failUnit?: boolean;
  } = {},
) {
  const singles: { id: string | undefined; detail: string | undefined }[] = [];
  const sets: { ids: string[]; detail: string }[] = [];
  const units: { operation: string; input: unknown }[] = [];
  const execute: McpEntityExecutor = async (_context, command, detail) => {
    const id = "id" in command ? String(command.id) : undefined;
    singles.push({ id, detail });
    return updateResult({ entity: command.entity, id });
  };
  const executeUpdates: McpEntityUpdatesExecutor = async (
    _context,
    commands,
    detail,
  ) => {
    sets.push({
      ids: commands.map((command) => ("id" in command ? command.id : "")),
      detail,
    });
    return commands.map((command, index) =>
      index === 1
        ? { ok: false as const, error: new Error("Synthetic refusal") }
        : {
            ok: true as const,
            result: updateResult({
              entity: command.entity,
              id: "id" in command ? command.id : undefined,
            }),
          },
    );
  };
  const runUnit: KernelUnitRunner = async (
    operation,
    input,
    principal,
    run,
  ) => {
    units.push({ operation, input });
    const set =
      typeof input === "object" && input !== null && "commands" in input;
    if (options.failUnit && set) throw new Error("Synthetic unit failure");
    return run(principal);
  };
  const actions = createKernelMcpActions(
    execute,
    options.updates === null ? undefined : (options.updates ?? executeUpdates),
  );
  const run = (
    raw: { commands: unknown[]; resultDetail: "summary" | "full" },
    headers = new Headers(),
  ) =>
    actions.commands.run(
      raw,
      mcpTestPrincipal({ headers }),
      "entity.commands",
      undefined,
      runUnit,
    );
  return { run, singles, sets, units };
}

const statuses = (output: unknown) =>
  (output as { results: { status: string; reference?: string }[] }).results.map(
    (result) => result.reference ?? result.status,
  );

describe("entity.commands set-based updates", () => {
  it("runs independent updates of one entity as one unit, keeping each outcome", async () => {
    const test = harness();
    const output = await test.run({
      commands: updates,
      resultDetail: "summary",
    });
    expect(test.sets).toEqual([{ ids, detail: "reference" }]);
    expect(test.singles).toEqual([]);
    expect(test.units).toEqual([
      {
        operation: "entity.update",
        input: { action: "update", entity: "purchase", commands: updates },
      },
    ]);
    expect(statuses(output)).toEqual([ids[0], "failed", ids[2]]);
    expect(output).toMatchObject({
      summary: { requested: 3, succeeded: 2, failed: 1 },
      results: [
        { index: 0, status: "succeeded", reference: ids[0] },
        {
          index: 1,
          status: "failed",
          error: { message: expect.stringContaining("Synthetic refusal") },
        },
        { index: 2, status: "succeeded", reference: ids[2] },
      ],
    });
  });

  it("publishes full items from the set exactly as single updates would", async () => {
    const test = harness();
    const output = await test.run({ commands: updates, resultDetail: "full" });
    expect(test.sets).toEqual([{ ids, detail: "full" }]);
    expect(output).toMatchObject({
      results: [
        {
          index: 0,
          status: "succeeded",
          reference: ids[0],
          item: updateResult({ entity: "purchase", id: ids[0] }),
        },
        { index: 1, status: "failed" },
        {
          index: 2,
          status: "succeeded",
          item: updateResult({ entity: "purchase", id: ids[2] }),
        },
      ],
    });
  });

  it.each([
    {
      scenario: "an Idempotency-Key that stores per-command receipts",
      commands: updates,
      headers: new Headers({ "idempotency-key": "synthetic-batch" }),
      detail: undefined,
    },
    {
      scenario: "mixed entities",
      commands: [
        ...updates.slice(0, 2),
        {
          action: "update",
          entity: "vendor",
          id: "VEN-ABCD",
          data: { notes: "Synthetic" },
        },
      ],
      detail: "reference",
    },
    {
      scenario: "a repeated target",
      commands: [updates[0]!, updates[1]!, updates[0]!],
      detail: "reference",
    },
  ])(
    "runs each command on its own for $scenario",
    async ({ commands, headers, detail }) => {
      const test = harness();
      await test.run({ commands, resultDetail: "summary" }, headers);
      expect(test.sets).toEqual([]);
      expect(test.singles).toHaveLength(commands.length);
      expect(test.singles.every((call) => call.detail === detail)).toBe(true);
    },
  );

  it("runs each command on its own when the set declines", async () => {
    const test = harness({ updates: async () => null });
    const output = await test.run({
      commands: updates,
      resultDetail: "summary",
    });
    expect(test.singles.map((call) => call.id)).toEqual(ids);
    expect(statuses(output)).toEqual(ids);
  });

  it("fails every command when the unit itself fails", async () => {
    const test = harness({ failUnit: true });
    const output = await test.run({
      commands: updates,
      resultDetail: "summary",
    });
    expect(test.singles).toEqual([]);
    expect(output).toMatchObject({
      summary: { requested: 3, succeeded: 0, failed: 3 },
    });
  });

  it("offers no set to a synthetic executor without one", async () => {
    const test = harness({ updates: null });
    await test.run({ commands: updates, resultDetail: "summary" });
    expect(test.sets).toEqual([]);
    expect(test.singles.map((call) => call.id)).toEqual(ids);
  });
});
