import { describe, expect, it } from "vite-plus/test";

import { MAIL_YIELD_CONTINUATION } from "#web/src/domains/purchase-agent/server/service/work-item-context.ts";

import testModel from "./purchase-agent-test-model";

const configure = (steps: unknown[]) =>
  testModel.fetch(
    new Request("http://test-model.local/configure", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ steps }),
    }),
  );

const readViolations = async (): Promise<string[]> =>
  (await (
    await testModel.fetch(new Request("http://test-model.local/violations"))
  ).json()) as string[];

describe("purchase-agent-test-model finishNudgeViolation", () => {
  it("flags MAIL_YIELD_CONTINUATION after a pending browser command on Responses wire", async () => {
    await configure([
      {
        call: "browse-1",
        tool: "issue_browser_command",
        args: { url: "https://example.test/orders" },
      },
    ]);

    await testModel.fetch(
      new Request("http://test-model.local/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-test",
          input: [
            {
              type: "function_call_output",
              call_id: "browse-1",
              output: JSON.stringify({ status: "pending" }),
            },
            {
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: `${MAIL_YIELD_CONTINUATION} Current Email: {}`,
                },
              ],
            },
          ],
        }),
      }),
    );

    expect(await readViolations()).toEqual([
      "Finish nudge after a pending browser command",
    ]);
  });

  it("flags repeated MAIL_YIELD_CONTINUATION nudges without an intervening tool call on Messages wire", async () => {
    await configure([
      {
        call: "claim-1",
        tool: "claim_next_import_work",
        args: {},
      },
    ]);

    await testModel.fetch(
      new Request("http://test-model.local/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-test",
          messages: [
            {
              role: "user",
              content: `${MAIL_YIELD_CONTINUATION} First nudge`,
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "Still waiting." }],
            },
            {
              role: "user",
              content: `${MAIL_YIELD_CONTINUATION} Second nudge`,
            },
          ],
        }),
      }),
    );

    expect(await readViolations()).toEqual([
      "Repeated finish nudge without a new tool call",
    ]);
  });

  it("allows a single MAIL_YIELD_CONTINUATION after a non-browser tool output", async () => {
    await configure([
      {
        call: "claim-1",
        tool: "claim_next_import_work",
        args: {},
      },
    ]);

    await testModel.fetch(
      new Request("http://test-model.local/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-test",
          input: [
            {
              type: "function_call_output",
              call_id: "claim-1",
              output: JSON.stringify({ kind: "email" }),
            },
            {
              type: "message",
              role: "user",
              content: `${MAIL_YIELD_CONTINUATION} Continue batch.`,
            },
          ],
        }),
      }),
    );

    expect(await readViolations()).toEqual([]);
  });
});
