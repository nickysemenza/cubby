import type {
  MailImportStatus,
  MailSourceChange,
} from "@cubby/schemas/mail-import-settings";
import type { WorkLedgerRow } from "@cubby/schemas/work-ledger";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";

import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { rereadQueries } from "~/integrations/tanstack-query/operation-cache";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice, QueryError } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";

import { at } from "./work-ledger-model";

const snoozeWindows = [
  { value: "hour", label: "1 hour", hours: 1 },
  { value: "day", label: "24 hours", hours: 24 },
  { value: "week", label: "7 days", hours: 168 },
] as const;

export function WorkPriorityControls({
  row,
  onRetain,
  allowNew,
}: {
  row: WorkLedgerRow;
  onRetain: () => void;
  allowNew: boolean;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<"boost" | "snooze">();
  const [reason, setReason] = useState("");
  const [duration, setDuration] = useState("day");
  const [settled, setSettled] = useState<{
    priority: WorkLedgerRow["priority"];
    against: string | null;
  }>();
  const reasonId = useId();
  const revision = row.priority?.revision ?? null;
  const priority =
    settled?.against === revision ? settled.priority : row.priority;
  const inherited = priority?.revision.startsWith("inherited:") ?? false;
  const change = useMutation(
    workQueue.priority.mutationOptions({
      onSuccess: async (result) => {
        setSettled({ ...result, against: revision });
        setDraft(undefined);
        setReason("");
        await rereadQueries(
          queryClient,
          (query) => query.meta?.operation === workQueue.ledger.id,
        );
      },
    }),
  );
  const id = row.id;
  if (!id || (!priority && !allowNew)) return null;

  function write(action: "boost" | "snooze" | "undo" | "dismiss") {
    if (!id || change.isPending) return;
    if ((action === "boost" || action === "snooze") && !allowNew) return;
    onRetain();
    const hours =
      snoozeWindows.find((option) => option.value === duration)?.hours ?? 24;
    change.mutate({
      id,
      check: row.check,
      intent: action,
      reason:
        action === "undo"
          ? "Undo priority change"
          : action === "dismiss"
            ? "Dismiss priority change"
            : reason.trim(),
      revision: priority?.revision ?? null,
      ...(action === "snooze"
        ? { until: new Date(Date.now() + hours * 3_600_000).toISOString() }
        : {}),
    });
  }

  return (
    <div className="grid gap-2">
      {priority && (
        <output className="grid gap-1 text-sm">
          <span className="font-medium">
            {inherited
              ? "Inherited boost"
              : priority.mode === "boost"
                ? "Moved up"
                : priority.until
                  ? `Snoozed until ${at(priority.until)}`
                  : "Snoozed"}
          </span>
          <span className="break-words text-muted-foreground">
            {priority.reason}
          </span>
          {inherited && (
            <span className="text-muted-foreground">
              Applies while the originating purchase check remains open.
            </span>
          )}
        </output>
      )}
      <div className="flex flex-wrap gap-2">
        {priority ? (
          <>
            {!inherited && (
              <Button
                size="sm"
                variant="outline"
                disabled={change.isPending}
                onClick={() => write("undo")}
              >
                Undo {priority.mode === "boost" ? "move up" : "snooze"}
              </Button>
            )}
            {priority.mode === "boost" && (
              <Button
                size="sm"
                variant="ghost"
                disabled={change.isPending}
                onClick={() => write("dismiss")}
              >
                Dismiss boost
              </Button>
            )}
          </>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={change.isPending}
            aria-expanded={draft === "boost"}
            onClick={() => {
              onRetain();
              change.reset();
              setDraft(draft === "boost" ? undefined : "boost");
            }}
          >
            Move up
          </Button>
        )}
        {allowNew && priority?.mode !== "snooze" && (
          <Button
            size="sm"
            variant="outline"
            disabled={change.isPending}
            aria-expanded={draft === "snooze"}
            onClick={() => {
              onRetain();
              change.reset();
              setDraft(draft === "snooze" ? undefined : "snooze");
            }}
          >
            Snooze
          </Button>
        )}
      </div>
      {draft && allowNew && (
        <form
          className="grid gap-2 rounded-well border border-hairline-soft bg-fill-1 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (reason.trim()) write(draft);
          }}
        >
          <p
            className="text-sm text-muted-foreground"
            id={`${reasonId}-impact`}
          >
            {draft === "boost"
              ? "Raises this outcome within its resource until verified or dismissed. Deadlines, source limits and evidence still apply."
              : "Delays work on this outcome. Any boost resumes when the snooze ends if the check is still open. Independent deadlines and delivery checks continue. A shared visit can still verify the outcome."}
          </p>
          {draft === "snooze" && (
            <Picker
              mode="choose"
              label="Snooze for"
              options={snoozeWindows}
              value={duration}
              onValueChange={(value) => setDuration(value ?? "day")}
            />
          )}
          <label htmlFor={reasonId} className="text-sm font-medium">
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
              disabled={change.isPending || !reason.trim()}
            >
              {draft === "boost" ? "Save priority" : "Snooze outcome"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={change.isPending}
              onClick={() => {
                change.reset();
                setDraft(undefined);
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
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
