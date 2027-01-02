import type { MailCoverageRow } from "@cubby/schemas/mail-coverage";
import { mailCoverageLabel } from "@cubby/schemas/mail-coverage";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { useEffect, useId, useMemo, type FormEvent } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { firstNameOf } from "~/entity/components/member-full-name";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { DateRangeShortcuts } from "~/ui/data-ink/date-span-input";
import { CloseIcon } from "~/ui/icons/close.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { StatusText } from "~/ui/primitives/status-text";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";

import type {
  ControlledMailDraft,
  MailCoverageMailbox,
  MailSearchRow,
} from "./types";

function ControlledRunStatus({
  row,
}: {
  row: Pick<MailSearchRow, "controlledRun">;
}) {
  const controlled = row.controlledRun;
  if (!controlled)
    return <span className="text-muted-foreground">Not requested</span>;
  const importParts = [
    controlled.imports.running
      ? `${countLabel(controlled.imports.running, "import", { formatted: true })} active`
      : null,
    controlled.imports.paused
      ? `${countLabel(controlled.imports.paused, "import", { formatted: true })} paused`
      : null,
    controlled.imports.needsReview
      ? `${countLabel(controlled.imports.needsReview, "import", { formatted: true })} need review`
      : null,
    controlled.imports.failed
      ? `${countLabel(controlled.imports.failed, "import", { formatted: true })} failed`
      : null,
    controlled.imports.completed
      ? `${countLabel(controlled.imports.completed, "import", { formatted: true })} completed`
      : null,
  ].filter(Boolean);

  return (
    <span className="flex flex-wrap items-center gap-2">
      <EntityRefLink entity="run" id={controlled.id} />
      <span>
        {controlled.queued
          ? "Waiting for this mailbox"
          : `Search ${mailCoverageLabel(controlled.status).toLowerCase()}`}
      </span>
      {controlled.phase ? (
        <span className="text-muted-foreground">
          {mailCoverageLabel(controlled.phase)}
        </span>
      ) : null}
      <span>
        Scope:{" "}
        {controlled.from || controlled.to ? (
          <DateDisplay start={controlled.from} end={controlled.to} />
        ) : (
          "All history"
        )}
      </span>
      <span>{importParts.join(" · ") || "No import Runs"}</span>
    </span>
  );
}

/** Why this member cannot search or import from a mailbox. */
export function MailboxControlReason({
  mailbox,
}: {
  mailbox: Pick<MailCoverageMailbox, "memberName">;
}) {
  return (
    <StatusText>
      Only {mailbox.memberName} can search or run imports on this mailbox.
    </StatusText>
  );
}

function MatchPreviewResult({
  isFetching,
  enabled,
  data,
  error,
  onRetry,
}: {
  isFetching: boolean;
  enabled: boolean;
  data:
    | {
        matchedMessages: number | null;
        approximate: boolean;
        checkedAt: string;
        query: string;
      }
    | undefined;
  error: unknown;
  onRetry?: () => void;
}) {
  return (
    <>
      <div aria-live="polite" className="text-sm">
        {isFetching ? (
          <StatusText>Checking the selected dates in Gmail…</StatusText>
        ) : enabled && data ? (
          <div className="space-y-1">
            <p className="font-mono tabular-nums">
              {data.matchedMessages === null
                ? "Gmail did not provide a match count."
                : `${data.approximate ? "About " : ""}${countLabel(data.matchedMessages, "matching message", { formatted: true })}`}
            </p>
            <Description size="xs">
              Candidate matches in Gmail; import rules still apply. Updates when
              you choose new dates.
            </Description>
            <DateDisplay timestamp={data.checkedAt} />
            <Disclosure summary="Gmail search">
              <p className="mt-1 text-xs break-words">{data.query}</p>
            </Disclosure>
          </div>
        ) : null}
      </div>
      {enabled && error ? (
        <InlineLoadFailure
          title="Gmail match preview"
          error={error}
          onRetry={onRetry}
        />
      ) : null}
    </>
  );
}

function ControlledDateRangeFields({
  formId,
  draft,
  onDraftChange,
  disabled,
  onSubmit,
  compact = false,
}: {
  formId: string;
  draft: ControlledMailDraft;
  onDraftChange: (draft: ControlledMailDraft) => void;
  disabled: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  compact?: boolean;
}) {
  const { from, to } = draft;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {compact ? (
          <h3 className="text-sm font-semibold text-foreground-strong">
            Date range
          </h3>
        ) : null}
        <DateRangeShortcuts
          allLabel="All history"
          disabled={disabled}
          onSelect={(bounds) =>
            onDraftChange({
              ...draft,
              from: bounds.dateFrom ?? "",
              to: bounds.dateTo ?? "",
              revision: draft.revision + 1,
            })
          }
        />
      </div>

      <form
        id={`${formId}-range`}
        className={
          compact
            ? "grid grid-cols-1 gap-2 sm:grid-cols-2"
            : "flex flex-wrap items-end gap-3"
        }
        onSubmit={onSubmit}
      >
        <div
          className={
            compact
              ? "min-w-0 space-y-1 text-xs"
              : "space-y-1 text-xs max-sm:w-full"
          }
        >
          <label htmlFor={`${formId}-from`}>From</label>
          <DatePickerInput
            key={`from-${draft.revision}`}
            id={`${formId}-from`}
            value={from || null}
            max={to || undefined}
            placeholder={compact ? "All history" : "Beginning of history"}
            aria-describedby={`${formId}-date-hint`}
            clearable
            className={compact ? "w-full" : "w-48 max-sm:w-full"}
            disabled={disabled}
            onChange={(value) => onDraftChange({ ...draft, from: value ?? "" })}
          />
        </div>
        <div
          className={
            compact
              ? "min-w-0 space-y-1 text-xs"
              : "space-y-1 text-xs max-sm:w-full"
          }
        >
          <label htmlFor={`${formId}-to`}>Through</label>
          <DatePickerInput
            key={`to-${draft.revision}`}
            id={`${formId}-to`}
            value={to || null}
            min={from || undefined}
            placeholder="No end date"
            aria-describedby={`${formId}-date-hint`}
            clearable
            className={compact ? "w-full" : "w-48 max-sm:w-full"}
            disabled={disabled}
            onChange={(value) => onDraftChange({ ...draft, to: value ?? "" })}
          />
        </div>
      </form>
      <p id={`${formId}-date-hint`} className="text-xs text-muted-foreground">
        {compact
          ? "Leave From blank for earlier history; Through starts today."
          : "Leave From blank for earlier history; Through starts today. Type “1 year ago” or “today”, then press Enter or leave the field."}
      </p>
    </>
  );
}

function ControlledImportConfirmation({
  run,
  state,
}: {
  run: string;
  state: "queued" | "running";
}) {
  return (
    <output className="flex flex-wrap items-center gap-2 text-sm">
      <EntityRefLink entity="run" id={run} />
      <span>
        {state === "queued"
          ? "Waiting for this mailbox’s current search. Follow the Run for search and import progress."
          : "Search and import started. Follow the Run for progress."}
      </span>
    </output>
  );
}

function OtherMemberMailboxNotice({
  mailbox,
}: {
  mailbox: MailCoverageMailbox;
}) {
  if (mailbox.isSelf || !mailbox.canControl) return null;
  return (
    <Panel tone="muted" className="text-xs text-foreground">
      Actions below run on{" "}
      <span className="font-medium">{mailbox.memberName}’s</span> mailbox (
      {mailbox.label}).
    </Panel>
  );
}

function useMailMatchPreview({
  mailbox,
  vendorId,
  vendorIds,
  draft,
  canPreview,
  datesValid,
}: {
  mailbox: MailCoverageMailbox;
  vendorId?: string;
  vendorIds?: string[];
  draft: ControlledMailDraft;
  canPreview: boolean;
  datesValid: boolean;
}) {
  const { from, to, previewEnabled } = draft;
  const isOther = !mailbox.isSelf;
  const ownerFirstName = firstNameOf(mailbox.memberName);
  const preview = useQuery({
    ...purchaseImport.mailMatchPreview.queryOptions({
      mailboxId: mailbox.mailboxId,
      ...(vendorIds ? { vendorIds } : { vendorId }),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    }),
    enabled: previewEnabled && canPreview && datesValid,
    staleTime: 30_000,
    retry: false,
  });
  const previewLabel = preview.isFetching
    ? "Checking Gmail…"
    : previewEnabled
      ? isOther
        ? `Refresh matches in ${ownerFirstName}’s Gmail`
        : "Refresh Gmail matches"
      : isOther
        ? `Check matches in ${ownerFirstName}’s Gmail`
        : "Check Gmail matches";
  return { preview, previewLabel };
}

function MatchPreviewButton({
  formId,
  disabled,
  label,
  draft,
  preview,
  onDraftChange,
}: {
  formId: string;
  disabled: boolean;
  label: string;
  draft: ControlledMailDraft;
  preview: { refetch: () => unknown };
  onDraftChange: (draft: ControlledMailDraft) => void;
}) {
  return (
    <Button
      type="button"
      form={`${formId}-range`}
      variant="outline"
      disabled={disabled}
      onClick={(event) => {
        if (!event.currentTarget.form?.reportValidity()) return;
        if (draft.previewEnabled) void preview.refetch();
        else onDraftChange({ ...draft, previewEnabled: true });
      }}
    >
      {label}
    </Button>
  );
}

function ControlledImportActions({
  row,
  mailbox,
  draft,
  onDraftChange,
}: {
  row: MailSearchRow;
  mailbox: MailCoverageMailbox;
  draft: ControlledMailDraft;
  onDraftChange: (draft: ControlledMailDraft) => void;
}) {
  const formId = useId();
  const { from, to, previewEnabled } = draft;
  const isOther = !mailbox.isSelf;
  const ownerFirstName = firstNameOf(mailbox.memberName);
  const memberParam = isOther ? { member: mailbox.memberId } : {};

  const canPreview = row.searchesTotal > 0;
  const datesValid = !from || !to || from <= to;
  const { preview, previewLabel } = useMailMatchPreview({
    mailbox,
    vendorId: row.vendorId,
    draft,
    canPreview,
    datesValid,
  });

  const searchNow = useActionMutation({
    mutationFn: () => purchaseImport.discoverMail.mutationOptions(),
    success: isOther
      ? `Started Gmail check for ${mailbox.memberName}`
      : "Started Gmail check",
    error: "Couldn't start Gmail check",
  });
  const control = useActionMutation({
    mutationFn: () => purchaseImport.controlledMailImport.mutationOptions(),
    error: "Couldn't start controlled import",
  });

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!mailbox.enabled || searchNow.isPending}
          onClick={() =>
            searchNow.mutate({
              mailboxId: row.mailboxId,
              ...memberParam,
            })
          }
        >
          {searchNow.isPending
            ? "Starting check…"
            : isOther
              ? `Search ${ownerFirstName}’s mailbox now`
              : "Search now"}
        </Button>
        {!mailbox.enabled ? (
          <span className="text-xs text-muted-foreground">
            Turn on import to run a mailbox check.
          </span>
        ) : null}
      </div>
      {searchNow.error ? (
        <ActionFailureNotice
          title="Couldn't search mailbox"
          error={searchNow.error}
        />
      ) : null}

      <p className="max-w-prose text-xs text-muted-foreground">
        Scoped import waits for this mailbox’s current search. Automatic imports
        keep running.
      </p>

      <ControlledDateRangeFields
        formId={formId}
        draft={draft}
        onDraftChange={onDraftChange}
        disabled={!canPreview || control.isPending}
        onSubmit={(event) => {
          event.preventDefault();
          if (!canPreview || !datesValid || control.isPending) return;
          control.mutate({
            mailboxId: row.mailboxId,
            vendorId: row.vendorId,
            ...(from ? { from } : {}),
            ...(to ? { to } : {}),
          });
        }}
      />

      <div className="space-y-2">
        <MatchPreviewButton
          formId={formId}
          disabled={!canPreview || !datesValid || preview.isFetching}
          label={previewLabel}
          draft={draft}
          preview={preview}
          onDraftChange={onDraftChange}
        />
        <MatchPreviewResult
          isFetching={preview.isFetching}
          enabled={previewEnabled}
          data={preview.data}
          error={preview.error}
          onRetry={() => void preview.refetch()}
        />
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          form={`${formId}-range`}
          disabled={!canPreview || !datesValid || control.isPending}
        >
          {control.isPending
            ? "Starting import…"
            : isOther
              ? `Import from ${ownerFirstName}’s mailbox`
              : "Import"}
        </Button>
      </div>

      {control.error ? (
        <ActionFailureNotice
          title="Couldn't start import"
          error={control.error}
        />
      ) : null}
      {control.data && row.controlledRun?.id !== control.data.run ? (
        <ControlledImportConfirmation
          run={control.data.run}
          state={control.data.state}
        />
      ) : null}
    </>
  );
}

export function ControlledMailImport({
  row,
  mailbox,
  draft,
  onDraftChange,
  titled = true,
}: {
  row: MailSearchRow;
  mailbox: MailCoverageMailbox;
  draft: ControlledMailDraft;
  onDraftChange: (draft: ControlledMailDraft) => void;
  /** Off inside a dialog that already names the action. */
  titled?: boolean;
}) {
  return (
    <section
      className={cn(
        "min-w-0 space-y-3",
        titled && "border-t border-border pt-4",
      )}
      aria-label="Controlled import"
    >
      {titled ? (
        <h2 className="text-base font-semibold">Search and import</h2>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
        <span className="max-w-full min-w-0 overflow-hidden">
          <EntityRefLink
            entity="vendor"
            id={row.vendorId}
            name={row.vendorName}
          />
        </span>
        <span className="min-w-0 break-words">{mailbox.label}</span>
        <span className="text-xs text-muted-foreground">
          Automatic import {mailbox.enabled ? "on" : "off"}
        </span>
      </div>

      <OtherMemberMailboxNotice mailbox={mailbox} />

      {!mailbox.canControl ? <MailboxControlReason mailbox={mailbox} /> : null}

      {row.queue.reason ? (
        <p className="text-xs text-muted-foreground">{row.queue.reason}</p>
      ) : null}
      {row.queue.runId ? (
        <p className="flex flex-wrap items-center gap-2 text-xs">
          Current work <EntityRefLink entity="run" id={row.queue.runId} />
        </p>
      ) : null}
      {row.searchesTotal === 0 ? (
        <StatusText>
          Add a sender or domain to{" "}
          <EntityRefLink
            entity="vendor"
            id={row.vendorId}
            name={row.vendorName}
          />{" "}
          before searching.
        </StatusText>
      ) : null}
      {row.searchTerms.length > 0 ? (
        <p className="text-xs break-words text-muted-foreground">
          Search identity: {row.searchTerms.join(" · ")}
        </p>
      ) : null}
      {row.controlledRun ? (
        <output className="block text-sm">
          <ControlledRunStatus row={row} />
        </output>
      ) : null}

      {mailbox.canControl ? (
        <ControlledImportActions
          row={row}
          mailbox={mailbox}
          draft={draft}
          onDraftChange={onDraftChange}
        />
      ) : null}
    </section>
  );
}

function batchRequestKey(input: {
  mailboxId: string;
  vendorIds: readonly string[];
  from?: string;
  to?: string;
}): string {
  return JSON.stringify({
    mailboxId: input.mailboxId,
    vendorIds: [...input.vendorIds].sort(),
    from: input.from ?? "",
    to: input.to ?? "",
  });
}

export function useBatchControlledMailImport() {
  return useActionMutation({
    mutationFn: () => purchaseImport.controlledMailImport.mutationOptions(),
    error: "Couldn't start controlled import",
  });
}

export type BatchControlledMailImportMutation = ReturnType<
  typeof useBatchControlledMailImport
>;

export function BatchControlledMailImport({
  rows,
  mailbox,
  draft,
  onDraftChange,
  onRemoveVendor,
  onClearSelection,
  control,
}: {
  rows: readonly MailCoverageRow[];
  mailbox: MailCoverageMailbox;
  draft: ControlledMailDraft;
  onDraftChange: (draft: ControlledMailDraft) => void;
  onRemoveVendor: (vendorId: MailCoverageRow["vendorId"]) => void;
  onClearSelection: () => void;
  control: BatchControlledMailImportMutation;
}) {
  const formId = useId();
  const { from, to, previewEnabled } = draft;
  const isOther = !mailbox.isSelf;
  const ownerFirstName = firstNameOf(mailbox.memberName);

  const selectedVendors = useMemo(() => {
    const seen = new Set<string>();
    const unique: MailCoverageRow[] = [];
    for (const row of rows) {
      if (seen.has(row.vendorId)) continue;
      seen.add(row.vendorId);
      unique.push(row);
    }
    return unique;
  }, [rows]);

  const vendorIds = useMemo(
    () => selectedVendors.map((row) => row.vendorId),
    [selectedVendors],
  );
  const currentRequestKey = useMemo(
    () =>
      batchRequestKey({
        mailboxId: mailbox.mailboxId,
        vendorIds,
        from,
        to,
      }),
    [from, mailbox.mailboxId, to, vendorIds],
  );
  const datesValid = !from || !to || from <= to;
  const canPreview = mailbox.canControl && vendorIds.length > 0;
  const canStart = canPreview && datesValid;

  const { preview, previewLabel } = useMailMatchPreview({
    mailbox,
    vendorIds,
    draft,
    canPreview,
    datesValid,
  });

  const submittedRequestKey = control.variables
    ? batchRequestKey({
        mailboxId: control.variables.mailboxId,
        vendorIds: control.variables.vendorIds ?? [],
        from: control.variables.from,
        to: control.variables.to,
      })
    : null;
  const matchesCurrentRequest =
    submittedRequestKey !== null && submittedRequestKey === currentRequestKey;

  const { isPending, reset } = control;
  useEffect(() => {
    if (
      !isPending &&
      submittedRequestKey !== null &&
      submittedRequestKey !== currentRequestKey
    ) {
      reset();
    }
  }, [currentRequestKey, isPending, reset, submittedRequestKey]);

  const vendorCountLabel = countLabel(vendorIds.length, "Vendor", {
    formatted: true,
  });

  return (
    <section className="min-w-0 space-y-4" aria-label="Batch controlled import">
      <OtherMemberMailboxNotice mailbox={mailbox} />

      {!mailbox.canControl ? <MailboxControlReason mailbox={mailbox} /> : null}

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground-strong">
            Selected Vendors
          </h3>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={control.isPending}
            onClick={onClearSelection}
          >
            Clear selection
          </Button>
        </div>
        <ul className="flex flex-wrap gap-2" aria-label="Selected Vendors">
          {selectedVendors.map((row) => (
            <li
              key={row.vendorId}
              className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-control border border-border bg-well py-1 pr-1 pl-1"
            >
              <span className="max-w-full min-w-0 overflow-hidden">
                <EntityRefLink
                  entity="vendor"
                  id={row.vendorId}
                  name={row.vendorName}
                />
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                mobileSize="touch"
                disabled={control.isPending}
                aria-label={`Remove ${row.vendorName}`}
                onClick={() => onRemoveVendor(row.vendorId)}
              >
                <CloseIcon className="size-3" aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      </div>

      {mailbox.canControl ? (
        <div className="space-y-3 border-t border-border pt-3">
          <ControlledDateRangeFields
            formId={formId}
            draft={draft}
            onDraftChange={onDraftChange}
            disabled={!canPreview || control.isPending}
            compact
            onSubmit={(event) => {
              event.preventDefault();
              if (!canStart || control.isPending) return;
              control.mutate({
                mailboxId: mailbox.mailboxId,
                vendorIds,
                ...(from ? { from } : {}),
                ...(to ? { to } : {}),
              });
            }}
          />

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              form={`${formId}-range`}
              disabled={!canStart || control.isPending}
            >
              {control.isPending
                ? "Starting import…"
                : isOther
                  ? `Import ${vendorCountLabel} from ${ownerFirstName}’s mailbox`
                  : `Import ${vendorCountLabel}`}
            </Button>
            <MatchPreviewButton
              formId={formId}
              disabled={
                !canPreview ||
                !datesValid ||
                preview.isFetching ||
                control.isPending
              }
              label={previewLabel}
              draft={draft}
              preview={preview}
              onDraftChange={onDraftChange}
            />
          </div>

          {matchesCurrentRequest && control.error ? (
            <ActionFailureNotice
              title="Couldn't start import"
              error={control.error}
            />
          ) : null}
          {matchesCurrentRequest && control.data ? (
            <ControlledImportConfirmation
              run={control.data.run}
              state={control.data.state}
            />
          ) : null}

          <MatchPreviewResult
            isFetching={preview.isFetching}
            enabled={previewEnabled}
            data={preview.data}
            error={preview.error}
            onRetry={() => void preview.refetch()}
          />

          <p className="max-w-prose text-xs text-muted-foreground">
            Shared searches run once behind this mailbox’s current search. Each
            import stays scoped to one Vendor; automatic imports keep running.
          </p>
        </div>
      ) : null}
    </section>
  );
}
