import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";
import { describe, expect, it } from "vite-plus/test";

import { mcpTestPrincipal } from "../testing/mcp-test-utils";
import {
  createKernelMcpActions,
  type KernelUnitRunner,
  type McpEntityExecutor,
  type McpEntityGetsExecutor,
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

describe("entity_read.get set-based batches", () => {
  const getResult = (entity: string, id: string) => ({
    action: "get" as const,
    entity,
    item: { id, name: `Synthetic ${entity} ${id}` },
  });

  function getHarness(options: { gets?: McpEntityGetsExecutor } = {}) {
    const singles: Array<{
      entity: string;
      id: string;
      detail: string | undefined;
    }> = [];
    const groups: Array<{
      entity: string;
      ids: string[];
      detail: string;
      selectionKind: string | null;
    }> = [];

    const execute: McpEntityExecutor = async (_context, command, detail) => {
      const id = "id" in command ? String(command.id) : "";
      singles.push({ entity: command.entity, id, detail });
      return getResult(command.entity, id);
    };

    const executeGets: McpEntityGetsExecutor = async (_context, group) => {
      groups.push({
        entity: group.entity,
        ids: group.items.map((item) => item.id),
        detail: group.detail,
        selectionKind: group.selection?.kind ?? null,
      });
      return group.items.map((item) =>
        item.id === "PRD-MISS"
          ? { ok: false as const, error: new Error("Synthetic missing") }
          : { ok: true as const, result: getResult(group.entity, item.id) },
      );
    };

    const actions = createKernelMcpActions(
      execute,
      undefined,
      options.gets ?? executeGets,
    );
    const run = (raw: unknown, principal = mcpTestPrincipal({})) =>
      actions.get.run(raw, principal, "entity_read.get");

    return { run, singles, groups };
  }

  it("groups same-entity gets with matching fields/detail into one set while keeping mixed items on per-item fallback", async () => {
    const test = getHarness();
    const output = (await test.run({
      items: [
        { entity: "product", id: "PRD-2AAA", resultDetail: "summary" },
        { entity: "vendor", id: "VEN-2AAA", resultDetail: "summary" },
        { entity: "product", id: "PRD-MISS", resultDetail: "summary" },
        { entity: "product", id: "PRD-2AAA", resultDetail: "summary" },
        { entity: "product", id: "PRD-2BBB", fields: ["name"] },
      ],
      resultDetail: "full",
    })) as {
      summary: { requested: number; succeeded: number; failed: number };
      results: Array<{
        index: number;
        status: string;
        reference?: string;
        item?: unknown;
      }>;
    };

    expect(test.groups).toEqual([
      {
        entity: "product",
        ids: ["PRD-2AAA", "PRD-MISS", "PRD-2AAA"],
        detail: "summary",
        selectionKind: null,
      },
    ]);
    expect(test.singles).toEqual([
      { entity: "vendor", id: "VEN-2AAA", detail: "summary" },
      { entity: "product", id: "PRD-2BBB", detail: "summary" },
    ]);
    expect(output.summary).toEqual({ requested: 5, succeeded: 4, failed: 1 });
    expect(output.results.map((r) => [r.index, r.status, r.reference])).toEqual(
      [
        [0, "succeeded", "PRD-2AAA"],
        [1, "succeeded", "VEN-2AAA"],
        [2, "failed", undefined],
        [3, "succeeded", "PRD-2AAA"],
        [4, "succeeded", "PRD-2BBB"],
      ],
    );
  });

  it("isolates an invalid requested field to its own index", async () => {
    const test = getHarness();
    const output = (await test.run({
      items: [
        { entity: "product", id: "PRD-2AAA", fields: ["name"] },
        { entity: "product", id: "PRD-2BBB", fields: ["noSuchField"] },
        { entity: "product", id: "PRD-2CCC", fields: ["name"] },
      ],
      resultDetail: "full",
    })) as {
      summary: { requested: number; succeeded: number; failed: number };
      results: Array<{ index: number; status: string; reference?: string }>;
    };

    expect(test.groups).toEqual([
      {
        entity: "product",
        ids: ["PRD-2AAA", "PRD-2CCC"],
        detail: "summary",
        selectionKind: "fields",
      },
    ]);
    expect(output.summary).toEqual({ requested: 3, succeeded: 2, failed: 1 });
    expect(output.results.map((r) => [r.index, r.status, r.reference])).toEqual(
      [
        [0, "succeeded", "PRD-2AAA"],
        [1, "failed", undefined],
        [2, "succeeded", "PRD-2CCC"],
      ],
    );
  });

  it("falls back to per-item execution for delegated principals", async () => {
    const test = getHarness();
    const delegated = {
      ...mcpTestPrincipal({}),
      delegation: {
        grantId: "grant-1",
        runId: "00000000-0000-0000-0000-000000000001",
      },
    };
    await test.run(
      {
        items: [
          { entity: "product", id: "PRD-2AAA" },
          { entity: "product", id: "PRD-2BBB" },
        ],
        resultDetail: "full",
      },
      delegated,
    );
    expect(test.groups).toEqual([]);
    expect(test.singles.map((s) => s.id)).toEqual(["PRD-2AAA", "PRD-2BBB"]);
  });

  it.each<[string, McpEntityGetsExecutor]>([
    ["declines", async () => null],
    [
      "fails on one record",
      async () => {
        throw new Error("Synthetic unreadable record");
      },
    ],
  ])("reads each item on its own when the set %s", async (_case, gets) => {
    const test = getHarness({ gets });
    await test.run({
      items: [
        { entity: "product", id: "PRD-2AAA" },
        { entity: "product", id: "PRD-2BBB" },
      ],
      resultDetail: "full",
    });
    expect(test.singles.map((s) => s.id)).toEqual(["PRD-2AAA", "PRD-2BBB"]);
  });
});

describe("entity_read.stored_record", () => {
  it("reads via the normal authorized full entity read, redacts orderStatusToken, and omits raw JSON", async () => {
    const calls: Array<{
      action: string;
      entity: string;
      id: string;
      detail: string | undefined;
    }> = [];
    const secretToken = "synthetic-order-status-token-9f8e7d";
    const execute: McpEntityExecutor = async (_context, command, detail) => {
      const id = "id" in command ? String(command.id) : "";
      calls.push({
        action: command.action,
        entity: command.entity,
        id,
        detail,
      });
      return {
        action: "get",
        entity: "shopOrder",
        item: {
          id,
          orderNumber: "SYN-1001",
          orderStatusToken: secretToken,
          orderStatusUrl: "https://shop.app/orders/synthetic-private",
          orderUrl: `https://example.test/orders/${secretToken}`,
          notes: `Synthetic note carrying ${secretToken}`,
          rawPayload: { nestedSecret: secretToken, raw: true },
          total: null,
        },
      };
    };

    const actions = createKernelMcpActions(execute);
    const output = await actions.storedRecord.run(
      { entity: "shopOrder", id: "SHO-2AAA" },
      mcpTestPrincipal({}),
    );

    expect(calls).toEqual([
      { action: "get", entity: "shopOrder", id: "SHO-2AAA", detail: "full" },
    ]);
    expect(output).toEqual({
      entity: "shopOrder",
      id: "SHO-2AAA",
      fields: {
        id: "SHO-2AAA",
        orderNumber: "SYN-1001",
        orderStatusToken: "Recorded",
        orderStatusUrl: "Recorded",
        orderUrl: "[Redacted]",
        notes: "Synthetic note carrying [Redacted]",
        total: null,
      },
      omitted: [{ field: "rawPayload", reason: "untyped-json" }],
    });
    const serialized = JSON.stringify(output);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain("nestedSecret");
  });
});
