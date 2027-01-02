import { runStatusLabel } from "@cubby/schemas/run-fields";
import { workAttemptsInput } from "@cubby/schemas/work-attempts";
import { useQuery } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatInstant } from "~/lib/date-format";
import { QueryError } from "~/ui/primitives/error-display";

const at = (value: string) => formatInstant(value, "dateShortTime");

export function WorkAttempts({ id }: { id: string }) {
  const input = workAttemptsInput.safeParse({ id });
  if (!input.success) return null;
  return <RecordAttempts input={input.data} />;
}

function RecordAttempts({
  input,
}: {
  input: Parameters<typeof workQueue.attempts.queryOptions>[0];
}) {
  const read = useQuery(workQueue.attempts.queryOptions(input));
  return (
    <div className="grid min-w-0 gap-2">
      {read.data?.wholeFoods && (
        <div className="grid gap-1 text-sm">
          <h4 className="font-medium text-foreground-strong">
            Whole Foods via Amazon
          </h4>
          <ul className="grid gap-1.5">
            {read.data.wholeFoods.map((proof) => (
              <li key={proof.expenseShortcode} className="grid gap-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <EntityRefLink
                    entity="purchase"
                    id={proof.purchaseShortcode}
                    name="Purchase"
                    qualifier={proof.purchaseShortcode}
                  />
                  <EntityRefLink
                    entity="expense"
                    id={proof.expenseShortcode}
                    name="Item line"
                    qualifier={proof.expenseShortcode}
                  />
                </div>
                <p>{proof.message}</p>
                {proof.missingProof && (
                  <p className="text-muted-foreground">
                    Needed to continue · {proof.missingProof}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <h4 className="text-sm font-medium text-foreground-strong">
        Run attempts
      </h4>
      {read.isPending && (
        <output className="text-sm text-muted-foreground">
          Reading attempts…
        </output>
      )}
      {read.isError && <QueryError query={read} title="Run attempts" />}
      {read.data?.items.length === 0 && (
        <p className="text-sm text-muted-foreground">
          No Run attempts recorded for this record.
        </p>
      )}
      {read.data && read.data.items.length > 0 && (
        <ol className="grid gap-2 border-l border-hairline-soft pl-3 text-sm">
          {read.data.items.map((item) => (
            <li key={item.runId} className="grid min-w-0 gap-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <EntityRefLink entity="run" id={item.runId} name={item.step} />
                <span className="text-muted-foreground">
                  {runStatusLabel(item.status)} ·{" "}
                  <time dateTime={item.at}>{at(item.at)}</time>
                </span>
              </div>
              {item.why && <p>{item.why}</p>}
              {item.chrome && <p>{item.chrome}</p>}
              {item.outcome && <p>{item.outcome}</p>}
              {item.next && (
                <p className="text-muted-foreground">
                  {item.next}{" "}
                  {item.nextAt && (
                    <time dateTime={item.nextAt}>{at(item.nextAt)}</time>
                  )}
                </p>
              )}
            </li>
          ))}
        </ol>
      )}
      {read.data?.more && (
        <p className="text-xs text-muted-foreground">
          More attempts are recorded for this record.
        </p>
      )}
    </div>
  );
}
