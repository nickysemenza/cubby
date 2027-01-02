const SSE_HEADERS = { "content-type": "text/event-stream" };

function sseData(event: object): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/** OpenAI Responses SSE sequence for a single completed output item. */
export function responsesSseStream(options: {
  responseId: string;
  item: object;
  addedItem?: object;
}): Response {
  const { responseId, item, addedItem = item } = options;
  const response = {
    id: responseId,
    status: "completed",
    output: [item],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  return new Response(
    [
      sseData({ type: "response.created", response: { id: response.id } }),
      sseData({
        type: "response.output_item.added",
        output_index: 0,
        item: addedItem,
      }),
      sseData({ type: "response.output_item.done", output_index: 0, item }),
      sseData({ type: "response.completed", response }),
    ].join(""),
    { headers: SSE_HEADERS },
  );
}

/** Anthropic Messages SSE sequence for a single block, delta, and stop reason. */
export function anthropicSseStream(options: {
  messageId: string;
  block: object;
  delta: object;
  tool: boolean;
}): Response {
  const event = (type: string, fields: object) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
  return new Response(
    [
      event("message_start", {
        message: {
          id: options.messageId,
          type: "message",
          role: "assistant",
          model: "scripted",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      }),
      event("content_block_start", { index: 0, content_block: options.block }),
      event("content_block_delta", { index: 0, delta: options.delta }),
      event("content_block_stop", { index: 0 }),
      event("message_delta", {
        delta: {
          stop_reason: options.tool ? "tool_use" : "end_turn",
          stop_sequence: null,
        },
        usage: { output_tokens: 1 },
      }),
      event("message_stop", {}),
    ].join(""),
    { headers: SSE_HEADERS },
  );
}
