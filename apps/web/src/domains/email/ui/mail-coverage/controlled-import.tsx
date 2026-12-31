import type { MailCoverageRow } from "@cubby/schemas/mail-coverage";
import { mailCoverageLabel } from "@cubby/schemas/mail-coverage";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useId } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { firstNameOf } from "~/entity/components/member-full-name";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { DateRangeShortcuts } from "~/ui/data-ink/date-span-input";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { StatusText } from "~/ui/primitives/status-text";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";

import type { ControlledMailDraft, MailCoverageMailbox } from "./types";

const activeRunStatuses = new Set<string>(ACTIVE_RUN_STATUSES);

function ControlledRunStatus({ row }: { row: MailCoverageRow }) {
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
          ? "Waiting for active work"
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

function MatchPreviewResult({
  isFetching,
  enabled,
  data,
  error,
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
}) {
  return (
    <>
      <div aria-live="polite" className="text-sm">
        {isFetching ? (
          <StatusText>Checking the selected dates in Gmail…</StatusText>
        ) : enabled && data ? (
          <div className="space-y-1">
            <p>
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
      {enabled && error ? <InlineLoadFailure error={error} /> : null}
    </>
  );
}

function ControlledImportActions({
  row,
  mailbox,
  draft,
  onDraftChange,
}: {
  row: MailCoverageRow;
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
  const preview = useQuery({
    ...purchaseImport.mailMatchPreview.queryOptions({
      mailboxId: row.mailboxId,
      vendorId: row.vendorId,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    }),
    enabled: previewEnabled && canPreview,
    staleTime: 30_000,
    retry: false,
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
  const resume = useActionMutation({
    mutationFn: () =>
      purchaseImport.resumeControlledMailImport.mutationOptions(),
    success: isOther
      ? `Restored ${mailbox.memberName}’s automatic Mail import`
      : "Previous Mail import setting restored",
    error: "Couldn't resume automatic Mail import",
  });

  const alreadyRunning =
    row.controlledRun !== null &&
    (activeRunStatuses.has(row.controlledRun.status) ||
      row.controlledRun.imports.running > 0 ||
      row.controlledRun.imports.paused > 0);
  const canStart = canPreview && !alreadyRunning;

  const previewLabel = preview.isFetching
    ? "Checking Gmail…"
    : previewEnabled
      ? isOther
        ? `Refresh matches in ${ownerFirstName}’s Gmail`
        : "Refresh Gmail matches"
      : isOther
        ? `Check matches in ${ownerFirstName}’s Gmail`
        : "Check Gmail matches";

  const resumeLabel = resume.isPending
    ? "Resuming…"
    : mailbox.resumeEnabled
      ? isOther
        ? `Resume ${ownerFirstName}’s automatic import`
        : "Resume automatic import"
      : isOther
        ? `Resume ${ownerFirstName}’s queued imports; keep automatic off`
        : "Resume queued imports; keep automatic off";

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
        Scoped import runs next after active work finishes. Other automatic
        imports on this mailbox pause until resumed.
      </p>

      <DateRangeShortcuts
        allLabel="All history"
        disabled={!canPreview || control.isPending}
        onSelect={(bounds) =>
          onDraftChange({
            ...draft,
            from: bounds.dateFrom ?? "",
            to: bounds.dateTo ?? "",
            revision: draft.revision + 1,
          })
        }
      />

      <form
        id={`${formId}-range`}
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canStart || control.isPending) return;
          control.mutate({
            mailboxId: row.mailboxId,
            vendorId: row.vendorId,
            ...(from ? { from } : {}),
            ...(to ? { to } : {}),
          });
        }}
      >
        <div className="space-y-1 text-xs max-sm:w-full">
          <label htmlFor={`${formId}-from`}>From</label>
          <DatePickerInput
            key={`from-${draft.revision}`}
            id={`${formId}-from`}
            value={from || null}
            max={to || undefined}
            placeholder="Beginning of history"
            aria-describedby={`${formId}-date-hint`}
            clearable
            className="w-48 max-sm:w-full"
            disabled={!canPreview || control.isPending}
            onChange={(value) => onDraftChange({ ...draft, from: value ?? "" })}
          />
        </div>
        <div className="space-y-1 text-xs max-sm:w-full">
          <label htmlFor={`${formId}-to`}>Through</label>
          <DatePickerInput
            key={`to-${draft.revision}`}
            id={`${formId}-to`}
            value={to || null}
            min={from || undefined}
            placeholder="No end date"
            aria-describedby={`${formId}-date-hint`}
            clearable
            className="w-48 max-sm:w-full"
            disabled={!canPreview || control.isPending}
            onChange={(value) => onDraftChange({ ...draft, to: value ?? "" })}
          />
        </div>
      </form>
      <p id={`${formId}-date-hint`} className="text-xs text-muted-foreground">
        Leave From blank for earlier history; Through starts today. Type “1 year
        ago” or “today”, then press Enter or leave the field.
      </p>

      <div className="space-y-2">
        <Button
          type="button"
          form={`${formId}-range`}
          variant="outline"
          disabled={!canPreview || preview.isFetching}
          onClick={(event) => {
            if (!event.currentTarget.form?.reportValidity()) return;
            if (previewEnabled) void preview.refetch();
            else onDraftChange({ ...draft, previewEnabled: true });
          }}
        >
          {previewLabel}
        </Button>
        <MatchPreviewResult
          isFetching={preview.isFetching}
          enabled={previewEnabled}
          data={preview.data}
          error={preview.error}
        />
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          form={`${formId}-range`}
          disabled={!canStart || control.isPending}
        >
          {control.isPending
            ? "Starting import…"
            : isOther
              ? `Import next from ${ownerFirstName}’s mailbox`
              : "Import next"}
        </Button>
        {mailbox.resumeEnabled !== null ? (
          <Button
            type="button"
            variant="outline"
            disabled={resume.isPending || control.isPending}
            onClick={() =>
              resume.mutate({
                mailboxId: row.mailboxId,
                ...memberParam,
              })
            }
          >
            {resumeLabel}
          </Button>
        ) : null}
      </div>

      {control.error ? (
        <ActionFailureNotice
          title="Couldn't start import"
          error={control.error}
        />
      ) : null}
      {resume.error ? (
        <ActionFailureNotice
          title="Couldn't resume import"
          error={resume.error}
        />
      ) : null}
      {control.data && row.controlledRun?.id !== control.data.run ? (
        <output className="flex flex-wrap items-center gap-2 text-sm">
          <EntityRefLink entity="run" id={control.data.run} />
          <span>
            {control.data.state === "queued"
              ? "Waiting for active work to finish. Follow the Run for search and import progress."
              : "Search and import started. Follow the Run for progress."}
          </span>
        </output>
      ) : null}
    </>
  );
}

export function ControlledMailImport({
  row,
  mailbox,
  draft,
  onDraftChange,
}: {
  row: MailCoverageRow;
  mailbox: MailCoverageMailbox;
  draft: ControlledMailDraft;
  onDraftChange: (draft: ControlledMailDraft) => void;
}) {
  const isOther = !mailbox.isSelf;
  const importStatusLabel = mailbox.enabled
    ? "on"
    : mailbox.resumeEnabled !== null
      ? "paused"
      : "off";

  return (
    <section
      className="min-w-0 space-y-3 border-t border-border pt-4"
      aria-label="Controlled import"
    >
      <h2 className="text-base font-semibold">Search and import</h2>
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
          Automatic import {importStatusLabel}
        </span>
      </div>

      {isOther && mailbox.canControl ? (
        <Panel tone="muted" className="text-xs text-foreground">
          Actions below run on{" "}
          <span className="font-medium">{mailbox.memberName}’s</span> mailbox (
          {mailbox.label}).
        </Panel>
      ) : null}

      {!mailbox.canControl ? (
        <StatusText>
          Only {mailbox.memberName} can search or run imports on this mailbox.
        </StatusText>
      ) : null}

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
