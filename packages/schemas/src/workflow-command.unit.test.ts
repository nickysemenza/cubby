import { describe, expect, it } from "vite-plus/test";

import {
  workflowCommandBody,
  type WorkflowCommandRequest,
} from "./workflow-command";

function makeRequest(
  body: WorkflowCommandRequest["body"],
  bindings?: Record<string, string>,
): WorkflowCommandRequest {
  return {
    kind: "operation",
    operation: "synthetic.action",
    body,
    bindings,
  };
}

describe("workflowCommandBody", () => {
  it("applies valid nested object and array operand bindings", () => {
    const result = workflowCommandBody(
      makeRequest(
        { items: [{ amount: 0 }, { amount: 1 }], options: { confirm: false } },
        { amount: "items.1.amount", confirm: "options.confirm" },
      ),
      { amount: 42, confirm: "true" },
      ["confirm"],
    );
    expect(result).toEqual({
      items: [{ amount: 0 }, { amount: 42 }],
      options: { confirm: true },
    });
  });

  it("rejects prototype-polluting object path segments", () => {
    for (const badPath of [
      "__proto__.polluted",
      "constructor.prototype.polluted",
      "nested.__proto__",
      "nested.constructor",
      "nested.prototype",
    ]) {
      expect(() =>
        workflowCommandBody(makeRequest({ nested: {} }, { target: badPath }), {
          target: "bad",
        }),
      ).toThrow(/Invalid command operand path/u);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("rejects non-numeric, negative, and fractional array indices", () => {
    for (const badPath of [
      "items.foo",
      "items.NaN",
      "items.-1",
      "items.1.5",
      "items.01",
      "items.foo.name",
    ]) {
      expect(() =>
        workflowCommandBody(
          makeRequest({ items: [{ name: "a" }] }, { target: badPath }),
          { target: "x" },
        ),
      ).toThrow(/Invalid command operand path/u);
    }
  });
});
