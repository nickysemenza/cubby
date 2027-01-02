import { entityRoster } from "@cubby/schemas/entity-roster";
import { runShortcode } from "@cubby/schemas/identifiers";
import {
  productResearchActionInput,
  type ProductResearchActionInput,
} from "@cubby/schemas/product-capture-research";
import { normalizeBrowserDomain } from "@cubby/schemas/values/browser-domains";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import type { WorkResearchRow } from "@cubby/schemas/work-queue";
import { useMutation } from "@tanstack/react-query";
import { Fragment, useId, useState } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { StateBadge } from "~/ui/domain/state-badge";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { OpenIcon } from "~/ui/icons/open.gen";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import {
  // oxlint-disable-next-line cubby/no-raw-table-primitive -- The responsive grid needs explicit roles on its table structure and control of its expanded row.
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";

import "./research-table.css";

const researchState = {
  open: { label: "Open", phase: "active" },
  running: { label: "Researching", phase: "active", stage: "working" },
  waiting: { label: "Waiting", phase: "active", stage: "waiting" },
  needs_member: { label: "Needs you", phase: "active", stage: "needs_you" },
  resolved: { label: "Resolved", phase: "finished" },
} as const;

const automaticState = {
  eligible: "Can run automatically",
  in_progress: "Automatic work in progress",
  waiting: "Automatic work on hold",
  member: "Member action needed",
  unavailable: "No automatic step",
  unassessed: "Automatic eligibility unassessed",
} satisfies Record<WorkResearchRow["automatic"], string>;

const deviceId = z.uuid();

export type ResearchActionRequest = ProductResearchActionInput;

export type ResearchActionState =
  | {
      status: "pending";
      rowId: string;
      group: string | null;
      action: ResearchActionRequest["action"];
    }
  | {
      status: "accepted";
      rowId: string;
      group: string | null;
      action: ResearchActionRequest["action"];
    }
  | { status: "error"; rowId: string; group: string | null; error: unknown };

function actionable(row: WorkResearchRow) {
  return row.actions.flatMap(({ id, label, runId }) => {
    const device =
      id === "retry"
        ? undefined
        : deviceId.safeParse(row.handoff?.deviceId).data;
    if (id !== "retry" && !device) return [];
    const request = productResearchActionInput.safeParse({
      action: id,
      runId,
      ...(device && { deviceId: device }),
    });
    return request.success ? [{ label, request: request.data }] : [];
  });
}

export function handoffGroup(row: WorkResearchRow) {
  const handoff = row.handoff;
  const host = handoff && normalizeBrowserDomain(handoff.host);
  return host && handoff ? JSON.stringify([host, handoff.accountId]) : null;
}

function AttemptTime({ at }: { at: string }) {
  return <time dateTime={at}>{formatInstant(at, "dateShortTime")}</time>;
}

function Reason({ reason }: { reason: WorkResearchRow["reason"] }) {
  return (
    <>
      <span>{reason.message}</span>{" "}
      {reason.code && (
        <code className="inline-block max-w-full text-2xs wrap-anywhere whitespace-normal text-muted-foreground">
          {reason.code}
        </code>
      )}
    </>
  );
}

function Evidence({
  evidence,
}: {
  evidence: WorkResearchRow["evidence"][number];
}) {
  const url = verifiedPageUrl(evidence.url);
  const host = normalizeBrowserDomain(evidence.host);
  const safe = url && host && normalizeBrowserDomain(url) === host;
  return (
    <li className="min-w-0">
      {safe ? (
        <a
          className="inline-flex max-w-full items-start gap-1 text-link hover:underline"
          href={url}
          target="_blank"
          rel="noreferrer"
        >
          <span className="wrap-anywhere">{evidence.label}</span>
          <OpenIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        </a>
      ) : (
        <span className="wrap-anywhere">{evidence.label}</span>
      )}
      {host && (
        <p className="text-2xs wrap-anywhere text-muted-foreground">{host}</p>
      )}
    </li>
  );
}

export function useResearchActions() {
  const researchAction = useMutation(
    workQueue.researchAction.mutationOptions(),
  );
  const [settlement, setSettlement] = useState<ResearchActionState | null>(
    null,
  );
  async function requestAction(
    row: WorkResearchRow,
    request: ResearchActionRequest,
  ) {
    if (researchAction.isPending) return;
    const context = { rowId: row.id, group: handoffGroup(row) };
    setSettlement({ ...context, status: "pending", action: request.action });
    try {
      const result = await researchAction.mutateAsync(request);
      if (!result.accepted) {
        setSettlement({
          ...context,
          status: "error",
          error: new Error(
            "This action is no longer available. Check the current next step.",
          ),
        });
      } else {
        setSettlement({
          ...context,
          status: "accepted",
          action: request.action,
        });
      }
    } catch (error) {
      setSettlement({ ...context, status: "error", error });
    }
  }

  return { settlement, requestAction };
}

export function ResearchActions({
  row,
  actionState,
  onAction,
}: {
  row: WorkResearchRow;
  actionState: ResearchActionState | null;
  onAction: (row: WorkResearchRow, request: ResearchActionRequest) => void;
}) {
  const actions = actionable(row);
  const group = handoffGroup(row);
  const ownState = actionState?.rowId === row.id;
  const sharedState = group !== null && group === actionState?.group;
  const showsState = ownState || sharedState;
  if (actions.length === 0 && !showsState) return null;
  return (
    <div className="mt-2 space-y-1.5">
      {actions.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {actions.map(({ label, request }) => (
            <Button
              key={`${request.runId}:${request.action}`}
              type="button"
              variant="outline"
              size="sm"
              disabled={actionState?.status === "pending"}
              onClick={() => onAction(row, request)}
            >
              {label}
              {request.action === "approve_site" && row.handoff && (
                <span className="wrap-anywhere">{row.handoff.host}</span>
              )}
            </Button>
          ))}
        </div>
      )}
      {showsState && actionState?.status === "pending" && (
        <output className="block">Sending request…</output>
      )}
      {showsState && actionState?.status === "accepted" && (
        <output className="block">
          {actionState.action === "open_store"
            ? "Request sent to Chrome. Check the connected device."
            : actionState.action === "approve_site"
              ? "Site approved. Cubby can continue when access is available."
              : "Retry requested."}
        </output>
      )}
      {ownState && actionState?.status === "error" && (
        <ActionFailureNotice
          title="Couldn’t send the research request"
          error={actionState.error}
        />
      )}
    </div>
  );
}

function ResearchDetails({
  row,
  groupCount,
  actionState,
  onAction,
}: {
  row: WorkResearchRow;
  groupCount: number;
  actionState: ResearchActionState | null;
  onAction: (row: WorkResearchRow, request: ResearchActionRequest) => void;
}) {
  return (
    <div className="research-details">
      <section className="min-w-0 space-y-2" aria-label="Next step">
        <h2 className="text-sm font-semibold">Next step</h2>
        <p className="wrap-anywhere">{row.nextStep}</p>
        {row.handoff && (
          <div className="space-y-1">
            <p className="font-medium wrap-anywhere">
              {[
                normalizeBrowserDomain(row.handoff.host),
                row.handoff.accountLabel,
                row.handoff.deviceLabel,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {groupCount > 1 && (
              <p className="text-muted-foreground">
                {formatCount(groupCount)} records shown here share this store
                and account.
              </p>
            )}
            <p className="text-muted-foreground">
              If the store asks you to sign in or verify access, finish in
              Chrome. You can choose 1Password there. Cubby resumes when it
              confirms access again.
            </p>
          </div>
        )}
        <ResearchActions
          row={row}
          actionState={actionState}
          onAction={onAction}
        />
      </section>
      <section className="min-w-0 space-y-2" aria-label="Gaps">
        <h2 className="text-sm font-semibold">Gaps</h2>
        {row.gaps.length ? (
          <ul className="space-y-2">
            {row.gaps.map((gap) => (
              <li key={gap.code} className="wrap-anywhere">
                <Reason reason={gap} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground">No remaining gaps.</p>
        )}
      </section>
      <section className="min-w-0 space-y-2" aria-label="Attempts and evidence">
        <h2 className="text-sm font-semibold">Attempts and evidence</h2>
        {row.attempts.length > 0 && (
          <ul className="space-y-2">
            {row.attempts.map((attempt) => {
              const run = runShortcode.safeParse(attempt.runId).data;
              return (
                <li className="min-w-0" key={`${attempt.runId}:${attempt.at}`}>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    {run && (
                      <EntityRefLink
                        entity="run"
                        id={run}
                        name="Research run"
                      />
                    )}
                    <span className="text-muted-foreground">
                      <AttemptTime at={attempt.at} />
                    </span>
                    <span className="text-muted-foreground capitalize">
                      {attempt.status.replaceAll("_", " ")}
                    </span>
                  </div>
                  {attempt.reason && (
                    <p className="wrap-anywhere">
                      <Reason reason={attempt.reason} />
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {row.moreAttempts && (
          <p className="text-muted-foreground">Showing latest 8 attempts</p>
        )}
        {row.evidence.length > 0 && (
          <ul className="space-y-2">
            {row.evidence.map((item) => (
              <Evidence key={item.url} evidence={item} />
            ))}
          </ul>
        )}
        {row.attempts.length === 0 && row.evidence.length === 0 && (
          <p className="text-muted-foreground">
            No attempts or evidence recorded.
          </p>
        )}
      </section>
    </div>
  );
}

export function ResearchTable({
  rows,
  actionState,
  onAction,
}: {
  rows: readonly WorkResearchRow[];
  actionState: ResearchActionState | null;
  onAction: (row: WorkResearchRow, request: ResearchActionRequest) => void;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState<string | null>(null);
  const groups = new Map<string, number>();
  for (const row of rows) {
    const group = handoffGroup(row);
    if (group) groups.set(group, (groups.get(group) ?? 0) + 1);
  }
  /* oxlint-disable jsx-a11y/prefer-tag-over-role -- Explicit table roles retain native semantics when the narrow layout uses grid and block display. */
  return (
    <Table
      aria-label="Research records"
      role="table"
      className="research-table"
      containerClassName="rounded-xl border border-hairline bg-card"
    >
      <TableHeader role="rowgroup">
        <TableRow role="row">
          <TableHead role="columnheader" className="research-record">
            Record
          </TableHead>
          <TableHead role="columnheader" className="research-quality">
            Quality
          </TableHead>
          <TableHead role="columnheader" className="research-state">
            Research
          </TableHead>
          <TableHead role="columnheader" className="research-reason">
            What happened or what’s missing
          </TableHead>
          <TableHead role="columnheader" className="research-last">
            Last attempt
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody role="rowgroup">
        {rows.map((row, index) => {
          const key = `${row.entity}:${row.id}`;
          const detailsId = `${id}-research-details-${index}`;
          const open = expanded === key;
          const state = researchState[row.status];
          const lastAttempt = row.attempts.reduce<
            WorkResearchRow["attempts"][number] | null
          >(
            (latest, attempt) =>
              !latest || Date.parse(attempt.at) > Date.parse(latest.at)
                ? attempt
                : latest,
            null,
          );
          const group = handoffGroup(row);
          return (
            <Fragment key={key}>
              <TableRow
                role="row"
                className="research-row"
                data-state={open ? "selected" : undefined}
              >
                <TableCell role="cell" className="research-record">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      className="shrink-0"
                      mobileSize="touch"
                      aria-label={`${open ? "Hide" : "Show"} research details for ${row.name}`}
                      aria-expanded={open}
                      aria-controls={open ? detailsId : undefined}
                      onClick={() => setExpanded(open ? null : key)}
                    >
                      {open ? (
                        <ChevronDownIcon aria-hidden />
                      ) : (
                        <ChevronRightIcon aria-hidden />
                      )}
                    </Button>
                    <div className="min-w-0">
                      <EntityRefLink
                        entity={row.entity}
                        id={row.id}
                        name={row.name}
                      />
                      <p className="text-2xs text-muted-foreground">
                        {entityRoster[row.entity].singular}
                      </p>
                    </div>
                  </div>
                </TableCell>
                <TableCell role="cell" className="research-quality">
                  <span className="research-mobile-label">Quality</span>
                  {row.score === null ? (
                    <span className="text-muted-foreground">Not assessed</span>
                  ) : (
                    <span className="font-mono">
                      {row.score}
                      <span className="text-muted-foreground"> / 100</span>
                    </span>
                  )}
                </TableCell>
                <TableCell role="cell" className="research-state">
                  <StateBadge option={state} phase={state.phase} />
                  <p className="text-2xs text-muted-foreground">
                    {automaticState[row.automatic]}
                  </p>
                </TableCell>
                <TableCell role="cell" className="research-reason">
                  <Reason reason={row.reason} />
                  {row.moreCount > 0 && (
                    <p className="mt-0.5 text-2xs text-muted-foreground">
                      +{formatCount(row.moreCount)} more
                    </p>
                  )}
                  {!open &&
                    row.nextStep &&
                    row.nextStep !== row.reason.message && (
                      <p className="mt-1 text-muted-foreground">
                        {row.nextStep}
                      </p>
                    )}
                  {!open && (
                    <ResearchActions
                      row={row}
                      actionState={actionState}
                      onAction={onAction}
                    />
                  )}
                </TableCell>
                <TableCell role="cell" className="research-last">
                  <span className="research-mobile-label">Last attempt</span>
                  {lastAttempt ? (
                    <AttemptTime at={lastAttempt.at} />
                  ) : (
                    "No attempt"
                  )}
                </TableCell>
              </TableRow>
              {open && (
                <TableRow role="row" className="research-expanded">
                  <TableCell id={detailsId} role="cell" colSpan={5}>
                    <ResearchDetails
                      row={row}
                      groupCount={group ? (groups.get(group) ?? 1) : 1}
                      actionState={actionState}
                      onAction={onAction}
                    />
                  </TableCell>
                </TableRow>
              )}
            </Fragment>
          );
        })}
      </TableBody>
    </Table>
  );
}
/* oxlint-enable jsx-a11y/prefer-tag-over-role */
