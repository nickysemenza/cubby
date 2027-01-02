import type {
  MailImportStatus,
  MailSourceChange,
} from "@cubby/schemas/mail-import-settings";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { useId, useState } from "react";

import type { SourcePauseReview as Review } from "~/contracts/source-pause-schemas";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { shop } from "~/integrations/tanstack-query/generated/domains/shop.gen";
import { rereadQueries } from "~/integrations/tanstack-query/operation-cache";
import { formatInstant } from "~/lib/date-format";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice, QueryError } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { LoadingLine } from "~/ui/primitives/loading-line";

type ReviewQuery = Pick<
  UseQueryResult<Review>,
  "data" | "isFetching" | "isError" | "error" | "refetch"
>;

function ImpactList({
  title,
  items,
  entity,
}: {
  title: string;
  items: Review["records"];
  entity: "email" | "run";
}) {
  return (
    <div className="grid gap-1">
      <p className="font-medium">{title}</p>
      <ul className="grid max-h-56 gap-1 overflow-auto overscroll-contain">
        {items.map((row) => (
          <li
            key={row.id ?? row.label}
            className="flex flex-wrap items-center gap-x-2 gap-y-0.5"
          >
            {row.id ? (
              <EntityRefLink entity={entity} id={row.id} name={row.label} />
            ) : (
              <span>{row.label}</span>
            )}
            <span className="text-muted-foreground">{row.status}</span>
            {row.retryAt && (
              <time className="text-muted-foreground" dateTime={row.retryAt}>
                Retry {formatInstant(row.retryAt, "timestampExact")}
              </time>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SourceReview({
  sourceName,
  review,
  pending,
  resume,
  onApply,
  onCancel,
}: {
  sourceName: "Mail" | "Shop";
  review: ReviewQuery;
  pending: boolean;
  resume: boolean;
  onApply: (revision: string, reason: string) => Promise<void>;
  onCancel: () => void;
}) {
  const reasonId = useId();
  const reasonErrorId = `${reasonId}-error`;
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [failure, setFailure] = useState<unknown>();
  const data = review.data;
  const loading = review.isFetching;
  const canSubmit = Boolean(data && !loading && !review.isError && !pending);

  async function apply() {
    if (!data || !canSubmit) return;
    if (!resume && !reason.trim()) {
      setReasonError("Enter a reason before pausing.");
      return;
    }
    setReasonError(null);
    setFailure(undefined);
    try {
      await onApply(data.revision, reason.trim());
    } catch (error) {
      setFailure(error);
      await review.refetch();
    }
  }

  return (
    <form
      noValidate
      className="grid gap-3 rounded-well border border-hairline-soft bg-fill-1 p-3 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        void apply();
      }}
    >
      {loading && <LoadingLine label="Reading source impact…" />}
      {review.isError && (
        <ActionFailureNotice
          error={review.error}
          title="Couldn’t read source impact"
        />
      )}
      {failure != null && (
        <ActionFailureNotice
          error={failure}
          title="Couldn’t confirm the source change"
        />
      )}
      {data && !review.isError && (
        <>
          {(resume ? data.resumeEffects : data.effects).map((effect) => (
            <p key={effect} className="text-muted-foreground">
              {effect}
            </p>
          ))}
          {data.scans.length > 0 && (
            <ImpactList title="Scans" items={data.scans} entity="run" />
          )}
          {data.recordCount > 0 ? (
            <ImpactList
              title={
                data.recordCount > data.records.length
                  ? `Records shown (${data.records.length} of ${data.recordCount})`
                  : `Affected records (${data.recordCount})`
              }
              items={data.records}
              entity="email"
            />
          ) : (
            <p className="text-muted-foreground">
              No saved records in this review.
            </p>
          )}
          {!resume && (
            <div className="grid gap-1">
              <label htmlFor={reasonId} className="font-medium">
                Reason
              </label>
              <Input
                id={reasonId}
                value={reason}
                aria-invalid={reasonError ? true : undefined}
                aria-describedby={reasonError ? reasonErrorId : undefined}
                onChange={(event) => {
                  setReason(event.target.value);
                  if (reasonError) setReasonError(null);
                }}
                maxLength={280}
                required
              />
              {reasonError ? (
                <p
                  id={reasonErrorId}
                  role="alert"
                  className="text-xs text-destructive"
                >
                  {reasonError}
                </p>
              ) : null}
            </div>
          )}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {review.isError && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void review.refetch()}
          >
            Reload review
          </Button>
        )}
        <Button type="submit" size="sm" disabled={!canSubmit}>
          {resume ? `Resume ${sourceName}` : `Pause ${sourceName}`}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={pending}
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

function useRefreshSourceFacts() {
  const client = useQueryClient();
  return () =>
    rereadQueries(
      client,
      (query) => query.meta?.operation === observability.backgroundOverview.id,
    );
}

type MailScope = {
  id: string | null;
  enabled: boolean;
  label: string;
  control?: MailImportStatus["historyControl"] | undefined;
};

function MailSourcePause() {
  const status = useQuery(purchaseImport.mailImport.queryOptions({}));
  const [selected, setSelected] = useState<string | null>();
  const review = useQuery({
    ...purchaseImport.mailSourcePauseReview.queryOptions({
      mailboxId: selected ?? null,
    }),
    enabled: selected !== undefined,
    staleTime: 0,
  });
  const client = useQueryClient();
  const refresh = useRefreshSourceFacts();
  const mailbox = useMutation(purchaseImport.setMailImport.mutationOptions());
  const history = useMutation(purchaseImport.setMailHistory.mutationOptions());
  const pending = mailbox.isPending || history.isPending;
  if (status.isError)
    return <QueryError query={status} title="Mail source settings" />;
  if (!status.data)
    return <LoadingLine label="Reading Mail source settings…" />;
  const scopes: MailScope[] = [
    ...status.data.mailboxes.map((row) => ({ ...row, id: row.mailboxId })),
    {
      id: null,
      label: "Household mail history",
      enabled: status.data.historicalEnabled,
      control: status.data.historyControl,
    },
  ];

  async function apply(
    scope: MailScope,
    reviewRevision: string,
    reason: string,
  ) {
    const control = scope.control;
    const sourceControl: MailSourceChange = scope.enabled
      ? {
          intent: "pause",
          reason,
          revision: control?.revision ?? null,
          reviewRevision,
        }
      : { intent: "undo", revision: control!.revision };
    const enabled = sourceControl.intent === "undo";
    try {
      const updated =
        scope.id === null
          ? await history.mutateAsync({ enabled, sourceControl })
          : await mailbox.mutateAsync({
              mailboxId: scope.id,
              enabled,
              sourceControl,
            });
      client.setQueryData(purchaseImport.mailImport.queryKey({}), updated);
      setSelected(undefined);
      void refresh();
    } catch (error) {
      void status.refetch();
      throw error;
    }
  }

  return (
    <div className="grid gap-3">
      {scopes.map((scope) => {
        const paused = Boolean(scope.control?.pauseReason);
        const open = selected === scope.id && (scope.enabled || paused);
        return (
          <div key={scope.id ?? "history"} className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span>{scope.label}</span>
                  <StateBadge
                    option={{
                      label: scope.enabled ? "On" : paused ? "Paused" : "Off",
                      stage: scope.enabled
                        ? "done"
                        : paused
                          ? "waiting"
                          : "ended",
                    }}
                    phase={scope.enabled || paused ? "active" : "finished"}
                  />
                </div>
                {paused && (
                  <p className="break-words text-muted-foreground">
                    {scope.control?.pauseReason}
                  </p>
                )}
              </div>
              {(scope.enabled || paused) && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-expanded={open}
                  aria-label={`Review ${paused ? "resume" : "pause"} for ${scope.label}`}
                  disabled={pending}
                  onClick={() => setSelected(open ? undefined : scope.id)}
                >
                  {paused ? "Review resume" : "Review pause"}
                </Button>
              )}
            </div>
            {open && (
              <SourceReview
                sourceName="Mail"
                review={review}
                pending={pending || status.isFetching}
                resume={!scope.enabled}
                onApply={(revision, reason) => apply(scope, revision, reason)}
                onCancel={() => setSelected(undefined)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function ShopSourcePause() {
  const review = useQuery(shop.sourcePauseReview.queryOptions({}));
  const change = useMutation(shop.setSourcePause.mutationOptions());
  const client = useQueryClient();
  const refresh = useRefreshSourceFacts();
  const [open, setOpen] = useState(false);
  const current = review.data;
  if (review.isError && !current)
    return <QueryError query={review} title="Shop source settings" />;
  if (!current) return <LoadingLine label="Reading Shop source settings…" />;

  async function apply(revision: string, reason: string) {
    const updated = await change.mutateAsync(
      current?.paused
        ? { intent: "resume", revision }
        : { intent: "pause", revision, reason },
    );
    client.setQueryData(shop.sourcePauseReview.queryKey({}), updated);
    setOpen(false);
    void refresh();
  }

  const canReview = current.paused || current.connection === "connected";
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span>Shop scheduled scans</span>
            <StateBadge
              option={{
                label: current.paused
                  ? "Paused"
                  : current.connection === "connected"
                    ? "On"
                    : "Disconnected",
                stage: current.paused
                  ? "waiting"
                  : current.connection === "connected"
                    ? "done"
                    : "ended",
              }}
              phase={
                current.paused || current.connection === "connected"
                  ? "active"
                  : "finished"
              }
            />
          </div>
          {current.pauseReason && (
            <p className="break-words text-muted-foreground">
              {current.pauseReason}
            </p>
          )}
        </div>
        {canReview && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={change.isPending}
            aria-expanded={open}
            onClick={() => {
              if (!open) void review.refetch();
              setOpen(!open);
            }}
          >
            {current.paused ? "Review resume" : "Review pause"}
          </Button>
        )}
      </div>
      {open && (
        <SourceReview
          sourceName="Shop"
          review={review}
          pending={change.isPending || !canReview}
          resume={current.paused}
          onApply={apply}
          onCancel={() => setOpen(false)}
        />
      )}
    </div>
  );
}

export function WorkSourcePause({ source }: { source: "Mail" | "Shop" }) {
  return source === "Mail" ? <MailSourcePause /> : <ShopSourcePause />;
}
