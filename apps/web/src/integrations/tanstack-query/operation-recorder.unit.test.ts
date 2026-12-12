import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { OperationResult } from "~/lib/operation-result";

import { operationCall, overrideOperationDispatch } from "./operation-call";
import {
  overrideOperationConsole,
  redactOperationInput,
} from "./operation-recorder";

// Synthetic only: an invented key.
const SYNTHETIC_KEY = "synthetic-parcel-key-0123456789abcdef";

let restore = () => {};
afterEach(() => {
  restore();
  restore = () => {};
  vi.restoreAllMocks();
});

// Failure mode: a pasted provider key reaches the browser console or a trace.
describe("operation recorder", () => {
  it("never writes a parcel.connect API key to the console sink", async () => {
    // The console sink is live only for the browser query logger; force it on.
    const restoreConsole = overrideOperationConsole(true);
    const logged: unknown[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logged.push(args);
    });
    vi.spyOn(console, "error").mockImplementation((...args) => {
      logged.push(args);
    });
    const dispatch = vi.fn(async (): Promise<OperationResult<null>> => ({
      ok: true,
      data: null,
    }));
    const restoreDispatch = overrideOperationDispatch(dispatch);
    restore = () => {
      restoreDispatch();
      restoreConsole();
    };
    const connect = operationCall<{ apiKey: string }, null>({
      operation: "parcel.connect",
      kind: "mutation",
      parse: () => null,
    });

    await connect.call({ apiKey: SYNTHETIC_KEY });

    // The dispatched input keeps the key; only the observed copy is scrubbed.
    expect(dispatch).toHaveBeenCalledWith(
      "parcel.connect",
      { apiKey: SYNTHETIC_KEY },
      expect.anything(),
    );
    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify(logged)).not.toContain(SYNTHETIC_KEY);
    expect(JSON.stringify(logged)).toContain("[redacted]");
  });

  it("redacts credential-named keys at any depth", () => {
    expect(
      redactOperationInput({
        apiKey: "a",
        nested: { password: "b", access_token: "c", refreshToken: "d" },
        list: [{ secret: "e", label: "kept" }],
        token: "f",
      }),
    ).toEqual({
      apiKey: "[redacted]",
      nested: {
        password: "[redacted]",
        access_token: "[redacted]",
        refreshToken: "[redacted]",
      },
      list: [{ secret: "[redacted]", label: "kept" }],
      token: "[redacted]",
    });
  });
});
