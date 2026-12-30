import {
  DISTINCT_FROM_QUOTE_MAX,
  DISTINCT_FROM_URL_MAX,
} from "@cubby/schemas/values/client-constants";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { z } from "zod";

import type { CommitPreparedRequest, ReportChoice } from "./entity-report";
import {
  distinctFromSource,
  preparedProductResolution,
} from "./purchase-import";
import { tradeSchema } from "./task-fields";

/**
 * What the person has answered for a report's choices. Pure logic shared by the web form and
 * pinned for native by the same cases in CubbyKit's `ReportChoiceAnswersTests`: the server says
 * which choices exist and which are required, a client only records answers and asks whether
 * each is complete.
 */
export interface ChoiceAnswer {
  /** One of the choice's option ids. */
  optionId: string;
  /** The record picked, for an option that asks for one. */
  pickId?: string | undefined;
  /** The reason written, for an option that asks for one. */
  text?: string | undefined;
  /** The Source given per record id, for an option that asks for Distinct-from evidence. */
  distinctFrom?:
    | Readonly<Record<string, { url: string; quote: string } | undefined>>
    | undefined;
}
export type ChoiceAnswers = Readonly<Record<string, ChoiceAnswer | undefined>>;

export interface CommitPreparedInput {
  runId: CommitPreparedRequest["runId"];
  operationId: string;
  prepareOperationId: string;
  defaultTrade?: z.infer<typeof tradeSchema>;
  resolutions: Array<{
    stableOrderId: string;
    stableLineId: string;
    resolution: z.infer<typeof preparedProductResolution>;
  }>;
}

/** Whether `answer` names one of the choice's options and gives everything that option asks for. */
export function isChoiceAnswered(
  choice: ReportChoice,
  answer: ChoiceAnswer | undefined,
): boolean {
  const option = choice.options.find((entry) => entry.id === answer?.optionId);
  if (!option || !answer) return false;
  if (option.pick && !answer.pickId?.trim()) return false;
  if (option.text && !answer.text?.trim()) return false;
  for (const record of option.distinctFrom ?? []) {
    const source = answer.distinctFrom?.[record.id];
    if (!source?.url.trim() || !source.quote.trim()) return false;
  }
  return true;
}

type DistinctFromAnswer = NonNullable<ChoiceAnswer["distinctFrom"]>;

/**
 * Only `option`'s own records' Sources, so the body never carries evidence
 * for a record another option (or an earlier report) listed.
 */
export function distinctFromForOption(
  option: ReportChoice["options"][number],
  sources: DistinctFromAnswer | undefined,
): DistinctFromAnswer {
  return Object.fromEntries(
    (option.distinctFrom ?? []).flatMap((record) => {
      const source = sources?.[record.id];
      return source ? [[record.id, source]] : [];
    }),
  );
}

/**
 * Per-field feedback for one typed Source under the bounds the commit parses:
 * an error per field, and the quote's length against its bound.
 */
export function distinctFromSourceFeedback(source: {
  url: string;
  quote: string;
}) {
  const url = source.url.trim();
  const quoteSize = source.quote.trim().length;
  return {
    quoteLength: `${quoteSize.toLocaleString("en-US")} of ${DISTINCT_FROM_QUOTE_MAX.toLocaleString("en-US")} characters.`,
    url:
      url && !distinctFromSource.shape.url.safeParse(url).success
        ? `Enter a full URL of at most ${DISTINCT_FROM_URL_MAX.toLocaleString("en-US")} characters.`
        : null,
    quote:
      quoteSize > DISTINCT_FROM_QUOTE_MAX
        ? `Shorten the quote to at most ${DISTINCT_FROM_QUOTE_MAX.toLocaleString("en-US")} characters.`
        : null,
  };
}

/** How many required choices still lack a complete answer. */
export function remainingChoices(
  choices: readonly ReportChoice[],
  answers: ChoiceAnswers,
): number {
  return choices.filter(
    (choice) =>
      choice.required && !isChoiceAnswered(choice, answers[choice.id]),
  ).length;
}

/** "2 Product decisions remaining." */
export function remainingSentence(noun: string, remaining: number): string {
  return `${countLabel(remaining, noun)} remaining.`;
}

/**
 * The exact `run.commitPrepared` body for the answers given, or null while any line's decision
 * or the batch's trade is missing or invalid. `operationId` is the idempotency key: a client
 * makes a fresh one whenever an answer changes and reuses it to retry the same answers, because
 * the server rejects a replayed id carrying different input.
 */
export function commitPreparedInput(
  request: CommitPreparedRequest,
  answers: ChoiceAnswers,
  operationId: string,
): CommitPreparedInput | null {
  let defaultTrade: ReturnType<typeof tradeSchema.parse> | undefined;
  if (request.tradeChoiceId !== null) {
    const trade = tradeSchema.safeParse(
      answers[request.tradeChoiceId]?.optionId,
    );
    if (!trade.success) return null;
    defaultTrade = trade.data;
  }
  const resolutions = [];
  for (const line of request.lines) {
    const answer = answers[line.choiceId];
    if (!answer) return null;
    const resolution = preparedProductResolution.safeParse(
      answer.optionId === "existing"
        ? { kind: "existing", productId: answer.pickId }
        : answer.optionId === "unresolved"
          ? { kind: "unresolved", reason: answer.text }
          : answer.optionId === "new" && answer.distinctFrom
            ? {
                kind: "new",
                distinctFrom: Object.entries(answer.distinctFrom).flatMap(
                  ([productId, source]) =>
                    source
                      ? [
                          {
                            productId,
                            url: source.url.trim(),
                            quote: source.quote,
                          },
                        ]
                      : [],
                ),
              }
            : { kind: answer.optionId },
    );
    if (!resolution.success) return null;
    resolutions.push({
      stableOrderId: line.stableOrderId,
      stableLineId: line.stableLineId,
      resolution: resolution.data,
    });
  }
  const input: CommitPreparedInput = {
    runId: request.runId,
    operationId,
    prepareOperationId: request.prepareOperationId,
    resolutions,
  };
  if (defaultTrade) input.defaultTrade = defaultTrade;
  return input;
}
