import { runShortcode } from "@cubby/schemas/identifiers";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { Button } from "~/ui/primitives/button";

export function MemberSessionPanel({
  code,
  onReset,
}: {
  code: string;
  onReset?: () => void;
}) {
  const runId = runShortcode.parse(code);
  const read = useQuery(run.memberSessionRead.queryOptions({ run: runId }));
  const heartbeat = useMutation(
    run.memberSessionHeartbeat.mutationOptions({
      onSuccess: () => void read.refetch(),
    }),
  );
  const stop = useMutation(
    run.lifecycle.mutationOptions({ onSuccess: () => void read.refetch() }),
  );
  const finish = useMutation(
    run.memberSessionComplete.mutationOptions({
      onSuccess: () => void read.refetch(),
    }),
  );
  const records =
    read.data?.assignments
      .filter((item) => item.state === "claimed")
      .map((item) => item.record) ?? [];
  const prompt = `Use the member-session-drain skill for Cubby Run ${code}. Research only its assigned records: ${records.join(", ")}. Call run.member_session_heartbeat before the 30-minute lease expires. Supply this Run to supported evidence writers and call run.member_session_complete for each record after its Agent work is settled. Preserve member decisions.`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {onReset ? (
        <Link
          to="/runs/$shortcode"
          params={{ shortcode: code }}
          className="underline"
        >
          Open {code}
        </Link>
      ) : null}
      <Button
        variant="outline"
        size="sm"
        disabled={!records.length}
        onClick={() => void copyTextWithToast(prompt, "Session prompt copied")}
      >
        Copy session prompt
      </Button>
      <Button
        variant="outline"
        size="sm"
        disabled={heartbeat.isPending || !records.length}
        onClick={() => heartbeat.mutate({ run: runId })}
      >
        Renew assignments
      </Button>
      {read.data?.assignments.some(
        (item) => item.state === "claimed" || item.state === "expired",
      ) ? (
        <Button
          variant="outline"
          size="sm"
          disabled={stop.isPending}
          onClick={() => stop.mutate({ runId, controlAction: "cancel" })}
        >
          End session
        </Button>
      ) : null}
      {onReset ? (
        <Button variant="ghost" size="sm" onClick={onReset}>
          Start another
        </Button>
      ) : null}
      {read.data ? (
        <ul className="basis-full text-xs text-muted-foreground">
          {read.data.assignments.map((item) => (
            <li key={item.record} className="flex items-center gap-2">
              <span>
                {item.record}: {item.state}
              </span>
              {item.state === "claimed" ? (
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
      {heartbeat.error ? (
        <span role="alert" className="text-xs text-destructive">
          {heartbeat.error.message}
        </span>
      ) : null}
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
