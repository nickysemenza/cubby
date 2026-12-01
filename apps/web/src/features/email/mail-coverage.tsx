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
import { ACTIVE_RUN_STATUSES } from "@cubby/shared/client-constants";
import { countLabel } from "@cubby/shared/pluralize";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useCallback, useId, useMemo, useState, type ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import RTable from "~/entity/table/table";
import { SenderAttributionDetails } from "~/features/email/sender-attribution";
import { useRunPolling } from "~/features/run/run-polling";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { householdLocalDate } from "~/lib/household-date";
import { formatExactCurrency } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-table/table-meta";
import { useLocalTable } from "~/ui/data-table/use-local-table";
import { DatePickerInput } from "~/ui/dates/date-picker-input";
import { DateRangeShortcuts } from "~/ui/dates/date-range-shortcuts";
import { EmptyState } from "~/ui/feedback/empty-state";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { useHydratedLoading } from "~/ui/hooks/use-hydrated";
import { Disclosure } from "~/ui/layout/disclosure";
import { SidePanel } from "~/ui/overlays/side-panel";
import { Button } from "~/ui/primitives/button";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "~/ui/primitives/tabs";
import { Badge } from "~/ui/reui/badge";
import { Description } from "~/ui/text/description";
import { StatusText } from "~/ui/text/status-text";
import { DateDisplay } from "~/ui/values/date-display";

const activeRunStatuses = new Set<string>(ACTIVE_RUN_STATUSES);
/** Controlled work follows the member's Run; automatic discovery follows its windows. */
const mailCoverageRefetchInterval = (
  coverage: MailCoverage | undefined,
  routinePollInterval: (interval: number) => number | false,
) => {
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
    ? routinePollInterval(30_000)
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
      <dl className="space-y-1 pt-2 text-xs">
        {facts.map(([name, value]) => (
          <div key={name} className="flex flex-wrap gap-x-2">
            <dt className="font-medium">{name}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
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
          ["Local Emails", sender.scanned],
          ["Classified", sender.classified],
          ["Content saved", sender.retained],
          ["Related", sender.related],
          ["Imported Emails", sender.imported],
          ["Linked Emails", sender.linkedEmails],
          ["Purchases", sender.linkedPurchases],
          ["Seller unresolved", sender.sellerUnresolved],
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
  ["all", "All coverage"],
  ["activity", "Running & queued"],
  ["never_searched", "Never searched"],
  ["incomplete", "Incomplete"],
  ["attention", "Needs attention"],
] satisfies [MailCoverageView, string][];
const inView = (row: MailCoverageRow, view: MailCoverageView) => {
  switch (view) {
    case "all":
      return true;
    case "activity":
      return row.queue.state === "running" || row.queue.state === "queued";
    case "never_searched":
      return row.state === "not_started";
    case "incomplete":
      return row.searchesTotal > row.searchesCompleted;
    case "attention":
      return (
        row.state === "no_search_identity" ||
        row.queue.state === "paused" ||
        (row.controlledRun !== null &&
          (row.controlledRun.imports.failed > 0 ||
            row.controlledRun.imports.needsReview > 0 ||
            ["failed", "dispatch_failed", "paused_auth"].includes(
              row.controlledRun.status,
            )))
      );
  }
};
function QueueCell({ row }: { row: MailCoverageRow }) {
  const label =
    row.queue.state === "running"
      ? "Running now"
      : row.queue.state === "queued"
        ? `Next · #${row.queue.position ?? 1}`
        : row.queue.state === "paused"
          ? "Paused"
          : "—";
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
        {label}
      </StatusText>
      {row.queue.runId ? (
        <EntityRefLink entity="run" id={row.queue.runId} />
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
            ? `${countLabel(controlled.imports.running, "import")} active`
            : null,
          controlled.imports.paused
            ? `${countLabel(controlled.imports.paused, "import")} paused`
            : null,
          controlled.imports.needsReview
            ? `${countLabel(controlled.imports.needsReview, "import")} need review`
            : null,
          controlled.imports.failed
            ? `${countLabel(controlled.imports.failed, "import")} failed`
            : null,
          controlled.imports.completed
            ? `${countLabel(controlled.imports.completed, "import")} completed`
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
    ...run.mailMatchPreview.queryOptions({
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
    mutationFn: () => run.controlledMailImport.mutationOptions(),
    error: "Couldn't start controlled import",
  });
  const resume = useActionMutation({
    mutationFn: () => run.resumeControlledMailImport.mutationOptions(),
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
                  : `${preview.data.approximate ? "About " : ""}${countLabel(preview.data.matchedMessages, "matching message")}`}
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

const glyphTone = {
  done: "text-positive",
  working: "text-running",
  waiting: "text-queued",
  needs_you: "text-primary",
} as const;

/** The declared glyph for a search state; its shape alone tells states apart. */
function StateGlyph({ state }: { state: MailCoverageState }) {
  const { glyph, role } = mailCoverageStatePresentation[state];
  return (
    <svg
      viewBox="0 0 10 10"
      aria-hidden
      className={cn("size-2.5 shrink-0", glyphTone[role])}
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
const orderGap = (row: MailCoverageRow) =>
  row.state === "matches_found" && row.linkedPurchases === 0;

function CoverageLegend() {
  return (
    <div className="space-y-1">
      <ul
        className="flex flex-wrap gap-x-4 gap-y-1 text-xs"
        aria-label="Search states"
      >
        {mailCoverageState.options.map((state) => (
          <li key={state} className="flex items-center gap-1.5">
            <StateGlyph state={state} />
            {mailCoverageStatePresentation[state].label}
          </li>
        ))}
      </ul>
      <Description size="xs">
        Counts cover mail Cubby holds, not Gmail totals. A finished search
        records what it scanned, not that every order was imported. Charges are
        purchase charges with no Purchase, matched to a Vendor by merchant name
        or alias.
      </Description>
    </div>
  );
}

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
              {discovery?.searchesCompleted ?? 0}/
              {discovery?.searchesTotal ?? 0} searches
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

type GridRow =
  | {
      kind: "vendor";
      key: string;
      vendorId: string;
      vendorName: string;
      /** Mailboxes whose coverage sits on an account row below. */
      onAccount: ReadonlySet<string>;
      cells: ReadonlyMap<string, MailCoverageRow>;
    }
  | {
      kind: "account";
      key: string;
      vendorId: string;
      vendorName: string;
      accountId: string;
      accountName: string | null;
      cells: ReadonlyMap<string, MailCoverageRow>;
    }
  | { kind: "senders"; key: "senders" }
  | { kind: "merchants"; key: "merchants" };

type Selection =
  | { kind: "cell"; rowKey: string; coverageKey: string; address?: string }
  | { kind: "senders" | "merchants"; rowKey: string; mailboxId: string };

const gridHelper = createCubbyColumnHelper<GridRow>();
const gridRowId = (row: GridRow) => row.key;

/** One row per Vendor, then one per Vendor Account; each coverage row appears once. */
function gridRows(rows: readonly MailCoverageRow[]): GridRow[] {
  const byVendor = new Map<string, MailCoverageRow[]>();
  for (const row of rows) {
    const group = byVendor.get(row.vendorId) ?? [];
    group.push(row);
    byVendor.set(row.vendorId, group);
  }
  return [...byVendor].flatMap(([vendorId, group]) => {
    const first = group[0]!;
    const accounts = new Map<string, MailCoverageRow[]>();
    for (const row of group)
      if (row.vendorAccountId) {
        const list = accounts.get(row.vendorAccountId) ?? [];
        list.push(row);
        accounts.set(row.vendorAccountId, list);
      }
    return [
      {
        kind: "vendor" as const,
        key: `vendor/${vendorId}`,
        vendorId,
        vendorName: first.vendorName,
        onAccount: new Set(
          group
            .filter((row) => row.vendorAccountId)
            .map((row) => row.mailboxId),
        ),
        cells: new Map(
          group
            .filter((row) => !row.vendorAccountId)
            .map((row) => [row.mailboxId, row]),
        ),
      },
      ...[...accounts].map(([accountId, list]) => ({
        kind: "account" as const,
        key: `account/${accountId}`,
        vendorId,
        vendorName: first.vendorName,
        accountId,
        accountName: list[0]!.vendorAccountName,
        cells: new Map(list.map((row) => [row.mailboxId, row])),
      })),
    ];
  });
}

const needsAttribution = (
  row: MailCoverage["senderCoverage"][number],
): boolean =>
  row.attribution.state !== "shared" && row.attribution.state !== "verified";

function CoverageCell({
  row,
  onOpen,
}: {
  row: MailCoverageRow;
  onOpen: () => void;
}) {
  const gap = orderGap(row);
  return (
    <Button
      variant="ghost"
      size="sm"
      className="h-auto justify-start gap-1.5 px-1 whitespace-nowrap"
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
    >
      <StateGlyph state={row.state} />
      <StatusText tone={gap ? "warning" : null}>
        {gap
          ? "Mail found, no order"
          : mailCoverageStatePresentation[row.state].label}
      </StatusText>
      <span className="font-mono text-muted-foreground tabular-nums">
        {countLabel(row.linkedPurchases, "order")}
      </span>
      {row.unallocatedCharges.count > 0 ? (
        <StatusText tone="warning" className="font-mono tabular-nums">
          {countLabel(row.unallocatedCharges.count, "charge")}, no order
        </StatusText>
      ) : null}
    </Button>
  );
}

function CellInspector({
  row,
  mailbox,
  coverage,
  address,
  onAddress,
  onSaved,
  draft,
  onDraftChange,
}: {
  row: MailCoverageRow;
  mailbox: MailCoverage["mailboxes"][number];
  coverage: MailCoverage;
  address?: string;
  onAddress: (address: string) => void;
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
      <CoverageDetails
        label="Mail and orders"
        open
        facts={[
          [
            "Known Emails",
            <CoverageCountLink key="known" row={row} stage="known">
              {row.scanned}
            </CoverageCountLink>,
          ],
          [
            "Classified",
            <CoverageCountLink key="classified" row={row} stage="classified">
              {row.classified}
            </CoverageCountLink>,
          ],
          [
            "Content saved",
            <CoverageCountLink key="retained" row={row} stage="retained">
              {row.retained}
            </CoverageCountLink>,
          ],
          [
            "Linked Emails",
            <CoverageCountLink key="linked" row={row} stage="linked">
              {row.linkedEmails}
            </CoverageCountLink>,
          ],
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
              ? `${countLabel(row.unallocatedCharges.count, "charge")} · ${formatExactCurrency(row.unallocatedCharges.amount)}`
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
            {row.searchesCompleted}/{row.searchesTotal}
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
                  <span>Queue #{search.queuePosition}</span>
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
            Add a website or verified sender to the Vendor to enable searches.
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
          <span className="font-mono text-muted-foreground">
            {senders.length}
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
                  {countLabel(row.sellerUnresolved, "Email")} unresolved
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
          <span className="font-mono text-muted-foreground">{total}</span>
        </h3>
        <Description size="xs">
          Showing the latest {emails.length} of {total}.
        </Description>
        <ul className="space-y-1 text-xs">
          {emails.map((row) => (
            <li key={row.id} className="flex flex-wrap items-center gap-2">
              <EntityRefLink
                entity="email"
                id={row.id}
                name={row.subject ?? "No subject"}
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
                  {countLabel(row.charges, "charge")} ·{" "}
                  {formatExactCurrency(row.amount)}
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

function CoverageGrid({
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
  const scoped = !!(vendorId || accountId);
  const rows = useMemo(() => {
    const visible = gridRows(contextRows.filter((row) => inView(row, view)));
    return scoped ||
      mailboxes.length === 0 ||
      (view !== "all" && view !== "attention")
      ? visible
      : [
          ...visible,
          { kind: "senders" as const, key: "senders" as const },
          { kind: "merchants" as const, key: "merchants" as const },
        ];
  }, [contextRows, view, scoped, mailboxes.length]);
  const open = useCallback(
    (next: Selection) => {
      if (
        next.kind !== "cell" ||
        selection?.kind !== "cell" ||
        selection.coverageKey !== next.coverageKey
      )
        setDraft(initialControlledMailDraft());
      setSelection(next);
    },
    [selection],
  );
  const search = useMemo(
    () => ({
      text: (row: GridRow) =>
        row.kind === "senders"
          ? "Unattributed senders"
          : row.kind === "merchants"
            ? "Charges with no Vendor"
            : [
                row.vendorName,
                row.kind === "account" ? row.accountName : null,
                ...[...row.cells.values()].flatMap((cell) => [
                  ...cell.searchTerms,
                  mailCoverageStatePresentation[cell.state].label,
                ]),
              ].join(" "),
      placeholder: "Search Vendors, accounts, senders or domains",
    }),
    [],
  );
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<GridRow>((add) => {
        add(
          gridHelper.display({
            id: "vendor",
            header: "Vendor",
            size: 220,
            enableSorting: false,
            meta: attachCubbyColumnMeta<GridRow>({
              mobile: { slot: "title", priority: 0, renderTitle: true },
            }),
            cell: ({ row }) => {
              const value = row.original;
              if (value.kind === "senders")
                return <span className="italic">Unattributed senders</span>;
              if (value.kind === "merchants")
                return <span className="italic">Charges with no Vendor</span>;
              if (value.kind === "account")
                return (
                  <span className="flex min-w-0 items-center gap-1 pl-4">
                    <span aria-hidden className="text-muted-foreground">
                      ↳
                    </span>
                    <EntityRefLink
                      entity="vendorAccount"
                      id={value.accountId}
                      name={value.accountName ?? "Vendor account"}
                    />
                  </span>
                );
              return (
                <EntityRefLink
                  entity="vendor"
                  id={value.vendorId}
                  name={value.vendorName}
                />
              );
            },
          }),
        );
        for (const [index, mailbox] of mailboxes.entries())
          add(
            gridHelper.display({
              id: `mailbox:${mailbox.mailboxId}`,
              header: mailbox.label,
              size: 300,
              enableSorting: false,
              meta: attachCubbyColumnMeta<GridRow>({
                prose: true,
                mobile: {
                  slot: "meta",
                  priority: index,
                  interactive: true,
                  showWhenEmpty: true,
                },
              }),
              cell: ({ row }) => {
                const value = row.original;
                if (value.kind === "senders") {
                  const count =
                    coverage.discovery.find(
                      (entry) => entry.mailboxId === mailbox.mailboxId,
                    )?.sellerUnresolved ?? 0;
                  const senders = coverage.senderCoverage.filter(
                    (entry) =>
                      entry.mailboxId === mailbox.mailboxId &&
                      needsAttribution(entry),
                  ).length;
                  return (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="px-1 font-mono tabular-nums"
                      onClick={(event) => {
                        event.stopPropagation();
                        open({
                          kind: "senders",
                          rowKey: value.key,
                          mailboxId: mailbox.mailboxId,
                        });
                      }}
                    >
                      <StatusText tone={count ? "warning" : "muted"}>
                        {countLabel(count, "Email")} ·{" "}
                        {countLabel(senders, "sender")}
                      </StatusText>
                    </Button>
                  );
                }
                if (value.kind === "merchants") {
                  const merchants = coverage.unmatchedMerchants.filter(
                    (entry) => entry.mailboxId === mailbox.mailboxId,
                  );
                  const charges = merchants.reduce(
                    (total, entry) => total + entry.charges,
                    0,
                  );
                  return (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="px-1 font-mono tabular-nums"
                      onClick={(event) => {
                        event.stopPropagation();
                        open({
                          kind: "merchants",
                          rowKey: value.key,
                          mailboxId: mailbox.mailboxId,
                        });
                      }}
                    >
                      <StatusText tone={charges ? "warning" : "muted"}>
                        {countLabel(charges, "charge")} ·{" "}
                        {countLabel(merchants.length, "merchant")}
                      </StatusText>
                    </Button>
                  );
                }
                const cell = value.cells.get(mailbox.mailboxId);
                if (cell)
                  return (
                    <CoverageCell
                      row={cell}
                      onOpen={() =>
                        open({
                          kind: "cell",
                          rowKey: value.key,
                          coverageKey: cell.key,
                        })
                      }
                    />
                  );
                return (
                  <span className="text-muted-foreground">
                    {value.kind === "vendor" &&
                    value.onAccount.has(mailbox.mailboxId)
                      ? "On account below"
                      : "—"}
                  </span>
                );
              },
            }),
          );
      }),
    [coverage, mailboxes, open],
  );
  const table = useLocalTable({
    rows,
    columns,
    getRowId: gridRowId,
    search,
    rowContentVersion: rows,
  });
  const close = () => setSelection(null);
  const selectedCell =
    selection?.kind === "cell"
      ? coverage.rows.find((row) => row.key === selection.coverageKey)
      : undefined;
  const selectedMailbox = coverage.mailboxes.find(
    (mailbox) =>
      mailbox.mailboxId ===
      (selection?.kind === "cell"
        ? selectedCell?.mailboxId
        : selection?.mailboxId),
  );
  const title =
    selection?.kind === "senders"
      ? "Unattributed senders"
      : selection?.kind === "merchants"
        ? "Charges with no Vendor"
        : ((selection?.kind === "cell" ? selection.address : undefined) ??
          selectedCell?.vendorName ??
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
          <Link to="/emails/coverage" search={{}} className="underline">
            Show all Vendors and mailboxes
          </Link>
        </Description>
      ) : null}
      {onViewChange ? (
        <TabsList className="h-auto flex-wrap" aria-label="Mail coverage views">
          {coverageViews.map(([key, label]) => (
            <TabsTrigger key={key} value={key}>
              {label}{" "}
              <span className="font-mono text-muted-foreground">
                {contextRows.filter((row) => inView(row, key)).length}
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
          currentRowId={selection?.rowKey}
          onRowClick={(row) => {
            const value = row.original;
            if (value.kind === "senders" || value.kind === "merchants") {
              const first = mailboxes[0];
              if (first)
                open({
                  kind: value.kind,
                  rowKey: value.key,
                  mailboxId: first.mailboxId,
                });
              return;
            }
            const cell = mailboxes
              .map((mailbox) => value.cells.get(mailbox.mailboxId))
              .find((entry) => entry !== undefined);
            if (cell)
              open({ kind: "cell", rowKey: value.key, coverageKey: cell.key });
          }}
          disableMobileDetailsHref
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
                    ) : selectedCell && selection?.kind === "cell" ? (
                      <CellInspector
                        row={selectedCell}
                        mailbox={selectedMailbox}
                        coverage={coverage}
                        address={selection.address}
                        onAddress={(address) =>
                          setSelection({ ...selection, address })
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
            <EmptyState
              size="inline"
              description="Connect Gmail in Settings, or clear filters to see all Vendors."
            >
              No coverage rows
            </EmptyState>
          }
        />
      </TabsContent>
    </Tabs>
  );
}

export function MailCoveragePage({
  vendorId,
  mailboxId,
  accountId,
  view = "all",
  onViewChange,
}: {
  vendorId?: string;
  mailboxId?: string;
  accountId?: string;
  view?: MailCoverageView;
  onViewChange?: (view: MailCoverageView) => void;
}) {
  const { routinePollInterval } = useRunPolling();
  const query = useQuery({
    ...run.mailCoverage.queryOptions({}),
    refetchInterval: (current) =>
      mailCoverageRefetchInterval(current.state.data, routinePollInterval),
  });
  const loading = useHydratedLoading(query.isPending);
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Button
          variant="ghost"
          size="sm"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          {query.isFetching ? "Refreshing…" : "Refresh coverage"}
        </Button>
        {query.dataUpdatedAt ? (
          <span className="text-muted-foreground">
            Updated{" "}
            <DateDisplay
              timestamp={new Date(query.dataUpdatedAt).toISOString()}
            />
          </span>
        ) : null}
      </div>
      {loading ? <StatusText>Loading Mail coverage…</StatusText> : null}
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
      {query.data ? (
        <>
          <MailboxHealth coverage={query.data} mailboxId={mailboxId} />
          <CoverageLegend />
          <CoverageGrid
            coverage={query.data}
            vendorId={vendorId}
            mailboxId={mailboxId}
            accountId={accountId}
            view={view}
            onViewChange={onViewChange}
          />
        </>
      ) : null}
    </div>
  );
}
