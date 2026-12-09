import { entitySchema, type Entity } from "@cubby/schemas/entity";
import {
  kernelStageLabel,
  machineryCostLabel,
  machineryGapSentence,
  machineryApprovalNote,
  MACHINERY_DECIDED_NOTE,
  MACHINERY_NO_GAP_LABEL,
} from "@cubby/schemas/field-envelope-presentation";
import type { Machinery } from "@cubby/schemas/kernel/machinery";
import type { KernelGapAction } from "@cubby/schemas/kernel/stage";
import { sweepStartInput } from "@cubby/schemas/sweep";
import { parseShortcode } from "@cubby/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { MemberSessionAction } from "~/entity/machinery/member-session-action";
import {
  mergeReviewFor,
  ResearchDuplicateMerge,
} from "~/entity/machinery/research-duplicate-merge";
import { machinery as machineryApi } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { run as runApi } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { formatCount } from "~/lib/number-format";
import { StateBadge } from "~/ui/domain/state-badge";
import { MachineryPanel } from "~/ui/machinery/machinery-panel";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Overlay } from "~/ui/surfaces/overlay";

type MachineryRef = { entity: Entity; id: string; field?: string };

/** The record's machinery read; `data.machinery` is null without a capability. */
export function useMachinery(ref: MachineryRef, enabled = true) {
  return useQuery({
    ...machineryApi.read.queryOptions({
      entity: ref.entity,
      id: ref.id,
      ...(ref.field ? { field: ref.field } : {}),
    }),
    enabled,
  });
}

type ApprovalTotals = {
  applied: number;
  kept: number;
  stale: number;
  busy: number;
  missing: number;
  refused: number;
};

const EMPTY_APPROVAL_TOTALS: ApprovalTotals = {
  applied: 0,
  kept: 0,
  stale: 0,
  busy: 0,
  missing: 0,
  refused: 0,
};

/** Decisions and drift approval for one record, through `machinery.decide`. */
export function useMachineryActions(ref: MachineryRef) {
  const decide = useMutation(machineryApi.decide.mutationOptions());
  const approve = useMutation(machineryApi.approveDrift.mutationOptions());
  const [approving, setApproving] = useState(false);
  const [approvalTotals, setApprovalTotals] = useState<ApprovalTotals | null>(
    null,
  );
  const [approvalProgress, setApprovalProgress] = useState<{
    done: number;
    remaining: number;
  } | null>(null);
  const [approvalError, setApprovalError] = useState<Error | null>(null);
  const [resumeApproval, setResumeApproval] = useState<{
    token: string;
    keepRecorded?: boolean;
    onSuccess: () => void;
    totals: ApprovalTotals;
  } | null>(null);

  const runApproval = async (
    token: string,
    onSuccess: () => void,
    keepRecorded?: boolean,
    initialTotals: ApprovalTotals = EMPTY_APPROVAL_TOTALS,
  ) => {
    setApproving(true);
    setApprovalError(null);
    let nextToken: string | null = token;
    let totals = { ...initialTotals };
    try {
      while (nextToken) {
        const page = await approve.mutateAsync({
          token: nextToken,
          keepRecorded,
        });
        totals = {
          applied: totals.applied + page.applied,
          kept: totals.kept + page.kept,
          stale: totals.stale + page.stale,
          busy: totals.busy + page.busy,
          missing: totals.missing + page.missing,
          refused: totals.refused + page.refused,
        };
        nextToken = page.nextToken;
        if (nextToken) {
          setResumeApproval({
            token: nextToken,
            keepRecorded,
            onSuccess,
            totals,
          });
          setApprovalProgress({
            done:
              totals.applied +
              totals.kept +
              totals.stale +
              totals.busy +
              totals.missing +
              totals.refused,
            remaining: page.remaining,
          });
        } else {
          setResumeApproval(null);
          setApprovalProgress(null);
        }
      }
      setApprovalTotals(totals);
      onSuccess();
    } catch (caught) {
      setApprovalTotals(
        totals.applied + totals.kept > 0 ? totals : approvalTotals,
      );
      setResumeApproval(
        nextToken
          ? { token: nextToken, keepRecorded, onSuccess, totals }
          : null,
      );
      setApprovalError(
        caught instanceof Error ? caught : new Error(String(caught)),
      );
    } finally {
      setApproving(false);
    }
  };

  return {
    pending: decide.isPending || approving || approve.isPending,
    decided:
      decide.isSuccess ||
      (approvalTotals !== null &&
        (approvalTotals.applied > 0 || approvalTotals.kept > 0)),
    notice:
      approving && approvalProgress
        ? `Approving… ${formatCount(approvalProgress.done)} done, ${formatCount(approvalProgress.remaining)} remaining.`
        : approvalTotals
          ? machineryApprovalNote(approvalTotals)
          : decide.isSuccess
            ? (decide.data.notice ?? MACHINERY_DECIDED_NOTE)
            : null,
    error: decide.error ?? approvalError,
    approvalError,
    retry: () => {
      if (approvalError && resumeApproval) {
        void runApproval(
          resumeApproval.token,
          resumeApproval.onSuccess,
          resumeApproval.keepRecorded,
          resumeApproval.totals,
        );
      } else if (decide.variables) decide.mutate(decide.variables);
    },
    act: (action: KernelGapAction) =>
      decide.mutate({
        entity: ref.entity,
        id: ref.id,
        decisions: [
          {
            channel: action.channel,
            kind: action.kind,
            subject: action.subject,
            field: action.field,
            ...(action.value === undefined ? {} : { value: action.value }),
          },
        ],
      }),
    approveDrift: (
      token: string,
      onSuccess: () => void,
      keepRecorded?: boolean,
    ) => {
      setApprovalTotals(null);
      setApprovalProgress(null);
      void runApproval(token, onSuccess, keepRecorded);
    },
  };
}

/** A source shortcode as a record link when its prefix names an entity. */
function MachinerySource({ code }: { code: string }) {
  const parsed = parseShortcode(code);
  const entity = parsed ? entitySchema.safeParse(parsed.type) : null;
  return entity?.success && isBrowserRoutedEntity(entity.data) ? (
    <EntityRefLink entity={entity.data} id={code} />
  ) : (
    <span className="font-mono">{code}</span>
  );
}

function ReconciliationSweepAction({ target }: { target: MachineryRef }) {
  const sweep = useMutation(runApi.sweep.mutationOptions());
  const record = parseShortcode(target.id);
  const entity = record?.type;
  // The shortlist is server-owned. The public Sweep input accepts only record codes.
  if (!entity) return null;
  return (
    <div>
      {sweep.data ? (
        <EntityRefLink entity="run" id={sweep.data.runId} />
      ) : (
        <Button
          size="xs"
          variant="outline"
          disabled={sweep.isPending}
          onClick={() => {
            const parsed = sweepStartInput.safeParse({
              families: [
                {
                  family: "reconciliation",
                  records: [{ entity, id: target.id }],
                },
              ],
            });
            if (parsed.success) sweep.mutate(parsed.data);
          }}
        >
          Reconcile in a Sweep
        </Button>
      )}
      {sweep.error ? (
        <ErrorDisplay live="alert" error={sweep.error} title="this Sweep" />
      ) : null}
    </div>
  );
}

/** The panel with its decisions, for record or field scope. */
export function MachineryPanelFor({
  target,
  read,
  scope,
}: {
  target: MachineryRef;
  read: Machinery;
  scope: "record" | "field";
}) {
  const actions = useMachineryActions(target);
  const drift = read.drift;
  const mergeReviews = read.gaps.items.flatMap((gap) =>
    gap.actions.flatMap((action) => {
      const review = mergeReviewFor(action);
      return review ? [review] : [];
    }),
  );
  const facts = mergeReviews.length
    ? {
        ...read,
        gaps: {
          ...read.gaps,
          items: read.gaps.items.map((gap) => ({
            ...gap,
            actions: gap.actions.filter((action) => !mergeReviewFor(action)),
          })),
        },
      }
    : read;
  const [preview, setPreview] = useState<"item" | "class" | null>(null);
  return (
    <div className="grid min-w-0 gap-3">
      <MachineryPanel
        read={facts}
        scope={scope}
        renderSource={(code) => <MachinerySource code={code} />}
        onAction={actions.act}
        onApproveDrift={drift ? setPreview : undefined}
        pending={actions.pending}
      />
      {mergeReviews.map((review) => (
        <ResearchDuplicateMerge
          key={review.records.join(":")}
          review={review}
        />
      ))}
      {drift && preview ? (
        <DriftApproval
          target={target}
          proposalHash={drift.proposalHash}
          scope={preview}
          pending={actions.pending}
          approvalError={actions.approvalError}
          commit={(token, keepRecorded) =>
            actions.approveDrift(token, () => setPreview(null), keepRecorded)
          }
          close={() => setPreview(null)}
        />
      ) : null}
      {scope === "record" ? <MachineryDiagnostics read={read} /> : null}
      {scope === "record" && read.scopes.some((entry) => entry.canSweep) ? (
        <ReconciliationSweepAction target={target} />
      ) : null}
      {/* Rendered before it changes so assistive tech announces it; the value
          changes only when the scope reruns. */}
      <output className="text-xs text-muted-foreground">
        {actions.notice}
      </output>
      {actions.error ? (
        <ErrorDisplay
          live="alert"
          error={actions.error}
          title="this decision"
          onRetry={actions.retry}
        />
      ) : null}
    </div>
  );
}

function DriftApproval({
  target,
  proposalHash,
  scope,
  pending,
  approvalError,
  commit,
  close,
}: {
  target: MachineryRef;
  proposalHash: string;
  scope: "item" | "class";
  pending: boolean;
  approvalError: Error | null;
  commit: (token: string, keepRecorded?: boolean) => void;
  close: () => void;
}) {
  const read = useQuery({
    ...machineryApi.previewDrift.queryOptions({
      entity: target.entity,
      id: target.id,
      proposalHash,
      scope,
    }),
    refetchOnMount: "always",
  });
  const preview = read.isFetching ? undefined : read.data;
  return (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
      size="lg"
      title="Review exact writes"
      description="Approval covers the proposals shown here. Cubby skips any proposal whose inputs or writes change."
      footer={
        preview?.token ? (
          <Button
            type="button"
            variant="outline"
            disabled={pending || read.isError}
            onClick={() => {
              if (preview.token) commit(preview.token, true);
            }}
          >
            Keep as recorded
          </Button>
        ) : undefined
      }
      primary={
        preview?.token
          ? {
              label:
                preview.proposals.length === 1
                  ? "Accept listed writes"
                  : `Accept ${formatCount(preview.proposals.length)} proposals`,
              pending,
              disabled: read.isError,
              onClick: () => {
                if (preview.token) commit(preview.token);
              },
            }
          : undefined
      }
    >
      {read.isFetching ? <output>Reading proposed writes…</output> : null}
      {approvalError ? (
        <ErrorDisplay error={approvalError} title="approval" />
      ) : null}
      {read.isError ? (
        <ErrorDisplay
          error={read.error}
          title="approval preview"
          onRetry={() => void read.refetch()}
        />
      ) : null}
      {!preview?.token && !read.isFetching && !read.isError ? (
        <p>No current proposals match this review.</p>
      ) : null}
      {preview?.proposals.map((proposal) => (
        <section key={proposal.key} className="grid gap-1">
          <h3 className="font-medium">{proposal.record}</h3>
          {proposal.askCount ? (
            <p>
              {formatCount(proposal.askCount)} Asks ·{" "}
              {proposal.estimatedCostMicros === null
                ? "Unknown cost"
                : machineryCostLabel(proposal.estimatedCostMicros)}
            </p>
          ) : null}
          <pre className="overflow-x-auto text-xs break-words whitespace-pre-wrap">
            {JSON.stringify(proposal.difference, null, 2)}
          </pre>
        </section>
      ))}
    </Overlay>
  );
}

/** The stage as `StateBadge` draws a declared state; the strip shares it. */
export function MachineryStage({
  read,
  size,
  label,
}: {
  read: Machinery;
  size?: "row" | "header";
  /** Optional stage-specific wording when it already carries the stage word. */
  label?: string;
}) {
  return (
    <StateBadge
      size={size}
      option={{
        label: label ?? kernelStageLabel(read.stage),
        stage: read.stage,
      }}
      phase="active"
    />
  );
}

/**
 * The record's stage, then what it waits on (ADR 0029 section 10): the first
 * gap as one sentence with its single action, or the no-gap sentence once
 * Done. Lines wrap, never truncate.
 */
function MachineryState({
  target,
  read,
}: {
  target: MachineryRef;
  read: Machinery;
}) {
  const actions = useMachineryActions(target);
  const first = read.gaps.items[0];
  const action = first?.actions.length === 1 ? first.actions[0] : null;
  const waiting = first
    ? machineryGapSentence(first)
    : read.stage === "done"
      ? MACHINERY_NO_GAP_LABEL
      : null;
  return (
    <div data-machinery-state className="grid min-w-0 gap-1 break-words">
      <MachineryStage read={read} size="header" />
      {waiting || action ? (
        <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-muted-foreground">
          {waiting ? <span>{waiting}</span> : null}
          {action ? (
            <Button
              size="xs"
              variant="outline"
              disabled={actions.pending}
              onClick={() => actions.act(action)}
            >
              {action.label}
            </Button>
          ) : null}
        </p>
      ) : null}
      {first?.actor === "agent" ? (
        <MemberSessionAction record={target.id} />
      ) : null}
      {/* Rendered before it changes so assistive tech announces it; the value
          changes only when the scope reruns. */}
      <output className="text-muted-foreground">{actions.notice}</output>
      {actions.error ? (
        <ErrorDisplay
          live="alert"
          error={actions.error}
          title="this decision"
          onRetry={actions.retry}
        />
      ) : null}
    </div>
  );
}

/**
 * Inputs, asks, decisions and cost as four figures, counted the way
 * `machineryCountLine` counts them: evidence and defaults are inputs, answers
 * are asks, and a capped input collection adds "+".
 */
function MachineryCounts({ read }: { read: Machinery }) {
  const count = (kinds: readonly string[]) =>
    formatCount(
      read.inputs.items.filter((input) => kinds.includes(input.kind)).length,
    );
  const more = read.inputs.total > read.inputs.shown ? "+" : "";
  const cells = [
    { label: "Inputs", value: `${count(["evidence", "default"])}${more}` },
    { label: "Asks", value: count(["answer"]) },
    { label: "Decisions", value: count(["decision"]) },
    { label: "Cost", value: machineryCostLabel(read.totalCostMicros) },
  ];
  return (
    <div className="@container/machinery-counts">
      <dl
        data-machinery-counts
        className="grid grid-cols-2 gap-y-2 @min-[24rem]/machinery-counts:grid-cols-4 @min-[24rem]/machinery-counts:gap-y-0"
      >
        {cells.map((cell) => (
          <div
            key={cell.label}
            className="flex min-w-0 flex-col-reverse border-s border-hairline-soft ps-2.5 nth-[2n+1]:border-s-0 nth-[2n+1]:ps-0 @min-[24rem]/machinery-counts:first:border-s-0 @min-[24rem]/machinery-counts:first:ps-0 @min-[24rem]/machinery-counts:nth-[2n+1]:border-s @min-[24rem]/machinery-counts:nth-[2n+1]:ps-2"
          >
            <dt className="truncate text-2xs text-muted-foreground">
              {cell.label}
            </dt>
            <dd className="truncate font-mono text-sm font-semibold text-foreground-strong tabular-nums">
              {cell.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/**
 * A record's machinery with nothing folded: its stage and what it waits on,
 * the four counts, then the panel with its decisions, diagnostics and Sweep.
 * Each part is one block for the caller to rule. `fallback` draws for an
 * entity without the capability. A pending read is one quiet line; a failed
 * read shows its raw error and Retry.
 */
export function RecordMachinery({
  entity,
  id,
  fallback = null,
  panel = true,
}: {
  entity: Entity;
  id: string;
  fallback?: ReactNode;
  /** False where `RecordMachineryPanel` draws the panel further down. */
  panel?: boolean;
}) {
  const target = { entity, id };
  const read = useMachinery(target);
  if (read.isPending)
    return (
      <output className="text-muted-foreground">Loading machinery…</output>
    );
  if (read.isError)
    return (
      <ErrorDisplay
        error={read.error}
        title="this record's machinery"
        onRetry={() => void read.refetch()}
      />
    );
  const machinery = read.data.machinery;
  if (!machinery) return <>{fallback}</>;
  return (
    <>
      <MachineryState target={target} read={machinery} />
      <MachineryCounts read={machinery} />
      {panel ? (
        <MachineryPanelFor target={target} read={machinery} scope="record" />
      ) : null}
    </>
  );
}

/** The record's machinery panel on its own: the same read, drawn lower. */
export function RecordMachineryPanel({
  entity,
  id,
}: {
  entity: Entity;
  id: string;
}) {
  const target = { entity, id };
  const machinery = useMachinery(target).data?.machinery;
  return machinery ? (
    <MachineryPanelFor target={target} read={machinery} scope="record" />
  ) : null;
}

/**
 * Scope, Ask and Pass timings, without a second execution log: the panel
 * already prints scope and Pass errors. Unknown durations stay stated.
 */
function MachineryDiagnostics({ read }: { read: Machinery }) {
  if (!read.scopes.length && !read.asks.length && !read.passes?.length)
    return null;
  const row = "grid min-w-0 gap-0.5 break-words text-muted-foreground";
  return (
    <section aria-label="Diagnostics" className="grid min-w-0 gap-1.5">
      <h3 className="text-xs font-medium">Diagnostics</h3>
      {read.scopes.map((scope) => (
        <div key={`${scope.kind}:${scope.key}`} className={row}>
          <p className="text-foreground tabular-nums">
            {scope.kind} · {scope.attempts} attempts ·{" "}
            {scope.durationMs == null
              ? "Duration unknown"
              : `${scope.durationMs} ms`}
          </p>
          <p>
            Last reconciled: {scope.reconciledAt ?? "Not reconciled yet"} · Next
            attempt: {scope.nextAt ?? "None"}
          </p>
        </div>
      ))}
      {read.asks.map((ask) => (
        <div key={ask.inputHash} className={row}>
          <p className="text-foreground tabular-nums">
            {ask.feature} · {ask.attempts} attempts · Next attempt: {ask.nextAt}
          </p>
          <p className="tabular-nums">
            Duration:{" "}
            {ask.sentAt && ask.answeredAt
              ? `${new Date(ask.answeredAt).getTime() - new Date(ask.sentAt).getTime()} ms`
              : "Unknown"}
          </p>
          <p>
            Sent: {ask.sentAt ?? "Not sent"} · Answered:{" "}
            {ask.answeredAt ?? "Not answered"}
          </p>
          {ask.lastError ? (
            <pre className="font-mono break-words whitespace-pre-wrap text-foreground">
              Ask: {ask.lastError}
            </pre>
          ) : null}
        </div>
      ))}
      {read.passes?.map((pass) => (
        <div key={`${pass.name}:${pass.key}`} className={row}>
          <p className="text-foreground tabular-nums">
            {pass.name} · {pass.attempts} attempts ·{" "}
            {pass.durationMs == null
              ? "Duration unknown"
              : `${pass.durationMs} ms`}
          </p>
          <p>
            Updated: {pass.updatedAt ?? "Unknown"} · Next attempt:{" "}
            {pass.availableAt ?? "When the request is settled"}
          </p>
        </div>
      ))}
    </section>
  );
}
