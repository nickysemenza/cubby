import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { sentenceCase } from "@cubby/schemas/values/text-case";

import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import { RunSentryAction } from "~/entity/entity-detail/report-slot";
import { NoneValue } from "~/ui/primitives/none-value";

import type { EntityDetailFieldRenderers } from "./index";

export const runDetailFields = {
  "run-ai-cost": (run) => ({
    value: (
      <span className="tabular-nums">
        {fieldValueOf(run.fields.chargedCostLabel)}
      </span>
    ),
  }),
  // `job_failed` reads "Job failed"; the stored code stays in the tooltip.
  "run-failure-code": (run) =>
    run.failureCode
      ? {
          value: (
            <span title={run.failureCode}>{sentenceCase(run.failureCode)}</span>
          ),
        }
      : { value: <NoneValue /> },
  "run-failure-details": (run) => {
    const error = run.dispatchError;
    if (!error) return { value: <NoneValue /> };
    const [summary] = error.split("\n", 1);
    return {
      value: (
        <div className="w-full min-w-0 text-sm">
          <p
            data-testid="run-failure-preview"
            className="line-clamp-2 break-words"
          >
            {summary}
          </p>
          <DetailAction>
            <RunSentryAction error={error} />
          </DetailAction>
        </div>
      ),
    };
  },
} satisfies EntityDetailFieldRenderers<"run">;
