import { describe, expect, it, vi } from "vite-plus/test";

import { runMemberPiReadCode } from "./read-code";

type Ports = Parameters<typeof runMemberPiReadCode>[1];
type Execute = (args: unknown) => unknown;

const request = {
  action: "get",
  input: { entity: "task", id: "TSK-2ABC", fields: ["name"] },
};
const checksRequest = {
  action: "record_checks",
  input: { id: "TSK-2ABC" },
};

function runWith(
  script: (read: Execute, tools: Record<string, Execute>) => Promise<unknown>,
  overrides: Partial<Ports> = {},
) {
  const call = vi.fn<Ports["call"]>(async (name) =>
    name === "activity_read"
      ? {
          ok: true,
          value: {
            entity: "task",
            id: "TSK-2ABC",
            href: "/tasks/TSK-2ABC",
            checks: ["task_due_date"],
            counts: {
              checks: 1,
              rows: 1,
              byExecutor: { automatic: 0, agent: 1, human: 0, external: 0 },
            },
            coverage: {
              complete: true,
              incompleteProjectCount: 0,
              incompleteDiagnosticSources: [],
              incompleteSources: [],
            },
          },
        }
      : {
          ok: true,
          value: {
            item: { name: "Synthetic task", notes: "Unrequested data" },
          },
        },
  );
  const result = runMemberPiReadCode(
    { code: "synthetic script" },
    {
      call,
      takeCall: () => true,
      isLeased: async (id) => id === request.input.id,
      sandbox: async ({ tools }) => ({
        execute: async () => {
          expect(tools?.map((tool) => tool.name)).toEqual([
            "mcp__cubby__entity_read",
            "mcp__cubby__entity_graph_read",
            "mcp__cubby__activity_read",
          ]);
          const byName = Object.fromEntries(
            (tools ?? []).map((tool) => [
              tool.name,
              (args: unknown) =>
                tool.execute(args, { signal: new AbortController().signal }),
            ]),
          );
          const read = byName.mcp__cubby__entity_read;
          if (!read) throw new Error("Missing synthetic read tool.");
          const value = await script(read, byName);
          return {
            ok: true,
            value: undefined,
            output: [{ type: "text", text: JSON.stringify(value) }],
            calls: [],
            storeWrites: { set: {}, delete: [] },
          };
        },
      }),
      ...overrides,
    },
  );
  return { result, call };
}

describe("Member Pi Code Mode reads", () => {
  it("returns only the requested fields through the session caller", async () => {
    const { result, call } = runWith(async (read) => read(request));
    await expect(result).resolves.toEqual({
      ok: true,
      value: { output: '{"name":"Synthetic task"}' },
    });
    expect(call).toHaveBeenCalledExactlyOnceWith("entity_read", request);
  });

  it("reads open Work checks for one leased record and refuses broad or stale activity reads", async () => {
    const isLeased = vi
      .fn<Ports["isLeased"]>()
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const { result, call } = runWith(
      async (_read, tools) => {
        const activity = tools.mcp__cubby__activity_read!;
        const checks = await activity(checksRequest);
        for (const args of [
          { action: "causes", input: {} },
          { action: "list", input: {} },
          { action: "record_checks", input: { id: "tsk-2abc" } },
          { action: "record_checks", input: { id: "TSK-2ABC", extra: true } },
          { action: "record_checks", input: { id: "TSK-3DEF" } },
          // Same record after lease closes mid-script.
          checksRequest,
        ]) {
          await expect(activity(args)).rejects.toThrow(/Use |outside /);
        }
        return checks;
      },
      { isLeased },
    );
    await expect(result).resolves.toEqual({
      ok: true,
      value: {
        output: expect.stringContaining('"checks":["task_due_date"]'),
      },
    });
    expect(call).toHaveBeenCalledExactlyOnceWith(
      "activity_read",
      checksRequest,
    );
  });

  it("refuses writes, broad reads, unleased IDs, and untrusted fields", async () => {
    const { result, call } = runWith(async (read) => {
      for (const args of [
        { ...request, action: "update" },
        { ...request, action: "list" },
        { ...request, input: { ...request.input, id: "TSK-3DEF" } },
        { ...request, input: { ...request.input, entity: "location" } },
        { ...request, input: { ...request.input, fields: ["notes"] } },
        { ...request, input: { ...request.input, fields: [] } },
        { ...request, input: { ...request.input, resultDetail: "full" } },
      ]) {
        await expect(read(args)).rejects.toThrow(/Use |require |outside /);
      }
      return null;
    });
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(call).not.toHaveBeenCalled();
  });

  it("checks the current lease before each nested read", async () => {
    const { result, call } = runWith(
      async (read) => {
        await read(request);
        await expect(read(request)).rejects.toThrow(/outside/);
        return null;
      },
      {
        isLeased: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
      },
    );
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("uses the shared turn budget even for parallel reads", async () => {
    const { result, call } = runWith(
      (read) => Promise.allSettled([read(request), read(request)]),
      { takeCall: vi.fn().mockReturnValueOnce(true).mockReturnValue(false) },
    );
    await expect(result).resolves.toEqual({
      ok: false,
      error: "Code Mode reached its read call limit.",
    });
    expect(call.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("discards the script output when cumulative read results exceed the budget", async () => {
    const { result } = runWith(
      async (read) => {
        await read(request);
        await expect(read(request)).rejects.toThrow(/read result limit/);
        return "partial output";
      },
      {
        call: async () => ({
          ok: true,
          value: { item: { name: "a".repeat(20_000) } },
        }),
      },
    );
    await expect(result).resolves.toEqual({
      ok: false,
      error: "Code Mode reached its read result limit.",
    });
  });

  it("fails closed when the sandbox is unavailable", async () => {
    const { result, call } = runWith(async () => null, { sandbox: undefined });
    await expect(result).resolves.toEqual({
      ok: false,
      error: "Code Mode reads are unavailable.",
    });
    expect(call).not.toHaveBeenCalled();
  });
});
