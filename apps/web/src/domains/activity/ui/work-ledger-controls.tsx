import type {
  MailImportStatus,
  MailSourceChange,
} from "@cubby/schemas/mail-import-settings";
import type { WorkLedgerRow } from "@cubby/schemas/work-ledger";
import {
  WORK_PRIORITY_BOOST_REASON,
  workOutcomeKey,
  type WorkOutcome,
  type WorkPriorityInput,
  type WorkPriorityOutput,
} from "@cubby/schemas/work-priority";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";

import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { rereadQueries } from "~/integrations/tanstack-query/operation-cache";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice, QueryError } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";

export function WorkPriorityControls({
  row,
  onRetain,
  allowNew,
  onPriorityChange,
}: {
  row: WorkLedgerRow;
  onRetain: () => void;
  allowNew: boolean;
  onPriorityChange?: (outcome: WorkOutcome, result: WorkPriorityOutput) => void;
}) {
  const revision = row.priority?.revision ?? null;
  const [settled, setSettled] = useState<{
    key: string;
    against: string | null;
    priority: WorkLedgerRow["priority"];
  }>();
  const hasSettled = settled?.key === row.key && settled.against === revision;
  if (settled && !hasSettled) setSettled(undefined);
  const priority = hasSettled ? settled.priority : row.priority;
  const inherited = priority?.revision.startsWith("inherited:") ?? false;
  const change = useMutation({
    ...workQueue.priority.mutationOptions(),
    onMutate: () => revision,
    onSuccess: (result, { id, check }, against) => {
      const outcome = { id, check };
      setSettled({
        key: workOutcomeKey(outcome),
        against: against ?? null,
        priority: result.priority,
      });
      onPriorityChange?.(outcome, result);
    },
  });

  const id = row.id;
  if (!id || (!priority && !allowNew)) return null;

  function write(intent: WorkPriorityInput["intent"]) {
    if (!id || change.isPending) return;
    onRetain();
    change.mutate({
      id,
      check: row.check,
      intent,
      revision: priority?.revision ?? null,
    });
  }

  return (
    <div className="grid gap-2">
      {priority && (
        <output className="grid gap-1 text-sm">
          <span className="font-medium">
            {inherited ? "Inherited boost" : WORK_PRIORITY_BOOST_REASON}
          </span>
          {(inherited || priority.reason !== WORK_PRIORITY_BOOST_REASON) && (
            <span className="break-words text-muted-foreground">
              {priority.reason}
            </span>
          )}
          {inherited && (
            <span className="text-muted-foreground">
              Applies while the originating purchase check remains open.
            </span>
          )}
        </output>
      )}
      <div className="flex flex-wrap gap-2">
        {!inherited && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-disabled={change.isPending}
            onClick={() => write(priority ? "undo" : "boost")}
          >
            {priority ? "Undo move up" : "Move up"}
          </Button>
        )}
        {priority && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={change.isPending}
            onClick={() => write("dismiss")}
          >
            Dismiss boost
          </Button>
        )}
      </div>
      {change.error && (
        <ActionFailureNotice
          error={change.error}
          title="Couldn’t change outcome priority"
        />
      )}
    </div>
  );
}

type MailSource = Pick<
  MailImportStatus["mailboxes"][number],
  "label" | "enabled" | "control"
> & { mailboxId: string | null };

export function WorkMailControls({
  goalId,
}: {
  goalId: "find_old_order_email" | "read_new_mail";
}) {
  const history = goalId === "find_old_order_email";
  const status = useQuery(purchaseImport.mailImport.queryOptions({}));
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<MailSource>();
  const [reason, setReason] = useState("");
  const reasonId = useId();
  const [error, setError] = useState<unknown>();
  const changing = useRef(false);
  const setImport = useMutation(purchaseImport.setMailImport.mutationOptions());
  const setHistory = useMutation(
    purchaseImport.setMailHistory.mutationOptions(),
  );
  const pending =
    status.isFetching || setImport.isPending || setHistory.isPending;
  const sources: MailSource[] = history
    ? [
        {
          mailboxId: null,
          label: "Household mail history",
          enabled: status.data?.historicalEnabled === true,
          control: status.data?.historyControl,
        },
      ]
    : (status.data?.mailboxes ?? []);
  const scope =
    draft &&
    sources.find(
      (source) =>
        source.enabled &&
        source.mailboxId === draft.mailboxId &&
        source.control?.revision === draft.control?.revision,
    );
  async function change(source: MailSource, sourceControl: MailSourceChange) {
    if (pending || changing.current) return;
    changing.current = true;
    setError(undefined);
    try {
      const enabled = sourceControl.intent === "undo";
      const updated =
        source.mailboxId === null
          ? await setHistory.mutateAsync({ enabled, sourceControl })
          : await setImport.mutateAsync({
              mailboxId: source.mailboxId,
              enabled,
              sourceControl,
            });
      queryClient.setQueryData(
        purchaseImport.mailImport.queryOptions({}).queryKey,
        updated,
      );
      setDraft(undefined);
      setReason("");
      const overview = queryClient.getQueryCache().find({
        queryKey: observability.backgroundOverview.queryKey({
          accountLimit: 1,
          readOnly: true,
        }),
        exact: true,
      });
      if (overview)
        void rereadQueries(queryClient, (query) => query === overview);
    } catch (failure) {
      setError(failure);
      void status.refetch();
    } finally {
      changing.current = false;
    }
  }

  return (
    <div className="grid gap-2">
      {status.isError && (
        <QueryError query={status} title="mail source settings" />
      )}
      {status.isPending && (
        <output className="text-sm text-muted-foreground">
          Reading source settings…
        </output>
      )}
      {status.data &&
        sources.map((source) => (
          <div
            key={source.mailboxId}
            className="flex flex-wrap items-center justify-between gap-2 text-sm"
          >
            <div className="min-w-0">
              <p>
                {source.label}{" "}
                <span className="text-muted-foreground">
                  ·{" "}
                  {source.enabled
                    ? "On"
                    : source.control?.pauseReason
                      ? "Paused"
                      : "Off"}
                </span>
              </p>
              {!source.enabled && source.control?.pauseReason && (
                <p className="break-words text-muted-foreground">
                  {source.control.pauseReason}
                </p>
              )}
            </div>
            {source.enabled ? (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                aria-label={`Pause source ${source.label}`}
                aria-expanded={scope?.mailboxId === source.mailboxId}
                onClick={() => {
                  setError(undefined);
                  setReason("");
                  setDraft(source);
                }}
              >
                Pause source
              </Button>
            ) : source.control?.pauseReason ? (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                aria-label={`Undo pause for ${source.label}`}
                onClick={() => {
                  if (source.control)
                    void change(source, {
                      intent: "undo",
                      revision: source.control.revision,
                    });
                }}
              >
                Undo pause
              </Button>
            ) : null}
          </div>
        ))}
      {scope && (
        <form
          className="grid gap-2 rounded-well border border-hairline-soft bg-fill-1 p-3 text-sm"
          onSubmit={(event) => {
            event.preventDefault();
            if (reason.trim())
              void change(scope, {
                intent: "pause",
                revision: scope.control?.revision ?? null,
                reason: reason.trim(),
              });
          }}
        >
          <p id={`${reasonId}-impact`}>
            {history
              ? "Pauses historical searches across household mailboxes. Daily new-mail scans and explicitly scoped imports keep their current settings."
              : `Pauses new scheduled scans, history searches and saved mail classification for ${scope.label}. Admitted work, selected imports and separately allowed household receipt lookups can continue.`}
          </p>
          <label htmlFor={reasonId} className="font-medium">
            Reason
          </label>
          <Input
            id={reasonId}
            aria-describedby={`${reasonId}-impact`}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            maxLength={280}
            required
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={pending || !reason.trim()}
            >
              Pause {history ? "mail history" : "mailbox"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => setDraft(undefined)}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
      {error != null && (
        <ActionFailureNotice
          error={error}
          title="Couldn’t change source setting"
        />
      )}
      <Link
        to="/settings/purchases"
        className="w-fit text-sm text-link hover:underline"
      >
        Mail &amp; purchases settings
      </Link>
    </div>
  );
}
