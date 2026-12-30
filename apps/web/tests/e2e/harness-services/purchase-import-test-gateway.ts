/**
 * The web Worker's AI Gateway in the coupled workerd harness, bound as
 * `CUBBY_TEST_AI_GATEWAY` (see `getTestAiGateway`). It answers Cubby's own
 * structured features with scenario-configured outputs, so the server's
 * validation, writer, and audit code all run unmodified.
 */
import {
  CHAT_CLASSIFIER_MODEL,
  FAST_MODEL,
  INCLUDED_DECISION_MODEL,
  QUALITY_MODEL,
  TYPESAFE_DECISION_MODEL,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { z } from "zod";
import { imageDescriptionResult } from "@cubby/schemas/image-processing";

import { isModelPricingRead } from "#web/tooling/ai/model-pricing-transport.ts";

const decisionFixture = z.object({
  feature: z.string().min(1),
  match: z.string().min(1),
  label: z.string().min(1),
});

export type Fixture = {
  audit: unknown;
  decisions?: z.infer<typeof decisionFixture>[];
  imageDescription?: z.infer<typeof imageDescriptionResult>;
};

let fixture: Fixture = {
  audit: { findings: [] },
};
let calls: Array<{ feature: string; matched: string | null; model?: string }> =
  [];
let callSequence = 0;

function requestFeature(request: Request) {
  const metadata = JSON.parse(
    request.headers.get("cf-aig-metadata") ?? "{}",
  ) as { feature?: string };
  return metadata.feature ?? "unknown";
}

/**
 * `runStructuredFeature` forces exactly one call to a `respond` tool and
 * reads the answer from its arguments, not from response text. pi-ai's
 * `Models.complete()` always streams on the wire (`models.js`'s `complete()`
 * awaits `stream().result()`), so this answers with the OpenAI Responses SSE
 * event sequence for a completed function-call turn: a `function_call`
 * output item followed by its arguments in one `.done` event, mirroring how
 * `openai-responses-shared.js` builds the `toolCall` content block.
 */
function respondWithToolCall(output: unknown) {
  callSequence += 1;
  const callId = `call_${callSequence}`;
  const itemId = `fc_${callSequence}`;
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
  const item = {
    type: "function_call",
    id: itemId,
    call_id: callId,
    name: "respond",
    arguments: JSON.stringify(output),
    status: "completed",
  };
  // pi-ai only finishes a tool call on its `output_item.done`; without it the
  // stream ends with an "unfinished tool call" error.
  const events = [
    { type: "response.created", response: { id: "gateway-response" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, arguments: "", status: "in_progress" },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "gateway-response",
        status: "completed",
        output: [item],
        usage,
      },
    },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** The funding ladder starts structured calls on Claude's Messages wire. */
function respondWithMessages(output: unknown) {
  callSequence += 1;
  const events = [
    {
      type: "message_start",
      message: {
        id: `gateway-message-${callSequence}`,
        type: "message",
        role: "assistant",
        model: "scripted",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "tool_use",
        id: `call_${callSequence}`,
        name: "respond",
        input: {},
      },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(output) },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** Known synthetic defaults for the closed-set features exercised by the harness. */
const JEV_DEFAULT_LABEL = new Map([
  ["field-suggestion", "No listed choice is a suitable match."],
  ["product-variant-relation", "color unknown; size unknown"],
  // Synthetic order mail is addressed to its own recipient unless a scenario says otherwise.
  ["mail-attribution", "recipient"],
  ["mail-source-relation", "uncertain"],
]);

const decisionRequest = z.object({
  state: z.string(),
  questions: z.record(
    z.string(),
    z.object({
      instructions: z.string().default(""),
      criteria: z.record(z.string(), z.string()),
    }),
  ),
});

const geminiDecisionRequest = z.object({
  model: z.string(),
  input: z.string(),
  questions: decisionRequest.shape.questions,
});

const openAiDecisionRequest = z.object({
  model: z.string(),
  input: z.union([z.string(), z.array(z.unknown())]),
  questions: z.array(
    z.object({
      name: z.string(),
      instructions: z.string().default(""),
      choices: z.array(
        z.object({ value: z.string(), description: z.string() }),
      ),
    }),
  ),
});

function jevChoice(feature: string, body: unknown) {
  const input = decisionRequest.parse(body);
  const selected = Object.entries(input.questions).map(([id, question]) => {
    const { criteria } = question;
    const context = `${input.state}\n${question.instructions}`;
    const configured = fixture.decisions?.find(
      (entry) => entry.feature === feature && context.includes(entry.match),
    );
    const label = configured?.label ?? JEV_DEFAULT_LABEL.get(feature);
    if (configured && !Object.values(criteria).includes(configured.label))
      throw new Error(
        "Configured decision label is absent from the actual request choices.",
      );
    const choices = Object.entries(criteria);
    const neutral =
      feature === "field-suggestion" &&
      !configured &&
      !Object.values(criteria).includes(label ?? "");
    const key =
      (neutral ? choices[0]?.[0] : undefined) ??
      Object.entries(criteria).find(([, value]) => value === label)?.[0];
    if (!key)
      throw new Error(
        `No configured deterministic answer for gateway feature ${feature}.`,
      );
    return {
      id,
      label: neutral ? (criteria[key] ?? null) : (label ?? null),
      answer: {
        type: "choice",
        choice: key,
        // A mandatory advisory ranking without synthetic evidence stays uncertain.
        confidence: neutral ? 0 : 1,
        probabilities: Object.fromEntries(
          Object.keys(criteria).map((entry) => [
            entry,
            neutral ? 1 / choices.length : entry === key ? 1 : 0,
          ]),
        ),
      },
    };
  });
  return {
    label: selected.every((entry) => entry.label === selected[0]?.label)
      ? (selected[0]?.label ?? null)
      : null,
    response: {
      answers: Object.fromEntries(
        selected.map(({ id, answer }) => [id, answer]),
      ),
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  };
}

export default {
  async fetch(request: Request) {
    const url = new URL(request.url);
    // Illustrative catalog rates and complete bounds for synthetic inference.
    // Never used by production or peers that perform live inference.
    if (isModelPricingRead(request))
      return Response.json({
        openai: {
          id: "openai",
          models: Object.fromEntries(
            [QUALITY_MODEL, FAST_MODEL].map((model) => [
              model,
              {
                id: model,
                cost: { input: 1, output: 2 },
                limit: { context: 10_000, input: 9_000, output: 1_000 },
              },
            ]),
          ),
        },
        google: {
          id: "google",
          models: {
            [INCLUDED_DECISION_MODEL]: {
              id: INCLUDED_DECISION_MODEL,
              cost: { input: 0.1, output: 0 },
              limit: { context: 10_000, input: 9_000, output: 0 },
            },
          },
        },
        "cloudflare-ai-gateway": {
          id: "cloudflare-ai-gateway",
          models: {
            [TYPESAFE_DECISION_MODEL]: {
              id: TYPESAFE_DECISION_MODEL,
              cost: { input: 0.5, output: 0 },
              limit: { context: 10_000, input: 9_000, output: 0 },
            },
          },
        },
        "cloudflare-workers-ai": {
          id: "cloudflare-workers-ai",
          models: {
            [VISION_DECISION_MODEL]: {
              id: VISION_DECISION_MODEL,
              cost: { input: 0.5, output: 0 },
              limit: { context: 10_000, input: 9_000, output: 0 },
            },
          },
        },
      });
    if (url.pathname === "/configure" && request.method === "POST") {
      const input = await request.json();
      const decisions = z
        .object({ decisions: z.array(decisionFixture).max(20).optional() })
        .parse(input).decisions;
      fixture = {
        audit: { findings: [] },
        ...(input as Partial<Fixture>),
        decisions,
      };
      calls = [];
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/calls") return Response.json(calls);
    const feature = requestFeature(request);
    if (url.pathname === "/google-ai-studio/v1beta/decisions") {
      const parsed = geminiDecisionRequest.parse(await request.json());
      const choice = jevChoice(feature, {
        state: parsed.input,
        questions: parsed.questions,
      });
      calls.push({
        feature,
        matched: choice.label,
        model: parsed.model,
      });
      return Response.json({
        answers: choice.response.answers,
        usage: { total_input_tokens: 1, total_output_tokens: 1 },
      });
    }
    if (url.pathname === "/openai/decisions") {
      const parsed = openAiDecisionRequest.parse(await request.json());
      const state =
        typeof parsed.input === "string"
          ? parsed.input
          : JSON.stringify(parsed.input);
      const questions = Object.fromEntries(
        parsed.questions.map((question) => [
          question.name,
          {
            instructions: question.instructions,
            criteria: Object.fromEntries(
              question.choices.map((entry) => [entry.value, entry.description]),
            ),
          },
        ]),
      );
      const choice = jevChoice(feature, { state, questions });
      calls.push({
        feature,
        matched: choice.label,
        model: CHAT_CLASSIFIER_MODEL,
      });
      return Response.json({
        answers: Object.entries(choice.response.answers).map(
          ([name, answer]) => ({
            name,
            type: "choice",
            choice: answer.choice,
            confidence: answer.confidence,
            probabilities: Object.entries(answer.probabilities).map(
              ([value, probability]) => ({ value, probability }),
            ),
          }),
        ),
        usage: { input_tokens: 1, output_tokens: 0 },
      });
    }
    if (
      url.pathname === `/workers-ai/run/${TYPESAFE_DECISION_MODEL}` ||
      url.pathname === `/workers-ai/run/${VISION_DECISION_MODEL}`
    ) {
      const choice = jevChoice(feature, await request.json());
      calls.push({
        feature,
        matched: choice.label,
        model: url.pathname.slice("/workers-ai/run/".length),
      });
      return Response.json(
        url.pathname.endsWith(`/run/${VISION_DECISION_MODEL}`)
          ? choice.response
          : { result: choice.response },
      );
    }
    if (
      url.pathname !== "/openai/responses" &&
      url.pathname !== "/anthropic/v1/messages"
    ) {
      calls.push({ feature, matched: null });
      return new Response(`Unscripted gateway route ${url.pathname}`, {
        status: 501,
      });
    }
    const respond = (output: unknown) =>
      url.pathname === "/anthropic/v1/messages"
        ? respondWithMessages(output)
        : respondWithToolCall(output);
    if (feature === "run-summary") {
      calls.push({ feature, matched: feature });
      return respond({
        text: "The synthetic Run ended. See its original results for details.",
      });
    }
    if (feature === "image-description" && fixture.imageDescription) {
      calls.push({ feature, matched: "image-description" });
      return respond(imageDescriptionResult.parse(fixture.imageDescription));
    }
    calls.push({ feature, matched: null });
    return new Response(`Unscripted gateway feature ${feature}`, {
      status: 501,
    });
  },
};
