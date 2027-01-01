import type { MemberPiChange, MemberPiMessage } from "@cubby/schemas/member-pi";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { memberPi } from "~/integrations/tanstack-query/generated/domains/memberPi.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Textarea } from "~/ui/primitives/textarea";
import { Disclosure } from "~/ui/surfaces/disclosure";

const ROLE_LABEL: Record<MemberPiMessage["role"], string> = {
  member: "You",
  pi: "Pi",
  tool: "Cubby",
  extract: "Extracted data",
};

const STATUS_LABEL: Record<MemberPiChange["status"], string> = {
  pending: "Needs your approval",
  applying: "Applying",
  applied: "Applied",
  already_recorded: "Already recorded",
  already_withdrawn: "Already withdrawn",
  held: "Held",
  undoing: "Undoing",
  rejected: "Rejected",
  undone: "Undone",
  failed: "Failed",
  expired: "Expired",
};

function ErrorLine({ error }: { error: Error | null }) {
  return error ? (
    <p role="alert" className="text-xs text-destructive">
      {error.message}
    </p>
  ) : null;
}

/**
 * A member's in-app Pi session over the records they selected. Pi's reads
 * and reversible writes on selected records run at once. Approval cards and
 * Undo controls appear here.
 */
export function MemberPi({
  records,
  run: initialRun,
  onStarted,
}: {
  /** The records a new session leases; ignored once `run` is known. */
  records: readonly string[];
  /** Resume an existing session. */
  run?: string;
  onStarted?: (run: string) => void;
}) {
  const [run, setRun] = useState(initialRun);
  const start = useMutation(
    memberPi.start.mutationOptions({
      onSuccess: (started) => {
        setRun(started.run);
        onStarted?.(started.run);
      },
    }),
  );
  if (!run)
    return (
      <div className="flex flex-col gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={!records.length || start.isPending}
          onClick={() => start.mutate({ records: [...records] })}
        >
          {start.isPending ? "Starting Pi…" : "Ask Pi about these records"}
        </Button>
        <ErrorLine error={start.error} />
      </div>
    );
  return <MemberPiSessionView run={run} />;
}

function MemberPiSessionView({ run }: { run: string }) {
  const queryClient = useQueryClient();
  const readInput = { run };
  const read = useQuery(memberPi.read.queryOptions(readInput));
  const refetch = () => void read.refetch();
  const [draft, setDraft] = useState("");
  const send = useMutation(
    memberPi.send.mutationOptions({
      onSuccess: (session) => {
        queryClient.setQueryData(memberPi.read.queryKey(readInput), session);
        setDraft("");
      },
    }),
  );
  const decide = useMutation(
    memberPi.decide.mutationOptions({ onSettled: refetch }),
  );
  const undo = useMutation(
    memberPi.undo.mutationOptions({ onSettled: refetch }),
  );
  const end = useMutation(memberPi.end.mutationOptions({ onSettled: refetch }));

  if (read.isError) return <ErrorLine error={read.error} />;
  const session = read.data;
  if (!session)
    return <p className="text-xs text-muted-foreground">Opening Pi session…</p>;
  const active = session.status === "active";
  const pending = session.changes.filter(
    (change) => change.status === "pending",
  );
  const settled = session.changes.filter(
    (change) => change.status !== "pending",
  );
  const submit = () => {
    const message = draft.trim();
    if (message && active && !send.isPending) send.mutate({ run, message });
  };

  return (
    <section aria-label="Pi session" className="flex flex-col gap-3 text-sm">
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">Pi</h3>
        <Badge variant={active ? "secondary" : "outline"}>
          {active ? "Active" : "Ended"}
        </Badge>
        <span className="min-w-0 text-xs text-muted-foreground">
          <ShortcodeProse>{session.records.join(", ")}</ShortcodeProse>
        </span>
        {active ? (
          <Button
            size="xs"
            variant="ghost"
            className="ml-auto"
            disabled={end.isPending}
            onClick={() => end.mutate({ run })}
          >
            End session
          </Button>
        ) : null}
        <ErrorLine error={end.error} />
      </header>
      {session.tainted ? (
        <p className="rounded-control border px-2.5 py-2 text-xs text-muted-foreground">
          Pi read content from outside your household in this session. Every
          change now waits for your approval.
        </p>
      ) : null}

      {pending.length ? (
        <ul
          aria-label="Changes waiting for approval"
          className="flex flex-col gap-2"
        >
          {pending.map((change) => (
            <li key={change.id}>
              <ChangeCard
                change={change}
                actions={
                  <>
                    <Button
                      size="sm"
                      disabled={!active || decide.isPending}
                      onClick={() =>
                        decide.mutate({
                          run,
                          change: change.id,
                          decision: "approve",
                        })
                      }
                    >
                      Approve
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!active || decide.isPending}
                      onClick={() =>
                        decide.mutate({
                          run,
                          change: change.id,
                          decision: "reject",
                        })
                      }
                    >
                      Reject
                    </Button>
                  </>
                }
              />
            </li>
          ))}
        </ul>
      ) : null}
      <ErrorLine error={decide.error} />

      <ol aria-label="Conversation" className="flex flex-col gap-2">
        {session.messages.map((message) => (
          <li key={message.id} className="flex flex-col gap-0.5">
            <span className="text-xs font-medium text-muted-foreground">
              {ROLE_LABEL[message.role]}
            </span>
            {message.role === "extract" || message.role === "tool" ? (
              <pre className="max-h-40 overflow-auto text-xs break-words whitespace-pre-wrap text-muted-foreground">
                {message.text}
              </pre>
            ) : (
              <p className="whitespace-pre-wrap">
                <ShortcodeProse>{message.text}</ShortcodeProse>
              </p>
            )}
          </li>
        ))}
      </ol>

      {settled.length ? (
        <Disclosure
          summary={countLabel(settled.length, "change") + " in this session"}
          className="text-xs text-muted-foreground"
        >
          <ul className="mt-2 flex flex-col gap-2 text-sm text-foreground">
            {settled.map((change) => (
              <li key={change.id}>
                <ChangeCard
                  change={change}
                  actions={
                    (change.status === "applied" ||
                      change.status === "failed") &&
                    change.undo ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!active || undo.isPending}
                        onClick={() => undo.mutate({ run, change: change.id })}
                      >
                        {"kind" in change.undo
                          ? "Undo maintenance log"
                          : "Undo"}
                      </Button>
                    ) : null
                  }
                />
              </li>
            ))}
          </ul>
        </Disclosure>
      ) : null}
      <ErrorLine error={undo.error} />

      {active ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <label className="sr-only" htmlFor={`pi-message-${run}`}>
            Message Pi
          </label>
          <Textarea
            id={`pi-message-${run}`}
            value={draft}
            maxLength={4000}
            placeholder="Ask Pi to work these records"
            disabled={send.isPending}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <div className="flex items-center gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={!draft.trim() || send.isPending}
            >
              {send.isPending ? "Pi is working…" : "Send"}
            </Button>
            <ErrorLine error={send.error} />
          </div>
        </form>
      ) : null}
    </section>
  );
}

function ChangeCard({
  change,
  actions,
}: {
  change: MemberPiChange;
  actions: React.ReactNode;
}) {
  const undo = change.undo;
  const maintenanceOutcome =
    change.status === "already_recorded" ||
    change.status === "already_withdrawn" ||
    change.status === "held";
  const name = change.call.input.name;
  return (
    <article className="flex flex-col gap-1.5 rounded-control border px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={change.status === "pending" ? "default" : "outline"}>
          {STATUS_LABEL[change.status]}
        </Badge>
        <code className="text-xs text-muted-foreground">
          {change.call.tool}.{change.call.action}
        </code>
        {change.provenance === "untrusted" ? (
          <Badge variant="outline">After untrusted content</Badge>
        ) : null}
      </div>
      <p>
        <ShortcodeProse>
          {maintenanceOutcome && typeof name === "string"
            ? name
            : change.summary}
        </ShortcodeProse>
      </p>
      {maintenanceOutcome ? null : (
        <p className="text-xs text-muted-foreground">
          {change.classification.detail}
        </p>
      )}
      {undo && "kind" in undo ? (
        <p className="text-xs">
          Logged Task <EntityRefLink entity="task" id={undo.taskId} />
        </p>
      ) : undo ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-xs">
          {Object.entries(undo.after).map(([field, value]) => (
            <div key={field} className="contents">
              <dt className="text-muted-foreground">{field}</dt>
              <dd className="break-words">
                {undo.before[field] ?? "(empty)"} → {value ?? "(empty)"}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <Disclosure
          summary="Exact request"
          className="text-xs text-muted-foreground"
        >
          <pre className="max-h-40 overflow-auto text-xs break-words whitespace-pre-wrap text-foreground">
            {JSON.stringify(change.call.input, null, 2)}
          </pre>
        </Disclosure>
      )}
      {change.error ? (
        <p role="alert" className="text-xs text-destructive">
          {change.error}
        </p>
      ) : null}
      {actions ? <div className="flex gap-2">{actions}</div> : null}
    </article>
  );
}
