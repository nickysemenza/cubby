import { describe, expect, it, vi } from "vite-plus/test";
import { subscriptionReplayTurn } from "./subscription-replay";

const parameters = {
  type: "object",
  properties: { order: { type: "string" } },
  required: ["order"],
  additionalProperties: false,
};
const lookup = {
  name: "lookup_order",
  description: "Look up a synthetic order",
};
const args = '{"order":"SYN-42"}';
const responseRequest = {
  instructions: "Read the synthetic order",
  input: [
    {
      type: "function_call_output",
      call_id: "call_source",
      output: "fixture SYN-42",
    },
  ],
  tools: [
    { ...lookup, type: "function", parameters },
    {
      type: "custom",
      name: "read_code",
      format: { type: "grammar", syntax: "lark", definition: 'start: "ok"' },
    },
  ],
};

async function events(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  return (await response.text())
    .split("\n")
    .flatMap((line) =>
      line.startsWith("data: ") ? [JSON.parse(line.slice(6))] : [],
    );
}

describe("subscription replay transport", () => {
  it.each(["additional_tools", "tool_search_output"])(
    "admits tools declared inside %s",
    async (type) => {
      const result = await events(
        await subscriptionReplayTurn(
          "/responses",
          {
            input: [{ type, tools: responseRequest.tools }],
          },
          async () => ({
            text: "",
            calls: [{ name: lookup.name, input: args }],
          }),
        ),
      );
      expect(result.at(-1).response.output[0].name).toBe(lookup.name);
    },
  );

  it("passes the full Responses request and returns native function and custom calls", async () => {
    const decide = vi.fn(async () => ({
      text: "",
      calls: [
        { name: lookup.name, input: args },
        { name: "read_code", input: "ok" },
      ],
    }));
    const signal = new AbortController().signal;
    const result = await events(
      await subscriptionReplayTurn(
        "/v1/responses",
        responseRequest,
        decide,
        signal,
      ),
    );
    expect(decide).toHaveBeenCalledWith(
      expect.stringContaining(JSON.stringify(responseRequest)),
      signal,
      ["lookup_order", "read_code"],
    );
    const completed = result.at(-1);
    expect(completed.type).toBe("response.completed");
    expect(completed.response.output).toEqual([
      expect.objectContaining({
        type: "function_call",
        name: lookup.name,
        arguments: args,
      }),
      expect.objectContaining({
        type: "custom_tool_call",
        name: "read_code",
        input: "ok",
      }),
    ]);
    expect(completed.response.output[0].call_id).not.toBe(
      completed.response.output[1].call_id,
    );
  });

  it("preserves the Messages tool schema and emits native blocks and stop reasons", async () => {
    const body = {
      system: "Read the synthetic order",
      messages: [{ role: "user", content: "fixture SYN-42" }],
      tools: [{ ...lookup, input_schema: parameters }],
    };
    const decide = vi.fn(async () => ({
      text: "Checking the order",
      calls: [{ name: lookup.name, input: args }],
    }));
    const response = await subscriptionReplayTurn("/v1/messages", body, decide);
    expect(await response.clone().text()).toContain(
      "event: content_block_delta",
    );
    expect(await events(response)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Checking the order" },
        }),
        expect.objectContaining({
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: args },
        }),
        expect.objectContaining({
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
        }),
      ]),
    );
    expect(decide).toHaveBeenCalledWith(
      expect.stringContaining(JSON.stringify(body)),
      expect.any(AbortSignal),
      expect.arrayContaining([lookup.name]),
    );
  });

  it("enforces the coordinator's sequential tool setting", async () => {
    const decide = vi.fn(async () => ({
      text: "",
      calls: [
        { name: lookup.name, input: args },
        { name: lookup.name, input: args },
      ],
    }));
    await expect(
      subscriptionReplayTurn(
        "/v1/responses",
        { ...responseRequest, parallel_tool_calls: false },
        decide,
      ),
    ).rejects.toThrow("parallel calls on a sequential turn");
    expect(decide).toHaveBeenCalledWith(
      expect.stringContaining("at most one tool call"),
      expect.any(AbortSignal),
      expect.arrayContaining([lookup.name]),
    );
  });

  it("emits a completed text-only response", async () => {
    const result = await events(
      await subscriptionReplayTurn(
        "/v1/responses",
        responseRequest,
        async () => ({
          text: "Finished",
          calls: [],
        }),
      ),
    );
    expect(result.at(-1).response.output).toEqual([
      expect.objectContaining({
        type: "message",
        content: [{ type: "output_text", text: "Finished", annotations: [] }],
      }),
    ]);
  });

  it("rejects unknown routes and malformed bodies before inference", async () => {
    const decide = vi.fn();
    expect(
      (
        await subscriptionReplayTurn(
          "/v1/chat/completions",
          responseRequest,
          decide,
        )
      ).status,
    ).toBe(404);
    expect(
      (await subscriptionReplayTurn("/v1/responses", {}, decide)).status,
    ).toBe(400);
    expect(decide).not.toHaveBeenCalled();
  });

  it.each([
    [{ name: "unlisted", input: args }, "outside the request"],
    [
      { name: lookup.name, input: "{missing" },
      "invalid JSON in function arguments",
    ],
    [{ name: lookup.name, input: "[]" }, "must be an object"],
  ])("refuses to emit invalid tool call %j", async (call, message) => {
    await expect(
      subscriptionReplayTurn("/responses", responseRequest, async () => ({
        text: "",
        calls: [call],
      })),
    ).rejects.toThrow(message);
  });
});
