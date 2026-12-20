import {
  parseToolCallArguments,
  validateToolArguments,
} from "@earendil-works/pi-ai";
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
      [],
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
      [],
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
      [],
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

  it.each(["/responses", "/messages"])(
    "leaves argument parsing and refusal to Pi on %s",
    async (path) => {
      async function replay(input: string) {
        const result = await events(
          await subscriptionReplayTurn(
            path,
            path === "/responses"
              ? responseRequest
              : {
                  messages: [{ role: "user", content: "fixture" }],
                  tools: [{ ...lookup, input_schema: parameters }],
                },
            async () => ({ text: "", calls: [{ name: lookup.name, input }] }),
          ),
        );
        const raw =
          path === "/responses"
            ? result.at(-1).response.output[0].arguments
            : result.find((event) => event.delta?.type === "input_json_delta")
                .delta.partial_json;
        expect(raw).toBe(input);
        return () =>
          validateToolArguments(
            { ...lookup, parameters },
            {
              type: "toolCall",
              id: "test",
              name: lookup.name,
              ...parseToolCallArguments(raw),
            },
          );
      }
      const repaired = await replay('{"order":"SYN\n42"}');
      expect(repaired()).toEqual({ order: "SYN\n42" });
      expect(await replay('{"order":"SYN-42"')).toThrow("Invalid arguments");
      expect(await replay("[]")).toThrow("Invalid arguments");
    },
  );

  it("refuses to emit an unlisted tool", async () => {
    await expect(
      subscriptionReplayTurn("/responses", responseRequest, async () => ({
        text: "",
        calls: [{ name: "unlisted", input: args }],
      })),
    ).rejects.toThrow("outside the request");
  });
});

describe("replay vision", () => {
  const first = {
    type: "input_image",
    image_url: "data:image/webp;base64,YWJj",
    detail: "auto",
  };
  const second = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "ZGVm" },
  };
  it.each([
    [
      "responses",
      {
        input: [
          { role: "user", content: [first] },
          {
            type: "function_call_output",
            output: [
              { type: "input_text", text: "second" },
              { ...first, image_url: "data:image/png;base64,ZGVm" },
            ],
          },
        ],
      },
    ],
    [
      "messages",
      {
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/webp",
                  data: "YWJj",
                },
              },
              {
                type: "tool_result",
                content: [{ type: "text", text: "second" }, second],
              },
            ],
          },
        ],
      },
    ],
  ] as const)(
    "delivers %s user and tool pixels in transcript order",
    async (wire, body) => {
      const original = JSON.stringify(body);
      const decide = vi.fn(async () => ({ text: "ok", calls: [] }));
      await events(await subscriptionReplayTurn("/v1/" + wire, body, decide));
      expect(decide).toHaveBeenCalledWith(
        expect.stringMatching(/attachment 1.*second.*attachment 2/u),
        expect.any(AbortSignal),
        [],
        [
          { extension: "webp", bytes: Buffer.from("abc") },
          { extension: "png", bytes: Buffer.from("def") },
        ],
      );
      expect(JSON.stringify(decide.mock.calls)).not.toMatch(/YWJj|ZGVm/u);
      expect(JSON.stringify(body)).toBe(original);
    },
  );
  it("leaves image-shaped schema examples and text inside the transcript", async () => {
    const body = {
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: JSON.stringify(first) }],
        },
      ],
      tools: [{ name: "lookup", parameters: { examples: [first] } }],
    };
    const decide = vi.fn(async () => ({ text: "ok", calls: [] }));
    await events(await subscriptionReplayTurn("/responses", body, decide));
    expect(decide).toHaveBeenCalledWith(
      expect.stringContaining(JSON.stringify(body)),
      expect.any(AbortSignal),
      ["lookup"],
      [],
    );
  });
  it.each([
    "https://store.example/remote.jpg",
    "data:image/png;base64,%%%",
    "data:image/svg+xml;base64,YWJj",
  ])(
    "rejects unsupported or malformed image inputs before inference",
    async (image_url) => {
      const decide = vi.fn();
      await expect(
        subscriptionReplayTurn(
          "/responses",
          { input: [{ role: "user", content: [{ ...first, image_url }] }] },
          decide,
        ),
      ).rejects.toThrow("Unsupported replay image");
      expect(decide).not.toHaveBeenCalled();
    },
  );
});
