import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type {
  MailCoverageRow,
  MailCoverageState,
} from "@cubby/schemas/mail-coverage";
import {
  mailCoverageLabel,
  mailCoverageStatePresentation,
} from "@cubby/schemas/mail-coverage";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import {
  HouseholdTag,
  MemberCell,
  type MemberTarget,
} from "~/domains/ledger-party/ui/member-scope";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { STAGE_PRESENTATION } from "~/ui/domain/state-badge";
import { StatusText } from "~/ui/primitives/status-text";
import { LazyTooltip } from "~/ui/primitives/tooltip";

import { type MailCoverageMailbox, queueLabel } from "./types";

const activeRunStatuses = new Set<string>(ACTIVE_RUN_STATUSES);

/** Plain header label with a concise hover explanation when not self-evident. */
export function ColumnHeader({
  label,
  hint,
}: {
  label: string;
  hint?: string;
}) {
  if (!hint) return label;
  return (
    <LazyTooltip content={hint}>
      <span className="underline decoration-border decoration-dotted underline-offset-2">
        {label}
      </span>
    </LazyTooltip>
  );
}

/** The declared glyph for a search state; its shape alone tells states apart. */
export function StateGlyph({ state }: { state: MailCoverageState }) {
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

export function StateCell({ row }: { row: MailCoverageRow }) {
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

export function QueueCell({ row }: { row: MailCoverageRow }) {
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

/**
 * Search progress, active/controlled import runs, or mailbox import-off state
 * on one scannable line. Replaces the separate Runs tab.
 */
export function SearchStatusCell({
  row,
  mailbox,
}: {
  row: MailCoverageRow;
  mailbox?: MailCoverageMailbox;
}) {
  if (mailbox && !mailbox.enabled && mailbox.resumeEnabled === null) {
    return <StatusText tone="warning">Import off</StatusText>;
  }
  const controlled = row.controlledRun;
  if (controlled) {
    const isActive =
      controlled.queued ||
      activeRunStatuses.has(controlled.status) ||
      controlled.imports.running > 0 ||
      controlled.imports.paused > 0;
    const hasProblem =
      controlled.imports.failed > 0 ||
      controlled.imports.needsReview > 0 ||
      controlled.status === "failed" ||
      controlled.status === "dispatch_failed" ||
      controlled.status === "paused_auth";
    if (isActive || hasProblem) {
      const label = hasProblem
        ? controlled.imports.failed > 0 ||
          controlled.status === "failed" ||
          controlled.status === "dispatch_failed"
          ? "Import stuck"
          : "Needs review"
        : controlled.queued
          ? "Import queued"
          : controlled.imports.running > 0
            ? "Importing"
            : mailCoverageLabel(controlled.status);
      return (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <StatusText tone={hasProblem ? "warning" : "positive"}>
            {label}
          </StatusText>
          <EntityRefLink
            entity="run"
            id={controlled.id}
            name={
              controlled.phase
                ? mailCoverageLabel(controlled.phase)
                : mailCoverageLabel(controlled.status)
            }
          />
        </span>
      );
    }
  }
  if (row.queue.state === "running") {
    return (
      <span
        className="inline-flex items-center gap-1.5 whitespace-nowrap"
        title={row.queue.reason ?? undefined}
      >
        <StatusText tone="positive">Searching now</StatusText>
        {row.queue.runId ? (
          <EntityRefLink
            entity="run"
            id={row.queue.runId}
            name={mailCoverageLabel(row.queue.state)}
          />
        ) : null}
      </span>
    );
  }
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
        <StatusText tone={row.queue.state === "paused" ? "warning" : "muted"}>
          · {queue}
        </StatusText>
      ) : null}
    </span>
  );
}

export function CoverageCountLink({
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

export function OwnerCell({
  memberId,
  members,
}: {
  memberId: LedgerPartyShortcode | null | undefined;
  members: readonly MemberTarget[];
}) {
  if (!memberId) return <HouseholdTag />;
  return <MemberCell ledgerPartyId={memberId} members={members} />;
}
