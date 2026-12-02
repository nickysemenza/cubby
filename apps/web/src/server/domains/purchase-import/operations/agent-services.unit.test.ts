/**
 * Failures: one pool-slot timeout during frontier admission fails the whole
 * coordinator Run; a final database failure reaches the coordinator without
 * its Postgres cause (Workers RPC keeps only the message).
 */
import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import { readPublicSellerPage } from "../service/public-page";
import { admissionRead } from "./agent-services";

const queryFailure = (code: string, message: string) =>
  new Error('Failed query: select "purpose" from "Run"', {
    cause: Object.assign(new Error(message), { code }),
  });
const noWait = async () => undefined;

describe("admissionRead", () => {
  it("retries a pool-slot timeout", async () => {
    let calls = 0;
    const result = await admissionRead(async () => {
      calls += 1;
      if (calls < 3)
        throw queryFailure(
          "58000",
          "Timed out while waiting for an open slot in the pool.",
        );
      return "admitted";
    }, noWait);
    expect(result).toBe("admitted");
    expect(calls).toBe(3);
  });

  it("names the Postgres cause of a failure it does not retry", async () => {
    let calls = 0;
    const failure = await admissionRead(async () => {
      calls += 1;
      throw queryFailure("42P01", 'relation "Run" does not exist');
    }, noWait).catch((error: unknown) => error);
    expect(calls).toBe(1);
    expect(String(failure)).toContain(
      'cause: 42P01 relation "Run" does not exist',
    );
  });

  // Regression (2026-11-09): a pool timeout without a SQLSTATE reached the
  // coordinator as a bare "Failed query" refusal and failed the Run for good.
  it("marks a database fault without a SQLSTATE and keeps refusals plain", async () => {
    const fault = await admissionRead(async () => {
      throw new DrizzleQueryError(
        'select "retiredAt" from "Run"',
        [],
        new Error("timeout exceeded when trying to connect"),
      );
    }, noWait).catch((error: unknown) => error);
    expect(String(fault)).toMatch(
      /Admission database fault: Failed query[\s\S]*cause: timeout exceeded/,
    );
    const refusal = await admissionRead(async () => {
      throw new Error("Run is no longer executable.");
    }, noWait).catch((error: unknown) => error);
    expect(String(refusal)).toBe("Error: Run is no longer executable.");
  });
});

describe("Research page admission", () => {
  it("refuses a nonpublic DNS answer and private URL components before connecting", async () => {
    const resolve = async () => ["1.1.1.1", "10.0.0.1"];
    await expect(
      readPublicSellerPage("https://seller.test/", resolve),
    ).rejects.toThrow(/public address/);
    await expect(
      readPublicSellerPage("https://seller.test/?order=synthetic", resolve),
    ).rejects.toThrow(/private path or query/);
  });

  it("checks DNS again before following a seller's redirect", async () => {
    const resolve = vi.fn(async (host: string) =>
      host === "seller.test" ? ["1.1.1.1"] : ["127.0.0.1"],
    );
    const read = vi.fn(async () =>
      Buffer.from(
        "HTTP/1.0 301 Moved\r\nLocation: https://www.seller.test/\r\n\r\n",
      ),
    );
    await expect(
      readPublicSellerPage("https://seller.test/", resolve, read),
    ).rejects.toThrow(/public address/);
    expect(resolve.mock.calls).toEqual([["seller.test"], ["www.seller.test"]]);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      "1.1.1.1",
      "seller.test",
      expect.any(AbortSignal),
    );
  });
});
