import { sha256Hex } from "@cubby/schemas/values/sha256";

import { call, Wave } from "~/server/lib/effect-runtime";

import type { DecisionPort } from "./decision-model";

/** Common conservative text bound for single and multi-question requests. */
export const DECISION_CONTEXT_BYTE_LIMIT = 32_000;

type ChoiceInput = Parameters<DecisionPort>[0];
type ChoiceResponse = Awaited<ReturnType<DecisionPort>>;
type ChoiceUsage = NonNullable<ChoiceResponse["usage"]>;
/**
 * `usage` stays on the first entry so the shared call is counted once;
 * `questionUsage` is every entry's even share of it, which is what a later
 * cache hit for that one question avoids.
 */
export type BatchedChoiceResponse = ChoiceResponse & {
  questionUsage?: ChoiceUsage;
};
export type DecisionQuestionsInput = Omit<ChoiceInput, "questions"> & {
  questions: Record<string, ChoiceInput["questions"]["selection"]>;
};
export type DecisionQuestionsResponse = Omit<ChoiceResponse, "answers"> & {
  answers: Record<string, ChoiceResponse["answers"]["selection"]>;
};
export function decisionInputFitsContext(
  input: DecisionQuestionsInput,
): boolean {
  const { images: _images, ...text } = input;
  return (
    new TextEncoder().encode(JSON.stringify(text)).byteLength <=
    DECISION_CONTEXT_BYTE_LIMIT
  );
}

type Question = {
  index: number;
  group: string;
  input: ChoiceInput;
  execute(input: DecisionQuestionsInput): Promise<DecisionQuestionsResponse>;
};

function combine(questions: readonly Question[]): DecisionQuestionsInput {
  const [first] = questions;
  if (questions.length === 1) return first!.input;
  return {
    ...(first!.input.images?.length ? { images: first!.input.images } : {}),
    state:
      "Independent decisions. Each question contains its own evidence. Do not use evidence from other questions.",
    questions: Object.fromEntries(
      questions.map((question) => [
        `q${question.index}`,
        {
          ...question.input.questions.selection,
          instructions: `${question.input.questions.selection.instructions}\nEvidence for this question only:\n${question.input.state}`,
        },
      ]),
    ),
  };
}

/** One paid request answers a whole chunk. */
const dispatch = (questions: readonly Question[]) =>
  call(async (): Promise<BatchedChoiceResponse[]> => {
    const response = await questions[0]!.execute(combine(questions));
    const answers = questions.map(
      (question) =>
        response.answers[
          questions.length === 1 ? "selection" : `q${question.index}`
        ],
    );
    if (
      Object.keys(response.answers).length !== questions.length ||
      answers.some((answer) => !answer)
    )
      throw new Error(
        "The decision model returned an unexpected question set.",
      );
    const share = (tokens: number | undefined) =>
      tokens === undefined ? undefined : Math.round(tokens / questions.length);
    const questionUsage = response.usage && {
      input_tokens: share(response.usage.input_tokens),
      output_tokens: share(response.usage.output_tokens),
    };
    return answers.map((answer, index) => ({
      answers: { selection: answer! },
      ...(index === 0 && response.usage ? { usage: response.usage } : {}),
      ...(questionUsage ? { questionUsage } : {}),
    }));
  });

/** A finite caller-owned set, not a timer window or a cross-request queue. */
export class DecisionRequestBatch {
  private readonly wave: Wave<Question, BatchedChoiceResponse>;

  constructor(count: number, concurrency = 4) {
    if (!Number.isInteger(concurrency) || concurrency < 1)
      throw new Error("Decision request concurrency must be positive");
    this.wave = new Wave("ai.decision.wave", count, dispatch, {
      group: (question) => question.group,
      fits: (chunk, next) =>
        chunk.length < 64 &&
        decisionInputFitsContext(combine([...chunk, next])),
      concurrency,
    });
  }

  ready(index: number) {
    this.wave.pass(index);
  }

  async request(
    index: number,
    group: string,
    input: ChoiceInput,
    execute: Question["execute"],
  ): Promise<BatchedChoiceResponse> {
    const media = input.images?.length
      ? await sha256Hex(JSON.stringify(input.images))
      : null;
    return this.wave.ask(index, {
      index,
      group: JSON.stringify([group, media]),
      input,
      execute,
    });
  }
}
