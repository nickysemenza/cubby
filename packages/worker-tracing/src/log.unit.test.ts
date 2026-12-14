import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createLogger,
  getLogContext,
  isStructuredLogPayload,
  originalLoggedError,
  setLogContext,
  setLogObserver,
  withLogContext,
} from "./log";

const sink = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

describe("createLogger", () => {
  it("keeps native error diagnostics in the JSON consumed by Workers logs", () => {
    const out = sink();
    const driver = Object.assign(new Error("constraint failed"), {
      code: "23505",
    });
    const error = Object.assign(new Error("Failed query", { cause: driver }), {
      query: "select * from example where label = $1",
      params: ["synthetic fixture"],
    });
    createLogger("request", {}, out).error("failed", { error });
    expect(originalLoggedError(out.error.mock.calls[0]?.[0].error)).toBe(error);
    const payload = JSON.stringify(out.error.mock.calls[0]?.[0]);
    expect(JSON.parse(payload)).toMatchObject({
      error: {
        name: "Error",
        message: "Failed query",
        stack: expect.stringContaining("Failed query"),
        cause: { message: "constraint failed", code: "23505" },
        query: "select * from example where label = $1",
        params: ["synthetic fixture"],
      },
    });
  });

  it("scrubs credentials through nested diagnostics without dropping SQL parameters", () => {
    const out = sink();
    const error = new Error("Authorization: Bearer synthetic-token-0000", {
      cause: new Error("postgres://user:synthetic-password@db.invalid/example"),
    });
    createLogger("request", { token: "synthetic-token-0000" }, out).warn(
      "failed",
      {
        errors: [error],
        params: ["synthetic fixture"],
        headers: {
          authorization: "Bearer synthetic-token-0000",
          "x-api-key": "synthetic-token-0000",
        },
        clientSecret: "synthetic-token-0000",
      },
    );
    const payload = JSON.stringify(out.warn.mock.calls[0]?.[0]);
    expect(payload).not.toContain("synthetic-token");
    expect(payload).not.toContain("synthetic-password");
    expect(payload).toContain("synthetic fixture");
    expect(payload).toContain("[REDACTED]");
  });

  it("scrubs credentials when an exception is logged as the message", () => {
    const out = sink();
    createLogger("request", {}, out).error(
      "upstream failed: Bearer synthetic-token-0000",
    );
    expect(out.error).toHaveBeenCalledWith({
      message: "[request] upstream failed: Bearer [REDACTED]",
      scope: "request",
      level: "error",
    });
  });

  it("bounds wide diagnostic collections while keeping complete SQL diagnostics", () => {
    const out = sink();
    const message = `Failed query: ${"synthetic SQL ".repeat(300)}`;
    createLogger("request", {}, out).error(message, {
      error: new Error(message),
      params: Array.from({ length: 10_000 }, () => "synthetic fixture"),
    });
    expect(out.error.mock.calls[0]?.[0].message).toBe(`[request] ${message}`);
    const fields = out.error.mock.calls[0]?.[0];
    expect(fields.error.message).toBe(message);
    expect(fields.params.length).toBeLessThanOrEqual(1001);
    expect(fields.params.at(-1)).toBe("[Truncated]");
  });

  it("logs cyclic aggregate causes and hostile getters without replacing the failure", () => {
    const out = sink();
    const error = new AggregateError(
      [new Error("nested failure")],
      "outer failure",
    );
    error.cause = error;
    Object.defineProperty(error, "unreadable", {
      enumerable: true,
      get() {
        throw new Error("getter failed");
      },
    });
    expect(() =>
      createLogger("request", {}, out).error("failed", { error }),
    ).not.toThrow();
    expect(() => JSON.stringify(out.error.mock.calls[0]?.[0])).not.toThrow();
    expect(JSON.stringify(out.error.mock.calls[0]?.[0])).toContain(
      "nested failure",
    );
  });

  afterEach(() => {
    setLogObserver(null);
  });

  it("merges implicit async context, enriches via setLogContext, and isolates nested scopes", async () => {
    const out = sink();
    const logger = createLogger("worker", { component: "http" }, out);

    await withLogContext({ requestId: "req-1", route: "/items" }, async () => {
      setLogContext({ userId: "usr-1" });
      expect(getLogContext()).toEqual({
        requestId: "req-1",
        route: "/items",
        userId: "usr-1",
      });

      await Promise.all([
        withLogContext({ operation: "op.a" }, async () => {
          await Promise.resolve();
          logger.info("running a");
        }),
        withLogContext({ operation: "op.b" }, async () => {
          await Promise.resolve();
          logger.info("running b", { route: "/override" });
        }),
      ]);

      expect(getLogContext()?.operation).toBeUndefined();
    });

    expect(out.info.mock.calls).toEqual([
      [
        {
          requestId: "req-1",
          route: "/items",
          userId: "usr-1",
          operation: "op.a",
          component: "http",
          message: "[worker] running a",
          scope: "worker",
          level: "info",
        },
      ],
      [
        {
          requestId: "req-1",
          route: "/override",
          userId: "usr-1",
          operation: "op.b",
          component: "http",
          message: "[worker] running b",
          scope: "worker",
          level: "info",
        },
      ],
    ]);
  });

  it("forwards structured entries to setLogObserver without breaking logging on observer errors", () => {
    const out = sink();
    const seen: Array<{ level: string; text: string; hasRawError: boolean }> =
      [];
    const logger = createLogger("db", {}, out);

    setLogObserver((entry) => {
      seen.push({
        level: entry.level,
        text: entry.text,
        hasRawError: entry.rawError instanceof Error,
      });
      // Recursive logging inside an observer must not loop, and throws must be swallowed.
      logger.debug("reentrant");
      throw new Error("observer boom");
    });

    logger.error("query failed", { error: new Error("synthetic") });
    expect(out.error).toHaveBeenCalledTimes(1);
    expect(isStructuredLogPayload(out.error.mock.calls[0]?.[0])).toBe(true);
    expect(isStructuredLogPayload({ message: "plain console object" })).toBe(
      false,
    );
    expect(seen).toEqual([
      { level: "error", text: "[db] query failed", hasRawError: true },
    ]);
  });
});
