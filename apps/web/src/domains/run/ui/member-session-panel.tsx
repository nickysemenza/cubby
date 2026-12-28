import { runShortcode } from "@cubby/schemas/identifiers";
import { useMutation, useQuery } from "@tanstack/react-query";

import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { Button } from "~/ui/primitives/button";

export function MemberSessionPanel({ code }: { code: string }) {
  const runId = runShortcode.parse(code);
  const read = useQuery(run.memberSessionRead.queryOptions({ run: runId }));
  const stop = useMutation(
    run.command.mutationOptions({ onSettled: () => void read.refetch() }),
  );
  const finish = useMutation(
    run.memberSessionComplete.mutationOptions({
      onSuccess: () => void read.refetch(),
    }),
  );
  const cancel = read.data?.availableCommands.find(
    (command) => command.id === "cancel",
  );
  const records =
    read.data?.assignments
      .filter((item) => item.state === "active")
      .map((item) => item.record) ?? [];
  const prompt = `Use the record-work skill for Cubby Run ${code}. Records in this batch: ${records.join(", ")}. Supply this Run for optional batch provenance and call run.member_session_complete for each record once its gap is settled. Preserve member decisions.`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="outline"
        size="sm"
        disabled={!records.length}
        onClick={() => void copyTextWithToast(prompt, "Session prompt copied")}
      >
        Copy session prompt
      </Button>
      {cancel && records.length ? (
        <Button
          variant="outline"
          size="sm"
          disabled={stop.isPending}
          onClick={() =>
            stop.mutate({
              runId,
              command: cancel.id,
              revision: cancel.revision,
            })
          }
        >
          End session
        </Button>
      ) : null}
      {read.data ? (
        <ul className="basis-full text-xs text-muted-foreground">
          {read.data.assignments.map((item) => (
            <li key={item.record} className="flex items-center gap-2">
              <span>
                <ShortcodeProse>{item.record}</ShortcodeProse>: {item.state}
              </span>
              {item.state === "active" ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={finish.isPending}
                  onClick={() =>
                    finish.mutate({ run: runId, record: item.record })
                  }
                >
                  Check completion
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : read.isError ? (
        <span role="alert" className="text-xs text-destructive">
          {read.error.message}
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">
          Reading assignments…
        </span>
      )}
      {stop.error ? (
        <span role="alert" className="text-xs text-destructive">
          {stop.error.message}
        </span>
      ) : null}
      {finish.error ? (
        <span role="alert" className="text-xs text-destructive">
          {finish.error.message}
        </span>
      ) : null}
    </div>
  );
}
