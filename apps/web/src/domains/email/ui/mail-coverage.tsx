import { senderAttribution as senderAttributionSchema } from "@cubby/schemas/mail-coverage";
import type {
  MailCoverage,
  MailCoverageRow,
  MailCoverageState,
  MailCoverageView,
} from "@cubby/schemas/mail-coverage";
import {
  mailCoverageLabel,
  mailCoverageState,
  mailCoverageStatePresentation,
} from "@cubby/schemas/mail-coverage";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useCallback, useId, useMemo, useState, type ReactNode } from "react";

import { SenderAttributionDetails } from "~/domains/email/ui/sender-attribution";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import RTable from "~/entity/table/table";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { formatCount, formatCurrency } from "~/lib/number-format";

/** Round dollar charge totals to integer cents so IEEE-754 sums never leak extra digits. */
const formatChargeCurrency = (value: number): string =>
  formatCurrency(Math.round(value * 100) / 100, 2, { fixedCents: true });
import { DateDisplay } from "~/ui/data-ink/date-display";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { DateRangeShortcuts } from "~/ui/data-ink/date-span-input";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { Facts } from "~/ui/domain/facts";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { STAGE_PRESENTATION } from "~/ui/domain/state-badge";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { StatusText } from "~/ui/primitives/status-text";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "~/ui/primitives/tabs";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { SidePanel } from "~/ui/surfaces/side-panel";

const activeRunStatuses = new Set<string>(ACTIVE_RUN_STATUSES);
/** Controlled work follows the member's Run; automatic discovery follows its windows. */
const mailCoverageRefetchInterval = (coverage: MailCoverage | undefined) => {
  if (
    coverage?.rows.some(
      ({ controlledRun }) =>
        controlledRun &&
        ((!controlledRun.queued && controlledRun.status === "running") ||
          controlledRun.imports.running > 0),
    )
  )
    return 30_000;
  return coverage?.discovery.some((row) => row.runStatus === "running") ||
    coverage?.rows.some((row) => row.queue.state === "running")
    ? 30_000
    : false;
};

const coverageVendors = (coverage: MailCoverage) => [
  ...new Map(
    coverage.rows.map((row) => [
      row.vendorId,
      { id: row.vendorId, name: row.vendorName },
    ]),
  ).values(),
];

function CoverageDetails({
  label,
  facts,
  open,
}: {
  label: string;
  open?: boolean;
  facts: readonly (readonly [string, ReactNode])[];
}) {
  return (
    <Disclosure summary={label} defaultOpen={open} className="text-xs">
      <Facts
        layout="list"
        className="pt-2"
        facts={facts.map(([name, value]) => ({ label: name, value }))}
      />
    </Disclosure>
  );
}

function SenderCoverageDetails({
  sender,
  mailboxName,
  onSaved,
  vendors,
}: {
  sender: MailCoverage["senderCoverage"][number];
  mailboxName: (id: string) => string;
  onSaved: () => void;
  vendors: MailCoverage["senderAttributions"][number]["vendors"];
}) {
  return (
    <div className="space-y-4">
      <SenderAttributionDetails
        attribution={sender.attribution}
        vendors={vendors}
        onSaved={onSaved}
      />
      <CoverageDetails
        label="Sender details"
        open
        facts={[
          ["Sender", sender.sender],
          ["Mailbox", mailboxName(sender.mailboxId)],
          ["Historical search", sender.query],
          ["Search status", mailCoverageLabel(sender.state)],
          [
            "Completed",
            sender.completedAt ? (
              <DateDisplay key="completed" timestamp={sender.completedAt} />
            ) : (
              "Not recorded"
            ),
          ],
          ["Local Emails", formatCount(sender.scanned)],
          ["Classified", formatCount(sender.classified)],
          ["Content saved", formatCount(sender.retained)],
          ["Related", formatCount(sender.related)],
          ["Imported Emails", formatCount(sender.imported)],
          ["Linked Emails", formatCount(sender.linkedEmails)],
          ["Purchases", formatCount(sender.linkedPurchases)],
          ["Seller unresolved", formatCount(sender.sellerUnresolved)],
          [
            "Search Run",
            sender.runId ? (
              <EntityRefLink key="run" entity="run" id={sender.runId} />
            ) : (
              "—"
            ),
          ],
        ]}
      />
    </div>
  );
}

const coverageViews = [
  ["all", "All Vendors"],
  ["charges", "Charges, no order"],
  ["order_mail", "Order mail, no order"],
  ["cant_search", "Can't search"],
  ["runs", "Runs"],
] satisfies [MailCoverageView, string][];
const runProblem = (row: MailCoverageRow) =>
  row.controlledRun !== null &&
  (row.controlledRun.imports.failed > 0 ||
    row.controlledRun.imports.needsReview > 0 ||
    ["failed", "dispatch_failed", "paused_auth"].includes(
      row.controlledRun.status,
    ));
const inView = (row: MailCoverageRow, view: MailCoverageView) => {
  switch (view) {
    case "all":
      return true;
    case "charges":
      return row.unallocatedCharges.count > 0;
    case "order_mail":
      return row.unlinkedOrderEmails > 0;
    case "cant_search":
      return row.state === "no_search_identity";
    case "runs":
      return (
        row.queue.state === "running" ||
        row.queue.state === "queued" ||
        row.controlledRun !== null
      );
  }
};
const viewEmptyState = {
  all: "Connect Gmail in Settings to see Mail coverage.",
  charges: "Every charge with a Vendor has an order.",
  order_mail: "Every order Email Cubby kept is linked to an order.",
  cant_search: "Every Vendor has a mail search.",
  runs: "No search is running or queued, and no import was requested.",
} satisfies Record<MailCoverageView, string>;
/** Rows the member can act on first: money, then mail, then blocked searches. */
const urgency = (row: MailCoverageRow) =>
  row.unallocatedCharges.count
    ? 0
    : row.unlinkedOrderEmails
      ? 1
      : runProblem(row)
        ? 2
        : row.state === "no_search_identity"
          ? 3
          : row.queue.state === "running" || row.queue.state === "queued"
            ? 4
            : row.state === "in_progress" || row.state === "not_started"
              ? 5
              : 6;
const byUrgency = (a: MailCoverageRow, b: MailCoverageRow) =>
  urgency(a) - urgency(b) ||
  b.unallocatedCharges.amount - a.unallocatedCharges.amount ||
  b.unlinkedOrderEmails - a.unlinkedOrderEmails ||
  a.vendorName.localeCompare(b.vendorName);

const queueLabel = (row: MailCoverageRow) =>
  row.queue.state === "running"
    ? "Running now"
    : row.queue.state === "queued"
      ? `Next · #${formatCount(row.queue.position ?? 1)}`
      : row.queue.state === "paused"
        ? "Paused"
        : null;

function QueueCell({ row }: { row: MailCoverageRow }) {
  return (
    <span
      className="flex items-center gap-1"
      title={row.queue.reason ?? undefined}
    >
      <StatusText
        tone={
          row.queue.state === "running"
            ? "positive"
            : row.queue.state === "paused"
              ? "warning"
              : "muted"
        }
      >
        {queueLabel(row) ?? "—"}
      </StatusText>
      {row.queue.runId ? (
        <EntityRefLink entity="run" id={row.queue.runId} />
      ) : null}
    </span>
  );
}

/** Searches done, when last searched and the queue, on one line. */
function SearchCell({ row }: { row: MailCoverageRow }) {
  if (!row.searchesTotal) return <StatusText tone="muted">—</StatusText>;
  const queue = queueLabel(row);
  return (
    <span
      className="flex items-center gap-1.5 whitespace-nowrap"
      title={row.queue.reason ?? undefined}
    >
      <span className="font-mono tabular-nums">
        {formatCount(row.searchesCompleted)}/{formatCount(row.searchesTotal)}
      </span>
      <span aria-hidden className="text-muted-foreground">
        ·
      </span>
      {row.lastSearchedAt ? (
        <DateDisplay timestamp={row.lastSearchedAt} />
      ) : (
        <StatusText tone="muted">Never</StatusText>
      )}
      {queue ? (
        <StatusText tone={row.queue.state === "running" ? "positive" : "muted"}>
          · {queue}
        </StatusText>
      ) : null}
    </span>
  );
}

function CoverageCountLink({
  row,
  stage,
  children,
}: {
  row: MailCoverageRow;
  stage: "known" | "classified" | "retained" | "linked";
  children: ReactNode;
}) {
  return (
    <Link
      to="/emails"
      search={{
        coverageVendorId: row.vendorId,
        coverageStage: stage,
        mailboxId: row.mailboxId,
        ledgerPartyId: row.memberId,
      }}
      className="font-mono tabular-nums underline-offset-2 hover:underline"
      onClick={(event) => event.stopPropagation()}
    >
      {children}
    </Link>
  );
}

function ControlledRunStatus({ row }: { row: MailCoverageRow }) {
  const controlled = row.controlledRun;
  if (!controlled)
    return <span className="text-muted-foreground">Not requested</span>;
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
      <span>
        {[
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
        ]
          .filter(Boolean)
          .join(" · ") || "No import Runs"}
      </span>
    </span>
  );
}

function initialControlledMailDraft() {
  return {
    from: "",
    to: householdLocalDate(),
    previewEnabled: false,
    revision: 0,
  };
}

function ControlledMailImport({
  row,
  mailbox,
  draft,
  onDraftChange,
}: {
  row: MailCoverageRow;
  mailbox: MailCoverage["mailboxes"][number];
  draft: ReturnType<typeof initialControlledMailDraft>;
  onDraftChange: (draft: ReturnType<typeof initialControlledMailDraft>) => void;
}) {
  const formId = useId();
  const { from, to, previewEnabled } = draft;
  const canPreview = mailbox.canControl && row.searchesTotal > 0;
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
  const control = useActionMutation({
    mutationFn: () => purchaseImport.controlledMailImport.mutationOptions(),
    error: "Couldn't start controlled import",
  });
  const resume = useActionMutation({
    mutationFn: () =>
      purchaseImport.resumeControlledMailImport.mutationOptions(),
    success: "Previous Mail import setting restored",
    error: "Couldn't resume automatic Mail import",
  });
  const alreadyRunning =
    row.controlledRun !== null &&
    (activeRunStatuses.has(row.controlledRun.status) ||
      row.controlledRun.imports.running > 0 ||
      row.controlledRun.imports.paused > 0);
  const canControl =
    mailbox.canControl && row.searchesTotal > 0 && !alreadyRunning;
  return (
    <section
      className="min-w-0 space-y-3 border-t py-4"
      aria-label="Controlled import"
    >
      <h2 className="text-base font-semibold">Import selected Vendor</h2>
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
          Automatic import{" "}
          {mailbox.enabled
            ? "on"
            : mailbox.resumeEnabled !== null
              ? "paused"
              : "off"}
        </span>
      </div>
      <p className="max-w-prose text-xs text-muted-foreground">
        Runs next after active work finishes. Other imports stay paused until
        you resume this mailbox. Paid AI uses the household budget.
      </p>
      {!mailbox.canControl ? (
        <StatusText>
          Only the connected mailbox member can control this import.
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
          if (!canControl || control.isPending) return;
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
          {preview.isFetching
            ? "Checking Gmail…"
            : previewEnabled
              ? "Refresh Gmail matches"
              : "Check Gmail matches"}
        </Button>
        <div aria-live="polite" className="text-sm">
          {preview.isFetching ? (
            <StatusText>Checking the selected dates in Gmail…</StatusText>
          ) : previewEnabled && preview.data ? (
            <div className="space-y-1">
              <p>
                {preview.data.matchedMessages === null
                  ? "Gmail did not provide a match count."
                  : `${preview.data.approximate ? "About " : ""}${countLabel(preview.data.matchedMessages, "matching message", { formatted: true })}`}
              </p>
              <Description size="xs">
                Candidate matches in Gmail; import rules still apply. Updates
                when you choose new dates.
              </Description>
              <DateDisplay timestamp={preview.data.checkedAt} />
              <Disclosure summary="Gmail search">
                <p className="mt-1 text-xs break-words">{preview.data.query}</p>
              </Disclosure>
            </div>
          ) : null}
        </div>
        {previewEnabled && preview.error ? (
          <ErrorDisplay error={preview.error} />
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          form={`${formId}-range`}
          disabled={!canControl || control.isPending}
        >
          {control.isPending ? "Starting import…" : "Import next"}
        </Button>
        {mailbox.resumeEnabled !== null ? (
          <Button
            type="button"
            variant="outline"
            disabled={
              !mailbox.canControl || resume.isPending || control.isPending
            }
            onClick={() => resume.mutate({ mailboxId: row.mailboxId })}
          >
            {resume.isPending
              ? "Resuming…"
              : mailbox.resumeEnabled
                ? "Resume automatic import"
                : "Resume queued imports; keep automatic off"}
          </Button>
        ) : null}
      </div>
      {control.error ? (
        <ErrorDisplay error={control.error} live="alert" />
      ) : null}
      {resume.error ? <ErrorDisplay error={resume.error} live="alert" /> : null}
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
    </section>
  );
}

/** The declared glyph for a search state; its shape alone tells states apart. */
function StateGlyph({ state }: { state: MailCoverageState }) {
  const { glyph, role } = mailCoverageStatePresentation[state];
  return (
    <svg
      viewBox="0 0 10 10"
      aria-hidden
      className={cn("size-2.5 shrink-0", STAGE_PRESENTATION[role].mark)}
    >
      {glyph === "filled" ? (
        <circle cx="5" cy="5" r="4" fill="currentColor" />
      ) : glyph === "ring" ? (
        <>
          <circle
            cx="5"
            cy="5"
            r="3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <circle cx="5" cy="5" r="1.5" fill="currentColor" />
        </>
      ) : glyph === "dash" ? (
        <path d="M1.5 5h7" stroke="currentColor" strokeWidth="1.5" />
      ) : glyph === "half" ? (
        <>
          <circle
            cx="5"
            cy="5"
            r="3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path d="M5 1.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" />
        </>
      ) : (
        <circle
          cx="5"
          cy="5"
          r="3.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray={glyph === "dotted" ? "1.4 1.4" : undefined}
        />
      )}
    </svg>
  );
}

/** Found mail with no linked Purchase is the gap the grid exists to show. */
function MailboxHealth({
  coverage,
  mailboxId,
}: {
  coverage: MailCoverage;
  mailboxId?: string;
}) {
  const mailboxes = coverage.mailboxes.filter(
    (mailbox) => !mailboxId || mailbox.mailboxId === mailboxId,
  );
  if (!mailboxes.length) return null;
  return (
    <ul className="space-y-1 text-xs" aria-label="Mailbox health">
      {mailboxes.map((mailbox) => {
        const discovery = coverage.discovery.find(
          (row) => row.mailboxId === mailbox.mailboxId,
        );
        return (
          <li
            key={mailbox.mailboxId}
            className="flex flex-wrap items-center gap-x-2 gap-y-0.5"
          >
            <span className="font-medium">{mailbox.label}</span>
            <span className="text-muted-foreground">
              Last poll{" "}
              {discovery?.lastPolledAt ? (
                <DateDisplay timestamp={discovery.lastPolledAt} />
              ) : (
                "not recorded"
              )}
            </span>
            <span className="font-mono text-muted-foreground tabular-nums">
              {formatCount(discovery?.searchesCompleted ?? 0)}/
              {formatCount(discovery?.searchesTotal ?? 0)} searches
            </span>
            <StatusText
              tone={discovery?.newMailCatchupPending ? "warning" : "muted"}
            >
              {discovery?.newMailCatchupPending === null ||
              discovery === undefined
                ? "New-mail catch-up unknown"
                : discovery.newMailCatchupPending
                  ? "New mail catching up"
                  : "New mail caught up"}
            </StatusText>
            <span className="text-muted-foreground">
              Automatic import{" "}
              {mailbox.enabled
                ? "on"
                : mailbox.resumeEnabled !== null
                  ? "paused"
                  : "off"}
            </span>
            {discovery?.runId ? (
              <EntityRefLink
                entity="run"
                id={discovery.runId}
                name={mailCoverageLabel(discovery.runStatus ?? "running")}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

type Selection =
  | { kind: "row"; key: string; address?: string }
  | { kind: "senders" | "merchants"; mailboxId: string };

const rowHelper = createCubbyColumnHelper<MailCoverageRow>();
const coverageRowId = (row: MailCoverageRow) => row.key;
const stateRank = new Map(
  mailCoverageState.options.map((state, index) => [state, index]),
);

/** The account's own label, without the Vendor name it repeats. */
const accountLabel = (row: MailCoverageRow) =>
  row.vendorAccountName?.startsWith(`${row.vendorName} · `)
    ? row.vendorAccountName.slice(row.vendorName.length + 3)
    : (row.vendorAccountName ?? "Account");

const needsAttribution = (
  row: MailCoverage["senderCoverage"][number],
): boolean =>
  row.attribution.state === "unmapped" || row.attribution.state === "disputed";

function StateCell({ row }: { row: MailCoverageRow }) {
  return (
    <span
      className="flex min-w-0 items-center gap-1.5"
      title={row.searchGap?.problem}
    >
      <StateGlyph state={row.state} />
      <span className="shrink-0">
        {mailCoverageStatePresentation[row.state].label}
      </span>
      {row.searchGap ? (
        <span className="truncate text-muted-foreground">
          · {row.searchGap.problem}
        </span>
      ) : null}
    </span>
  );
}

const searchGapFix = {
  attribute_sender:
    "Attribute its order sender to it under Unattributed senders, or add its own website.",
  add_identity: "Add its own website or an order sender to the Vendor.",
  add_sender: "Add a verified order sender to the Vendor.",
} satisfies Record<NonNullable<MailCoverageRow["searchGap"]>["fix"], string>;

function CellInspector({
  row,
  mailbox,
  coverage,
  address,
  onAddress,
  onOpenSenders,
  onSaved,
  draft,
  onDraftChange,
}: {
  row: MailCoverageRow;
  mailbox: MailCoverage["mailboxes"][number];
  coverage: MailCoverage;
  address?: string;
  onAddress: (address: string) => void;
  onOpenSenders: () => void;
  onSaved: () => void;
  draft: ReturnType<typeof initialControlledMailDraft>;
  onDraftChange: (draft: ReturnType<typeof initialControlledMailDraft>) => void;
}) {
  if (address)
    return (
      <SenderAttributionDetails
        vendors={coverageVendors(coverage)}
        key={address}
        attribution={
          coverage.senderAttributions.find(
            (entry) => entry.sender === address,
          ) ??
          senderAttributionSchema.parse({
            sender: address,
            state: "unmapped",
            origin: null,
            vendorId: null,
            vendors: [],
            evidenceCount: 0,
            evidence: [],
          })
        }
        onSaved={onSaved}
      />
    );
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <StateGlyph state={row.state} />
        <span>{mailCoverageStatePresentation[row.state].label}</span>
        <QueueCell row={row} />
      </div>
      {row.searchGap ? (
        <section className="space-y-2 text-sm" aria-label="Why it can't search">
          <p>{row.searchGap.problem}.</p>
          <p className="text-muted-foreground">
            {searchGapFix[row.searchGap.fix]}
          </p>
          {row.searchGap.fix === "attribute_sender" ? (
            <Button variant="outline" size="sm" onClick={onOpenSenders}>
              Open Unattributed senders
            </Button>
          ) : (
            <p className="flex flex-wrap items-center gap-1">
              Edit{" "}
              <EntityRefLink
                entity="vendor"
                id={row.vendorId}
                name={row.vendorName}
              />
            </p>
          )}
        </section>
      ) : null}
      <CoverageDetails
        label="Mail and orders"
        open
        facts={[
          [
            "Account",
            row.vendorAccountId ? (
              <EntityRefLink
                key="account"
                entity="vendorAccount"
                id={row.vendorAccountId}
                name={accountLabel(row)}
              />
            ) : (
              "None"
            ),
          ],
          [
            "Known Emails",
            <CoverageCountLink key="known" row={row} stage="known">
              {formatCount(row.scanned)}
            </CoverageCountLink>,
          ],
          [
            "Classified",
            <CoverageCountLink key="classified" row={row} stage="classified">
              {formatCount(row.classified)}
            </CoverageCountLink>,
          ],
          [
            "Content saved",
            <CoverageCountLink key="retained" row={row} stage="retained">
              {formatCount(row.retained)}
            </CoverageCountLink>,
          ],
          [
            "Linked Emails",
            <CoverageCountLink key="linked" row={row} stage="linked">
              {formatCount(row.linkedEmails)}
            </CoverageCountLink>,
          ],
          ["Order Emails with no order", formatCount(row.unlinkedOrderEmails)],
          [
            "Orders",
            row.linkedPurchaseIds.length ? (
              <span key="orders" className="flex flex-wrap gap-x-2">
                {row.linkedPurchaseIds.map((id) => (
                  <EntityRefLink key={id} entity="purchase" id={id} />
                ))}
              </span>
            ) : (
              "None linked"
            ),
          ],
          [
            "Charges without an order",
            row.unallocatedCharges.count
              ? `${countLabel(row.unallocatedCharges.count, "charge", { formatted: true })} · ${formatChargeCurrency(row.unallocatedCharges.amount)}`
              : "None",
          ],
          [
            "Last searched",
            row.lastSearchedAt ? (
              <DateDisplay key="searched" timestamp={row.lastSearchedAt} />
            ) : (
              "Not recorded"
            ),
          ],
        ]}
      />
      <section className="space-y-2" aria-label="Searches">
        <h3 className="text-sm font-semibold">
          Searches{" "}
          <span className="font-mono text-muted-foreground tabular-nums">
            {formatCount(row.searchesCompleted)}/
            {formatCount(row.searchesTotal)}
          </span>
        </h3>
        {row.searches.length ? (
          <ul className="space-y-2 text-xs">
            {row.searches.map((search) => (
              <li
                key={search.query}
                className="flex flex-wrap items-center gap-2"
              >
                <code className="break-all">{search.query}</code>
                <Badge
                  variant={
                    search.state === "complete"
                      ? "positive"
                      : search.state === "in_progress"
                        ? "warning"
                        : "secondary"
                  }
                >
                  {mailCoverageLabel(search.state)}
                </Badge>
                {search.queuePosition !== null ? (
                  <span>Queue #{formatCount(search.queuePosition)}</span>
                ) : null}
                {search.completedAt ? (
                  <DateDisplay timestamp={search.completedAt} />
                ) : null}
                {search.runId ? (
                  <EntityRefLink entity="run" id={search.runId} />
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <StatusText>
            No search until the Vendor has its own website or order sender.
          </StatusText>
        )}
        <p className="text-xs break-words">
          Domains: {row.domains.join(", ") || "None"}
        </p>
        <div className="flex flex-wrap gap-1">
          {row.senderAddresses.map((entry) => (
            <Button
              key={entry}
              size="sm"
              variant="outline"
              onClick={() => onAddress(entry)}
            >
              {entry}
            </Button>
          ))}
        </div>
      </section>
      <ControlledMailImport
        key={row.key}
        row={row}
        mailbox={mailbox}
        draft={draft}
        onDraftChange={onDraftChange}
      />
    </>
  );
}

function SendersInspector({
  coverage,
  mailboxId,
  mailboxName,
}: {
  coverage: MailCoverage;
  mailboxId: string;
  mailboxName: (id: string) => string;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const senders = coverage.senderCoverage.filter(
    (row) => row.mailboxId === mailboxId && needsAttribution(row),
  );
  const emails = coverage.unresolvedEmails.filter(
    (row) => row.mailboxId === mailboxId,
  );
  const total =
    coverage.discovery.find((row) => row.mailboxId === mailboxId)
      ?.sellerUnresolved ?? 0;
  const sender = senders.find((row) => row.sender === selected);
  if (sender)
    return (
      <div className="space-y-3">
        <Button variant="ghost" size="sm" onClick={() => setSelected(null)}>
          All senders
        </Button>
        <SenderCoverageDetails
          vendors={coverageVendors(coverage)}
          key={sender.sender}
          sender={sender}
          mailboxName={mailboxName}
          onSaved={() => setSelected(null)}
        />
      </div>
    );
  return (
    <div className="space-y-4">
      <section className="space-y-2" aria-label="Senders needing attribution">
        <h3 className="text-sm font-semibold">
          Senders needing attribution{" "}
          <span className="font-mono text-muted-foreground tabular-nums">
            {formatCount(senders.length)}
          </span>
        </h3>
        {senders.length ? (
          <ul className="space-y-1 text-xs">
            {senders.map((row) => (
              <li
                key={row.sender}
                className="flex flex-wrap items-center gap-2"
              >
                <Button
                  variant="link"
                  size="sm"
                  className="px-0"
                  onClick={() => setSelected(row.sender)}
                >
                  {row.sender}
                </Button>
                <Badge variant="outline">
                  {mailCoverageLabel(row.attribution.state)}
                </Badge>
                <span className="font-mono text-muted-foreground tabular-nums">
                  {countLabel(row.sellerUnresolved, "Email", {
                    formatted: true,
                  })}{" "}
                  unresolved
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <StatusText>No sender in this mailbox needs attribution.</StatusText>
        )}
      </section>
      <section className="space-y-2" aria-label="Emails with no seller">
        <h3 className="text-sm font-semibold">
          Emails with no seller{" "}
          <span className="font-mono text-muted-foreground tabular-nums">
            {formatCount(total)}
          </span>
        </h3>
        <Description size="xs">
          Showing the latest {formatCount(emails.length)} of{" "}
          {formatCount(total)}.
        </Description>
        <ul className="space-y-1 text-xs">
          {emails.map((row) => (
            <li key={row.id} className="flex flex-wrap items-center gap-2">
              <EntityRefLink
                entity="email"
                id={row.id}
                name={row.subject?.trim() || row.sender || undefined}
              />
              <span className="text-muted-foreground">{row.sender}</span>
              {row.receivedAt ? (
                <DateDisplay timestamp={row.receivedAt} />
              ) : null}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function MerchantsInspector({
  coverage,
  mailboxId,
}: {
  coverage: MailCoverage;
  mailboxId: string;
}) {
  const merchants = coverage.unmatchedMerchants.filter(
    (row) => row.mailboxId === mailboxId,
  );
  return (
    <section className="space-y-2" aria-label="Charges with no Vendor">
      <Description size="xs">
        Purchase charges with no Purchase whose merchant matches no single
        Vendor. Add the merchant as a Vendor alias to count its charges on that
        Vendor.
      </Description>
      {merchants.length ? (
        <ul className="space-y-2 text-xs">
          {merchants.map((row) => (
            <li key={row.key} className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{row.merchant}</span>
                <span className="font-mono tabular-nums">
                  {countLabel(row.charges, "charge", { formatted: true })} ·{" "}
                  {formatChargeCurrency(row.amount)}
                </span>
                <Badge variant="outline">{mailCoverageLabel(row.state)}</Badge>
                {row.runId ? (
                  <EntityRefLink entity="run" id={row.runId} />
                ) : null}
              </div>
              {row.candidates.length ? (
                <p className="flex flex-wrap gap-x-2 text-muted-foreground">
                  Could be{" "}
                  {row.candidates.map((candidate) => (
                    <EntityRefLink
                      key={candidate.id}
                      entity="vendor"
                      id={candidate.id}
                      name={candidate.name}
                    />
                  ))}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <StatusText>Every charge here matches a Vendor.</StatusText>
      )}
    </section>
  );
}

function CoverageSummary({
  coverage,
  rows,
  mailboxes,
  onOpen,
  onView,
}: {
  coverage: MailCoverage;
  rows: readonly MailCoverageRow[];
  mailboxes: MailCoverage["mailboxes"];
  onOpen: (selection: Selection) => void;
  onView?: (view: MailCoverageView) => void;
}) {
  const shown = new Set(mailboxes.map((mailbox) => mailbox.mailboxId));
  const merchants = coverage.unmatchedMerchants.filter((entry) =>
    shown.has(entry.mailboxId),
  );
  const withVendor = rows.reduce(
    (total, row) => ({
      count: total.count + row.unallocatedCharges.count,
      cents: total.cents + Math.round(row.unallocatedCharges.amount * 100),
    }),
    { count: 0, cents: 0 },
  );
  const withoutVendor = merchants.reduce(
    (total, entry) => ({
      count: total.count + entry.charges,
      cents: total.cents + Math.round(entry.amount * 100),
    }),
    { count: 0, cents: 0 },
  );
  const charges = withVendor.count + withoutVendor.count;
  return (
    <div className="space-y-2">
      <p className="text-sm">
        {charges ? (
          <>
            <span className="font-mono font-semibold tabular-nums">
              {formatCurrency(
                (withVendor.cents + withoutVendor.cents) / 100,
                2,
                {
                  fixedCents: true,
                },
              )}
            </span>{" "}
            in {countLabel(charges, "charge", { formatted: true })} has no
            order.
          </>
        ) : (
          <StatusText tone="muted">Every charge has an order.</StatusText>
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        {onView && withVendor.count ? (
          <Button variant="outline" size="sm" onClick={() => onView("charges")}>
            Charges with a Vendor
            <StatusText tone="warning" className="font-mono tabular-nums">
              {countLabel(withVendor.count, "charge", { formatted: true })} ·{" "}
              {formatCurrency(withVendor.cents / 100, 2, { fixedCents: true })}
            </StatusText>
          </Button>
        ) : null}
        {mailboxes.flatMap((mailbox) => {
          const prefix = mailboxes.length > 1 ? `${mailbox.label} · ` : "";
          const emails =
            coverage.discovery.find(
              (entry) => entry.mailboxId === mailbox.mailboxId,
            )?.sellerUnresolved ?? 0;
          const senders = coverage.senderCoverage.filter(
            (entry) =>
              entry.mailboxId === mailbox.mailboxId && needsAttribution(entry),
          ).length;
          const own = merchants.filter(
            (entry) => entry.mailboxId === mailbox.mailboxId,
          );
          const ownCharges = own.reduce(
            (total, entry) => total + entry.charges,
            0,
          );
          return [
            <Button
              key={`merchants/${mailbox.mailboxId}`}
              variant="outline"
              size="sm"
              onClick={() =>
                onOpen({ kind: "merchants", mailboxId: mailbox.mailboxId })
              }
            >
              {prefix}Charges with no Vendor
              <StatusText
                tone={ownCharges ? "warning" : "muted"}
                className="font-mono tabular-nums"
              >
                {countLabel(ownCharges, "charge", { formatted: true })} ·{" "}
                {countLabel(own.length, "merchant", { formatted: true })}
              </StatusText>
            </Button>,
            <Button
              key={`senders/${mailbox.mailboxId}`}
              variant="outline"
              size="sm"
              onClick={() =>
                onOpen({ kind: "senders", mailboxId: mailbox.mailboxId })
              }
            >
              {prefix}Unattributed senders
              <StatusText
                tone={emails || senders ? "warning" : "muted"}
                className="font-mono tabular-nums"
              >
                {countLabel(emails, "Email", { formatted: true })} ·{" "}
                {countLabel(senders, "sender", { formatted: true })}
              </StatusText>
            </Button>,
          ];
        })}
      </div>
    </div>
  );
}

function CoverageTable({
  coverage,
  vendorId,
  mailboxId,
  accountId,
  view = "all",
  onViewChange,
}: {
  coverage: MailCoverage;
  vendorId?: string;
  mailboxId?: string;
  accountId?: string;
  view?: MailCoverageView;
  onViewChange?: (view: MailCoverageView) => void;
}) {
  const [selection, setSelection] = useState<Selection | null>(null);
  // Responsive inspectors move between containers; the selection owner retains its draft.
  const [draft, setDraft] = useState(initialControlledMailDraft);
  const mailboxes = useMemo(
    () =>
      coverage.mailboxes.filter(
        (mailbox) => !mailboxId || mailbox.mailboxId === mailboxId,
      ),
    [coverage.mailboxes, mailboxId],
  );
  const mailboxName = useCallback(
    (id: string) =>
      coverage.mailboxes.find((mailbox) => mailbox.mailboxId === id)?.label ??
      "Mailbox",
    [coverage.mailboxes],
  );
  const contextRows = useMemo(
    () =>
      coverage.rows.filter(
        (row) =>
          (!vendorId || row.vendorId === vendorId) &&
          (!accountId || row.vendorAccountId === accountId) &&
          (!mailboxId || row.mailboxId === mailboxId),
      ),
    [coverage.rows, vendorId, mailboxId, accountId],
  );
  // Column sorting overrides this order; unsorted, the gaps come first.
  const rows = useMemo(
    () => contextRows.filter((row) => inView(row, view)).sort(byUrgency),
    [contextRows, view],
  );
  const open = useCallback(
    (next: Selection) => {
      if (
        next.kind !== "row" ||
        selection?.kind !== "row" ||
        selection.key !== next.key
      )
        setDraft(initialControlledMailDraft());
      setSelection(next);
    },
    [selection],
  );
  const search = useMemo(
    () => ({
      text: (row: MailCoverageRow) =>
        [
          row.vendorName,
          row.vendorAccountName,
          mailboxName(row.mailboxId),
          mailCoverageStatePresentation[row.state].label,
          ...row.searchTerms,
        ].join(" "),
      placeholder: "Search Vendors, accounts, senders or domains",
    }),
    [mailboxName],
  );
  const multipleMailboxes = mailboxes.length > 1;
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<MailCoverageRow>((add) => {
        add(
          rowHelper.accessor("vendorName", {
            id: "vendor",
            header: "Vendor",
            size: 220,
            meta: attachCubbyColumnMeta<MailCoverageRow>({}),
            cell: ({ row: { original: row } }) => (
              <EntityRefLink
                entity="vendor"
                id={row.vendorId}
                name={row.vendorName}
              />
            ),
          }),
        );
        add(
          rowHelper.accessor((row) => stateRank.get(row.state) ?? 0, {
            id: "state",
            header: "State",
            size: 280,
            meta: attachCubbyColumnMeta<MailCoverageRow>({}),
            cell: ({ row }) => <StateCell row={row.original} />,
          }),
        );
        add(
          rowHelper.accessor("linkedPurchases", {
            id: "orders",
            header: "Orders",
            size: 80,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MailCoverageRow>({
              numeric: true,
            }),
            cell: ({ row: { original: row } }) =>
              row.linkedPurchases ? (
                countLabel(row.linkedPurchases, "order", { formatted: true })
              ) : (
                <StatusText tone="muted">—</StatusText>
              ),
          }),
        );
        add(
          rowHelper.accessor("unlinkedOrderEmails", {
            id: "orderMail",
            header: "Order mail, no order",
            size: 160,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MailCoverageRow>({
              numeric: true,
            }),
            cell: ({ row: { original: row } }) =>
              row.unlinkedOrderEmails ? (
                <CoverageCountLink row={row} stage="retained">
                  <StatusText tone="warning">
                    {countLabel(row.unlinkedOrderEmails, "Email", {
                      formatted: true,
                    })}
                  </StatusText>
                </CoverageCountLink>
              ) : (
                <StatusText tone="muted">—</StatusText>
              ),
          }),
        );
        add(
          rowHelper.accessor((row) => row.unallocatedCharges.amount, {
            id: "charges",
            header: "Charges, no order",
            size: 160,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MailCoverageRow>({
              numeric: true,
            }),
            cell: ({ row: { original: row } }) =>
              row.unallocatedCharges.count ? (
                <StatusText tone="warning" className="whitespace-nowrap">
                  {formatChargeCurrency(row.unallocatedCharges.amount)} ·{" "}
                  {formatCount(row.unallocatedCharges.count)}
                </StatusText>
              ) : (
                <StatusText tone="muted">—</StatusText>
              ),
          }),
        );
        add(
          rowHelper.accessor((row) => row.lastSearchedAt ?? "", {
            id: "search",
            header: "Search",
            size: 200,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MailCoverageRow>({}),
            cell: ({ row }) => <SearchCell row={row.original} />,
          }),
        );
        if (multipleMailboxes)
          add(
            rowHelper.accessor((row) => mailboxName(row.mailboxId), {
              id: "mailbox",
              header: "Mailbox",
              size: 160,
              meta: attachCubbyColumnMeta<MailCoverageRow>({}),
            }),
          );
      }),
    [mailboxName, multipleMailboxes],
  );
  const table = useLocalTable({
    rows,
    columns,
    getRowId: coverageRowId,
    search,
    rowContentVersion: rows,
  });
  const leads = coverage.orderCoverageLeads.filter(
    (lead) =>
      (!vendorId || vendorId === lead.vendorId) &&
      (!mailboxId ||
        mailboxes.some((mailbox) => mailbox.memberId === lead.memberId)) &&
      (!accountId ||
        contextRows.some(
          (row) =>
            row.vendorId === lead.vendorId && row.memberId === lead.memberId,
        )),
  );
  const close = () => setSelection(null);
  const selectedRow =
    selection?.kind === "row"
      ? coverage.rows.find((row) => row.key === selection.key)
      : undefined;
  const selectedMailbox = coverage.mailboxes.find(
    (mailbox) =>
      mailbox.mailboxId ===
      (selection?.kind === "row"
        ? selectedRow?.mailboxId
        : selection?.mailboxId),
  );
  const title =
    selection?.kind === "senders"
      ? "Unattributed senders"
      : selection?.kind === "merchants"
        ? "Charges with no Vendor"
        : ((selection?.kind === "row" ? selection.address : undefined) ??
          selectedRow?.vendorName ??
          "Mail coverage");
  return (
    <Tabs
      value={view}
      onValueChange={(value) => {
        const next = coverageViews.find(([key]) => key === value)?.[0];
        if (next) onViewChange?.(next);
      }}
    >
      {vendorId || mailboxId || accountId ? (
        <Description size="xs">
          Showing linked record context.{" "}
          <Link
            to="/system/sources"
            search={{ view: "mail" }}
            className="underline"
          >
            Show all Vendors and mailboxes
          </Link>
        </Description>
      ) : null}
      {!vendorId && !accountId ? (
        <CoverageSummary
          coverage={coverage}
          rows={contextRows}
          mailboxes={mailboxes}
          onOpen={open}
          onView={onViewChange}
        />
      ) : null}
      {view === "all" && leads.length > 0 ? (
        <section aria-label="Unlinked Shop email orders" className="space-y-2">
          <h2 className="font-medium">Shop email orders without a Purchase</h2>
          <RecordList>
            {leads.map((lead) => {
              const matches = contextRows.filter(
                (row) =>
                  row.vendorId === lead.vendorId &&
                  row.memberId === lead.memberId,
              );
              const member = coverage.mailboxes.find(
                (mailbox) => mailbox.memberId === lead.memberId,
              );
              return (
                <RecordRow
                  key={lead.shopOrderId}
                  primary={
                    <EntityRefLink
                      entity="shopOrder"
                      id={lead.shopOrderId}
                      name={lead.orderRef}
                    />
                  }
                  secondary={
                    <span>
                      {[
                        lead.vendorName,
                        lead.vendorDomain,
                        lead.placedDate,
                        member?.memberName ?? lead.memberId,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  }
                  actions={matches
                    .filter(
                      (row, i) =>
                        matches.findIndex(
                          (other) => other.mailboxId === row.mailboxId,
                        ) === i,
                    )
                    .map((row) => (
                      <Button
                        key={row.key}
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          open({ kind: "row", key: row.key });
                          if (lead.placedDate)
                            setDraft({
                              ...initialControlledMailDraft(),
                              from: shiftPlainDate(lead.placedDate, -2),
                              to: shiftPlainDate(lead.placedDate, 2),
                            });
                        }}
                      >
                        Search {mailboxName(row.mailboxId)}
                      </Button>
                    ))}
                />
              );
            })}
          </RecordList>
        </section>
      ) : null}
      {onViewChange ? (
        <TabsList className="h-auto flex-wrap" aria-label="Mail coverage views">
          {coverageViews.map(([key, label]) => (
            <TabsTrigger key={key} value={key}>
              {label}{" "}
              <span className="font-mono text-muted-foreground tabular-nums">
                {formatCount(
                  contextRows.filter((row) => inView(row, key)).length,
                )}
              </span>
            </TabsTrigger>
          ))}
        </TabsList>
      ) : null}
      <TabsContent value={view} keepMounted>
        <RTable
          table={table}
          ariaLabel="Mail coverage by Vendor and mailbox"
          embedded
          withoutImages="Coverage rows use canonical Vendor links."
          currentRowId={selection?.kind === "row" ? selection.key : undefined}
          onRowClick={(row) => open({ kind: "row", key: row.original.key })}
          inspector={{
            title,
            onClose: close,
            content:
              selection && selectedMailbox ? (
                <SidePanel
                  label="Mail coverage inspector"
                  title={title}
                  eyebrow={selectedMailbox.label}
                  onClose={close}
                  closeLabel="Close inspector"
                >
                  <div className="space-y-4 p-4">
                    {selection.kind === "senders" ? (
                      <SendersInspector
                        key={selection.mailboxId}
                        coverage={coverage}
                        mailboxId={selection.mailboxId}
                        mailboxName={mailboxName}
                      />
                    ) : selection.kind === "merchants" ? (
                      <MerchantsInspector
                        coverage={coverage}
                        mailboxId={selection.mailboxId}
                      />
                    ) : selectedRow && selection.kind === "row" ? (
                      <CellInspector
                        row={selectedRow}
                        mailbox={selectedMailbox}
                        coverage={coverage}
                        address={selection.address}
                        onAddress={(address) =>
                          setSelection({ ...selection, address })
                        }
                        onOpenSenders={() =>
                          open({
                            kind: "senders",
                            mailboxId: selectedRow.mailboxId,
                          })
                        }
                        onSaved={close}
                        draft={draft}
                        onDraftChange={setDraft}
                      />
                    ) : null}
                  </div>
                </SidePanel>
              ) : null,
          }}
          emptyState={
            <EmptyState size="inline" description={viewEmptyState[view]}>
              {view === "all" ? "No coverage rows" : "Nothing needs you here"}
            </EmptyState>
          }
        />
      </TabsContent>
    </Tabs>
  );
}

type MailCoveragePageProps = {
  vendorId?: string;
  mailboxId?: string;
  accountId?: string;
  view?: MailCoverageView;
  onViewChange?: (view: MailCoverageView) => void;
};

export function MailCoveragePage(props: MailCoveragePageProps) {
  return (
    <QuerySection title="Order coverage" fallback={<MailCoveragePlaceholder />}>
      <MailCoverageContent {...props} />
    </QuerySection>
  );
}

/** Mailbox health above the coverage ledger, as static boxes. */
function MailCoveragePlaceholder() {
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2 text-xs">
        <Skeleton className="h-4 w-72 max-w-full" />
        <Skeleton className="h-4 w-48" />
      </div>
      <ListLoadingSkeleton label="Loading Mail coverage…" />
    </div>
  );
}

function MailCoverageContent({
  vendorId,
  mailboxId,
  accountId,
  view = "all",
  onViewChange,
}: MailCoveragePageProps) {
  const query = useSuspenseQuery({
    ...purchaseImport.mailCoverage.queryOptions({}),
    refetchInterval: (current) =>
      mailCoverageRefetchInterval(current.state.data),
  });
  const hydrated = useHydrated();
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2 text-xs">
        <MailboxHealth coverage={query.data} mailboxId={mailboxId} />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            {query.isFetching ? "Refreshing…" : "Refresh coverage"}
          </Button>
          {/* The cache stamps streamed data when the browser receives it, so
              the server's stamp cannot match the first client render. */}
          {hydrated ? (
            <span className="text-muted-foreground">
              Updated{" "}
              <DateDisplay
                timestamp={new Date(query.dataUpdatedAt).toISOString()}
              />
            </span>
          ) : null}
        </div>
      </div>
      {query.error ? (
        <div className="space-y-2">
          <ErrorDisplay error={query.error} />
          <Button
            variant="outline"
            size="sm"
            onClick={() => void query.refetch()}
          >
            Retry coverage
          </Button>
        </div>
      ) : null}
      <Description size="xs">
        Counts cover mail Cubby holds, not Gmail totals. Order mail is Email
        Cubby kept as an order; a finished search records what it scanned, not
        that every order was imported.
      </Description>
      <CoverageTable
        coverage={query.data}
        vendorId={vendorId}
        mailboxId={mailboxId}
        accountId={accountId}
        view={view}
        onViewChange={onViewChange}
      />
    </div>
  );
}
