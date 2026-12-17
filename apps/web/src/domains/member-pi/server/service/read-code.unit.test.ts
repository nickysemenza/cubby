import { describe, expect, it, vi } from "vite-plus/test";

import { runMemberPiReadCode } from "./read-code";

type Ports = Parameters<typeof runMemberPiReadCode>[1];
type Execute = (args: unknown) => unknown;

const request = {
  action: "get",
  input: { entity: "task", id: "TSK-2ABC", fields: ["name"] },
};

function runWith(
  script: (read: Execute) => Promise<unknown>,
  overrides: Partial<Ports> = {},
) {
  const call = vi.fn<Ports["call"]>(async () => ({
    ok: true,
    value: { item: { name: "Synthetic task", notes: "Unrequested data" } },
  }));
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
          ]);
          const tool = tools?.[0];
          if (!tool) throw new Error("Missing synthetic read tool.");
          const value = await script((args) =>
            tool.execute(args, { signal: new AbortController().signal }),
          );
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
