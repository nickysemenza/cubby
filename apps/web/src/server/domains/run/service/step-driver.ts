import type { ExecutionWaitReason } from "@cubby/schemas/execution";
import type { RunStepDeclaration } from "@cubby/schemas/run-fields";
import type {
  RunStepCounts,
  RunStepError,
  RunStepInput,
  RunStepMeta,
} from "@cubby/schemas/run-step";

import type { Database } from "~/server/db";
import type { PageWork } from "~/server/domains/run/repo/page-work";

import type { RunStepRow, StepRunOwner } from "../repo/run-step";

type JsonValue = RunStepInput["boundary"];
type RunRow = StepRunOwner;
type Tallies = Record<string, number>;

/** What one page of a step reported. Counts are this page's increments. */
export type StepPage =
  | {
      kind: "progress";
      delta?: Partial<Omit<RunStepCounts, "found">>;
      errors?: readonly RunStepError[];
      cursor?: unknown;
      meta?: Pick<RunStepMeta, "detail" | "retryRefs">;
      /** Running counts without a denominator (candidates, decisions). */
      tallies?: Tallies;
      /** Why inputs produced no result on this page (`no_candidate`). */
      reasons?: Tallies;
      /**
       * Whole-step tallies and reasons that replace the stored ones: a wait
       * step re-reads absolute evaluation states on every page.
       */
      absolute?: true;
      /** The current action when narrower than the declared one. */
      action?: string;
      /** An `estimate` step's provider-reported "about N". */
      estimate?: number | null;
      waitSeconds?: number;
      /** Nothing is left: the step ends, failed when it recorded failures. */
      done: boolean;
    }
  | {
      kind: "paused";
      reason: string;
      until: Date | null;
      waitReason?: ExecutionWaitReason;
      /** What the page finished before the pause, kept on the step. */
      delta?: Partial<Omit<RunStepCounts, "found">>;
      errors?: readonly RunStepError[];
      cursor?: unknown;
      tallies?: Tallies;
      reasons?: Tallies;
    };

type StepProgress = Extract<StepPage, { kind: "progress" }>;

/**
 * "Retry failed" pages a step's re-admitted refs in bounded slices, never
 * touching its population cursor; the step ends once every ref is consumed.
 * Undefined when the step has no retry to page.
 */
export async function pageRetryRefs(
  context: StepContext,
  limit: number,
  retry: (
    refs: readonly string[],
  ) => Promise<Omit<StepProgress, "kind" | "cursor" | "meta" | "done">>,
): Promise<StepPage | undefined> {
  const refs = context.step.meta?.retryRefs ?? [];
  if (!context.retrying && !refs.length) return undefined;
  const slice = refs.slice(0, limit);
  return {
    kind: "progress",
    ...(slice.length ? await retry(slice) : {}),
    meta: { retryRefs: refs.slice(slice.length) },
    done: slice.length === refs.length,
  };
}

export type StepContext = {
  db: Database;
  run: RunRow;
  step: RunStepRow;
  declaration: RunStepDeclaration;
  attempt: number;
  /** The first page after "Retry failed" reopened this step. */
  retrying: boolean;
  /** The population cutoff the step froze with its count; pagers apply it. */
  boundary: JsonValue | null;
};

/** One COUNT over the same predicate the pager walks, with the cutoff it pages under. */
export type StepCounter = (context: StepContext) => Promise<{
  total: number;
  boundary: JsonValue | null;
}>;

/** A page also records where its time went (`RunStep.meta.page`). */
type StepPageContext = StepContext & { work: PageWork };

export type StepDriver = {
  count?: StepCounter;
  /**
   * The step waits on its Run's Asks, which it links to the Run's Pass with
   * `awaitRunAsks`: an Answer brings the Pass forward, and a page's
   * `waitSeconds` stays the shortest time between pages.
   */
  awaitsAnswers?: true;
  page(context: StepPageContext): Promise<StepPage>;
};

/** The ordered declarations and drivers one Run pages; tests pass their own. */
export type StepPlan = readonly {
  declaration: RunStepDeclaration;
  driver: StepDriver;
}[];
