import { MACHINERY_UNKNOWN_CALL_NOTE } from "@cubby/schemas/field-envelope-presentation";
import { AGENT_AUTHORIZATION_REQUIRED } from "@cubby/schemas/import-run-agent";
import {
  workRetryTarget,
  type WorkDiagnosticsRecompute,
  type workDiagnostics,
} from "@cubby/schemas/work-status";
import { useMutation } from "@tanstack/react-query";
import { cn } from "cn";
import { useEffect, useRef, useState } from "react";
import type { z } from "zod";

import { AuthorizeAgentLink } from "~/domains/run/ui/authorize-agent-link";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { Facts } from "~/ui/domain/facts";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import type { RecordStage } from "~/ui/primitives/record-stage";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { SidePanel } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";

export type WorkDiagnosticsData = z.infer<typeof workDiagnostics>;
type DiagnosticsGroup = WorkDiagnosticsData["groups"][number];
type Failure = WorkDiagnosticsData["failures"][number];

const ITEM_CAP = 10;

const TYPE_LABEL = {
  scope: "Record reconciliation",
  ask: "Answer",
  pass: "Background pass",
  integrity: "Data integrity",
} as const satisfies Record<DiagnosticsGroup["type"], string>;

const sentenceCase = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

const kindLabel = (kind: string) =>
  sentenceCase(kind.replaceAll(/[-_.:]+/gu, " ").trim());

function ago(at: string, now: number) {
  const relative = formatRelative(at, now);
  return relative === "now" ? "just now" : relative;
}

type ImpactSeverity = 1 | 2 | 3 | 4;

interface ImpactLedgerItem {
  key: string;
  category: "provider" | "run" | "integrity" | "recompute";
  severity: ImpactSeverity;
  stage: RecordStage;
  phase: "active" | "finished";
  statusLabel: string;
  workState: string;
  healthLabel: string;
  title: string;
  subtitle: string;
  sourceLabel: string;
  count: number;
  countAtLeast: boolean;
  countUnit: string;
  oldestAt: string | null;
  oldestAgeMs: number | null;
  failures: Failure[];
  recompute?: WorkDiagnosticsRecompute;
}

function focusKeyForGroup(type: string, kind: string, reason: string) {
  return `${type}:${kind}:${reason}`;
}

function buildImpactLedgerItems(
  data: WorkDiagnosticsData,
  now: number,
): ImpactLedgerItem[] {
  const failuresByKey = new Map<string, Failure[]>();
  for (const failure of data.failures) {
    const key = focusKeyForGroup(
      failure.target.type,
      failure.kind,
      failure.reason,
    );
    const list = failuresByKey.get(key) ?? [];
    list.push(failure);
    failuresByKey.set(key, list);
  }

  const items: ImpactLedgerItem[] = data.groups.map((group) => {
    const key = focusKeyForGroup(group.type, group.kind, group.reason);
    const failures = failuresByKey.get(key) ?? [];
    const oldestAt = failures[0]?.at ?? null;
    const oldestAgeMs = oldestAt
      ? Math.max(0, now - Date.parse(oldestAt))
      : null;
    const isProvider = group.reason === "provider_blocked";
    const isIntegrity = group.type === "integrity";
    const isAuthRequired = group.reason === "auth_required";
    const isUnknown =
      group.reason === "unknown_outcome" ||
      failures.some((failure) => failure.unknown);

    const severity: ImpactSeverity = isProvider ? 4 : isIntegrity ? 2 : 3;

    const stage: RecordStage = isProvider
      ? "stuck"
      : isIntegrity || isAuthRequired
        ? "needs_you"
        : "stuck";

    const statusLabel = isProvider
      ? "Blocked"
      : isUnknown
        ? "Uncertain"
        : isAuthRequired
          ? "Needs auth"
          : isIntegrity
            ? "Integrity"
            : "Stuck";

    const workState = isProvider
      ? "Blocked at provider gate"
      : isIntegrity
        ? "Standing invariant violation"
        : isUnknown
          ? "Outcome uncertain"
          : isAuthRequired
            ? "Authorization required"
            : group.reason === "attempt_limit" ||
                group.reason === "attempt_limit_retrying"
              ? "Stopped at attempt limit"
              : group.reason === "run_failed"
                ? "Run failed"
                : kindLabel(group.reason);

    return {
      key,
      category: isProvider ? "provider" : isIntegrity ? "integrity" : "run",
      severity,
      stage,
      phase: "active",
      statusLabel,
      workState,
      healthLabel:
        isIntegrity || isAuthRequired ? "Needs review" : "Action needed",
      title: `${kindLabel(group.kind)} · ${isProvider ? "Blocked" : kindLabel(group.reason)}`,
      subtitle: [
        TYPE_LABEL[group.type],
        oldestAt ? `oldest ${ago(oldestAt, now)}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      sourceLabel: isProvider
        ? "CronGate provider status"
        : isIntegrity
          ? "Integrity detectors"
          : "Household Run ledger",
      count: group.count,
      countAtLeast: Boolean(group.countAtLeast),
      countUnit: isProvider ? "gate" : isIntegrity ? "finding" : "item",
      oldestAt,
      oldestAgeMs,
      failures,
    };
  });

  const recompute = data.derivedRecompute;
  const queuedSweeps =
    recompute?.queuedSweeps ??
    (recompute ? recompute.runningSweeps + recompute.waitingSweeps : 0);
  if (
    recompute &&
    recompute.available &&
    (recompute.health !== "ok" ||
      recompute.pendingWrites > 0 ||
      recompute.waitingSweeps > 0 ||
      recompute.runningSweeps > 0 ||
      queuedSweeps > 0)
  ) {
    const severity: ImpactSeverity =
      recompute.health === "error" ? 3 : recompute.health === "warning" ? 2 : 1;
    const stage: RecordStage =
      recompute.health === "error"
        ? "stuck"
        : recompute.health === "warning"
          ? "needs_you"
          : recompute.draining || recompute.runningSweeps > 0
            ? "working"
            : "waiting";
    const oldestAgeMs = Math.max(
      recompute.oldestPendingAgeMs,
      recompute.oldestWaitingSweepAgeMs,
    );
    const affectedCount = recompute.pendingWrites + queuedSweeps;
    items.push({
      key: "recompute:derived:backlog",
      category: "recompute",
      severity,
      stage,
      phase: "active",
      statusLabel:
        recompute.health === "error"
          ? "Lagging"
          : recompute.health === "warning"
            ? "Delayed"
            : recompute.draining || recompute.runningSweeps > 0
              ? "Draining"
              : "Queued",
      workState: recompute.draining
        ? "Drain lease active"
        : recompute.runningSweeps > 0
          ? "Sweep chain running"
          : recompute.sweepsKnown === false &&
              queuedSweeps > 0 &&
              recompute.pendingWrites === 0
            ? "Sweep activity unknown"
            : recompute.pendingWrites > 0
              ? "Waiting for drain"
              : "Sweeps queued",
      healthLabel:
        recompute.health === "error"
          ? "Overdue projection"
          : recompute.health === "warning"
            ? "Slow convergence"
            : "Converging",
      title: "Derived projections",
      subtitle: recompute.summary,
      sourceLabel: "DerivedDirtyTarget & DerivedDrain",
      count: affectedCount,
      countAtLeast: false,
      countUnit: recompute.pendingWrites > 0 ? "dirty write" : "sweep",
      oldestAt:
        oldestAgeMs > 0
          ? new Date(Math.max(0, now - oldestAgeMs)).toISOString()
          : null,
      oldestAgeMs: oldestAgeMs > 0 ? oldestAgeMs : null,
      failures: [],
      recompute,
    });
  }

  return items.sort(
    (a, b) =>
      b.severity - a.severity ||
      b.count - a.count ||
      (b.oldestAgeMs ?? -1) - (a.oldestAgeMs ?? -1) ||
      a.title.localeCompare(b.title),
  );
}

const failureKey = (failure: Failure) => JSON.stringify(failure.target);

function StuckItem({
  failure,
  onRetried,
}: {
  failure: Failure;
  onRetried: () => void;
}) {
  const target = failure.target;
  const retryTarget =
    target.type === "pass" && target.kind.startsWith("provider:")
      ? workRetryTarget.safeParse(target).data
      : undefined;
  const retry = useMutation(
    workQueue.retry.mutationOptions({
      onSuccess: onRetried,
      onError: (error: Error) => showErrorToast(error, "Retry didn't start"),
    }),
  );
  return (
    <li className="py-0.5">
      <Row wrap align="center" gap="sm" className="min-h-8 gap-y-1">
        {failure.record ? (
          <EntityRefLink
            entity={failure.record.entity}
            id={failure.record.id}
            name={failure.label}
          />
        ) : (
          <span className="font-mono text-xs break-all text-muted-foreground">
            {target.type === "ask" ? target.id : `${target.kind} ${target.key}`}
          </span>
        )}
        <span className="text-xs text-muted-foreground">
          <DateDisplay timestamp={failure.at} clock="day" />
        </span>
        {failure.failureClass ? (
          <span className="text-xs text-muted-foreground">
            {kindLabel(failure.failureClass)}
          </span>
        ) : null}
        {failure.failureClass === AGENT_AUTHORIZATION_REQUIRED &&
        failure.controlledByViewer ? (
          <AuthorizeAgentLink />
        ) : null}
        {retry.data ? (
          <output className="text-xs text-muted-foreground">
            {retry.data.retried
              ? "Provider block cleared."
              : "The provider is already unblocked."}
          </output>
        ) : failure.unknown ? (
          <span className="text-xs text-muted-foreground">Outcome unknown</span>
        ) : retryTarget ? (
          <Button
            size="xs"
            variant="outline"
            disabled={retry.isPending}
            onClick={() => retry.mutate(retryTarget)}
          >
            Clear block
          </Button>
        ) : null}
      </Row>
    </li>
  );
}

function ErrorGroup({
  error,
  failures,
  onRetried,
}: {
  error: string;
  failures: readonly Failure[];
  onRetried: () => void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? failures : failures.slice(0, ITEM_CAP);
  return (
    <Stack gap="xs">
      <Panel
        tone="muted"
        caption={
          failures.length === 1
            ? "Diagnostic"
            : `Diagnostic shared by ${formatCount(failures.length)} items`
        }
        actions={
          error ? (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => void copyTextWithToast(error, "Details copied")}
            >
              Copy
            </Button>
          ) : null
        }
      >
        {error ? (
          <pre className="max-h-[30vh] overflow-auto font-mono text-xs/4 break-words whitespace-pre-wrap text-foreground">
            {error}
          </pre>
        ) : (
          <p className="text-xs text-muted-foreground">
            No diagnostic was recorded.
          </p>
        )}
      </Panel>
      {failures.some((failure) => failure.unknown) ? (
        <p className="max-w-prose text-xs text-muted-foreground">
          {MACHINERY_UNKNOWN_CALL_NOTE}
        </p>
      ) : null}
      <RecordPillHost host="prose">
        <ul>
          {shown.map((failure) => (
            <StuckItem
              key={failureKey(failure)}
              failure={failure}
              onRetried={onRetried}
            />
          ))}
        </ul>
      </RecordPillHost>
      {failures.length > ITEM_CAP ? (
        <Button
          variant="ghost"
          size="xs"
          className="self-start"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? "Show fewer" : `Show all ${formatCount(failures.length)}`}
        </Button>
      ) : null}
    </Stack>
  );
}

function ImpactDetailPanel({
  item,
  data,
  now,
  onClose,
  onPrev,
  onNext,
  onRetried,
}: {
  item: ImpactLedgerItem;
  data: WorkDiagnosticsData;
  now: number;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onRetried: () => void;
}) {
  const byError = new Map<string, Failure[]>();
  for (const failure of item.failures) {
    const list = byError.get(failure.error) ?? [];
    list.push(failure);
    byError.set(failure.error, list);
  }
  const hiddenCount = Math.max(0, item.count - item.failures.length);

  return (
    <SidePanel
      label={`${item.title} details`}
      eyebrow={item.sourceLabel}
      title={item.title}
      code={item.key}
      onClose={onClose}
      onPrev={onPrev}
      onNext={onNext}
    >
      <Stack gap="md" className="p-3">
        <Facts
          layout="list"
          facts={[
            {
              label: "Work state",
              value: (
                <StateBadge
                  option={{ label: item.statusLabel, stage: item.stage }}
                  phase={item.phase}
                  reason={item.workState}
                />
              ),
            },
            { label: "Assessment", value: item.healthLabel },
            {
              label: "Affected",
              value: `${item.countAtLeast ? "At least " : ""}${formatCount(item.count)}`,
              className: "font-mono tabular-nums",
            },
            ...(item.oldestAt
              ? [
                  {
                    label: "Oldest item",
                    value: `${ago(item.oldestAt, now)} (${formatInstant(item.oldestAt, "timestampExact")})`,
                    className: "font-mono tabular-nums",
                  },
                ]
              : []),
            {
              label: "Observed at",
              value: formatInstant(data.observedAt, "timestampExact"),
              className: "font-mono tabular-nums",
            },
            ...(data.quietHoursActive !== undefined
              ? [
                  {
                    label: "Quiet hours",
                    value: data.quietHoursActive
                      ? data.quietHoursUntil
                        ? `Active until ${formatInstant(data.quietHoursUntil, "clock")} PT`
                        : "Active"
                      : "Inactive (live reads)",
                  },
                ]
              : []),
          ]}
        />

        {item.category === "recompute" && item.recompute ? (
          <Stack gap="sm">
            <p className="text-xs text-muted-foreground">
              Read-only view of captured source writes awaiting projection
              drain. Opening this inspector never triggers a drain or repair.
            </p>
            {item.recompute.pendingTables.length > 0 ? (
              <Panel tone="muted" caption="Dirty tables awaiting drain">
                <ul className="divide-y divide-hairline-soft">
                  {item.recompute.pendingTables.map((row) => (
                    <li
                      key={row.table}
                      className="flex items-center justify-between gap-3 py-1 text-xs"
                    >
                      <span className="font-mono text-foreground">
                        {row.table}
                      </span>
                      <span className="font-mono text-muted-foreground tabular-nums">
                        {formatCount(row.rows)} rows · oldest{" "}
                        {formatDuration(row.oldestAgeMs)}
                      </span>
                    </li>
                  ))}
                </ul>
              </Panel>
            ) : null}
            {item.recompute.sweepsKnown === false &&
            (item.recompute.queuedSweeps ?? 0) > 0 ? (
              <p className="text-xs text-muted-foreground">
                {formatCount(item.recompute.queuedSweeps ?? 0)} sweep requests
                queued in Postgres; CronGate is unavailable so live sweep
                activity cannot be verified.
              </p>
            ) : null}
            {item.recompute.waitingSweepTargets.length > 0 ? (
              <Panel
                tone="muted"
                caption="Queued sweep targets awaiting pickup"
              >
                <ul className="divide-y divide-hairline-soft">
                  {item.recompute.waitingSweepTargets.map((sweep) => (
                    <li
                      key={sweep.target}
                      className="flex items-center justify-between gap-3 py-1 text-xs"
                    >
                      <span className="font-mono text-foreground">
                        {sweep.target}
                      </span>
                      <span className="font-mono text-muted-foreground tabular-nums">
                        {formatCount(sweep.requests)} req · oldest{" "}
                        {formatDuration(sweep.oldestAgeMs)}
                      </span>
                    </li>
                  ))}
                </ul>
              </Panel>
            ) : null}
          </Stack>
        ) : item.category === "integrity" ? (
          <p className="text-xs text-muted-foreground">
            Standing data-integrity findings detected across household records.
            Review individual records in Problems. Navigation here is read-only.
          </p>
        ) : (
          <Stack gap="sm">
            {hiddenCount > 0 ? (
              <p className="text-xs text-muted-foreground">
                {item.failures.length > 0
                  ? `Showing the ${formatCount(item.failures.length)} oldest visible item${item.failures.length === 1 ? "" : "s"} of ${item.countAtLeast ? "at least " : ""}${formatCount(item.count)} in this group (100-item sample cap).`
                  : "Items in this group fall outside the 100 oldest visible sample cap."}
              </p>
            ) : null}
            {[...byError].map(([error, failures]) => (
              <ErrorGroup
                key={error}
                error={error}
                failures={failures}
                onRetried={onRetried}
              />
            ))}
          </Stack>
        )}
      </Stack>
    </SidePanel>
  );
}

/**
 * Impact-sorted Orchard hairline ledger across Runs, provider gates, standing
 * integrity checks, and derived projection lag, paired with a floating detail
 * inspector (and phone detent sheet). Strictly read-only aside from the
 * existing blocked-provider clear action.
 */
export function ImpactLedger({
  data,
  now,
  isError,
  error,
  isFetching,
  onRefetch,
  focus,
  onFocusChange,
}: {
  data: WorkDiagnosticsData;
  now: number;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
  onRefetch: () => void;
  focus?: string;
  onFocusChange?: (next: string | null) => void;
}) {
  const [localFocus, setLocalFocus] = useState<string | null>(null);
  const selectedKey = onFocusChange ? (focus ?? null) : localFocus;
  const setSelectedKey = (next: string | null) => {
    if (onFocusChange) onFocusChange(next);
    else setLocalFocus(next);
  };
  const rowButtonsRef = useRef(new Map<string, HTMLButtonElement>());
  const panelFocusRef = useRef<HTMLDivElement>(null);
  const prevSelectedKeyRef = useRef<string | null>(null);
  const openedFromKeyRef = useRef<string | null>(null);

  const items = buildImpactLedgerItems(data, now);
  const selectedIndex = selectedKey
    ? items.findIndex((item) => item.key === selectedKey)
    : -1;
  const selectedItem = selectedIndex >= 0 ? items[selectedIndex]! : null;
  const invalidFocus = Boolean(selectedKey && !selectedItem);

  useEffect(() => {
    const prevKey = prevSelectedKeyRef.current;
    const nextKey = selectedItem?.key ?? null;
    prevSelectedKeyRef.current = nextKey;
    if (!prevKey && nextKey) {
      openedFromKeyRef.current = nextKey;
      queueMicrotask(() =>
        panelFocusRef.current?.focus({ preventScroll: true }),
      );
    } else if (nextKey && prevKey !== nextKey) {
      queueMicrotask(() =>
        panelFocusRef.current?.focus({ preventScroll: true }),
      );
    } else if (!nextKey && prevKey) {
      const returnKey = openedFromKeyRef.current ?? prevKey;
      openedFromKeyRef.current = null;
      rowButtonsRef.current.get(returnKey)?.focus({ preventScroll: true });
    }
  }, [selectedItem?.key]);

  const { sources } = data;
  const unavailable = [
    ...(!sources.runsAvailable ? ["Runs"] : []),
    ...(!sources.providersAvailable ? ["provider gates"] : []),
    ...(data.derivedRecompute && !data.derivedRecompute.available
      ? ["derived projections"]
      : []),
    ...sources.unavailableIntegrityChecks.map(kindLabel),
  ];
  const partial = unavailable.length > 0;
  const totalIssues = items
    .filter((item) => item.category !== "recompute" || item.severity >= 2)
    .reduce((sum, item) => sum + item.count, 0);
  const lowerBound = partial || items.some((item) => item.countAtLeast);

  const panel = selectedItem ? (
    <div
      ref={panelFocusRef}
      tabIndex={-1}
      className="flex h-full min-h-0 w-full max-w-full min-w-0 flex-1 flex-col outline-none"
      data-impact-inspector-focus=""
    >
      <ImpactDetailPanel
        item={selectedItem}
        data={data}
        now={now}
        onClose={() => setSelectedKey(null)}
        onPrev={
          selectedIndex > 0
            ? () => setSelectedKey(items[selectedIndex - 1]!.key)
            : undefined
        }
        onNext={
          selectedIndex >= 0 && selectedIndex < items.length - 1
            ? () => setSelectedKey(items[selectedIndex + 1]!.key)
            : undefined
        }
        onRetried={onRefetch}
      />
    </div>
  ) : null;

  return (
    <FloatingInspectorLayout
      panel={panel}
      title={selectedItem?.title ?? "Impact detail"}
      onClose={() => setSelectedKey(null)}
    >
      <Section
        headingAs="h2"
        title="Impact ledger"
        count={
          totalIssues > 0 || (!partial && !isError)
            ? `${lowerBound ? "At least " : ""}${formatCount(totalIssues)}`
            : undefined
        }
        caption={`Ranked by operator impact · Observed ${formatInstant(data.observedAt, "timestampExact")}`}
      >
        {isError ? (
          <Stack gap="xs">
            <ErrorDisplay
              error={error}
              title="impact ledger refresh"
              onRetry={onRefetch}
            />
            <p className="text-xs text-muted-foreground">
              Showing last observed snapshot from{" "}
              {formatInstant(data.observedAt, "timestampExact")}.
            </p>
          </Stack>
        ) : null}
        {partial ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>Unavailable checks · {unavailable.join(", ")}</span>
            {!isError ? (
              <Button
                size="xs"
                variant="outline"
                disabled={isFetching}
                onClick={onRefetch}
              >
                Retry stuck work
              </Button>
            ) : null}
          </div>
        ) : null}
        {invalidFocus ? (
          <p className="text-xs text-muted-foreground">
            Selected item is no longer active in this ledger.
          </p>
        ) : null}
        {items.length === 0 && !partial && !isError ? (
          <EmptyState size="inline">
            {data.quietHoursActive
              ? "Nothing is stuck. Routine work is paused for quiet hours."
              : "Nothing is stuck."}
          </EmptyState>
        ) : items.length > 0 ? (
          <ul
            aria-label="Operator impact ledger"
            className="divide-y divide-hairline-soft border-y border-hairline-soft"
          >
            {items.map((item) => {
              const active = selectedItem?.key === item.key;
              return (
                <li key={item.key}>
                  <button
                    ref={(node) => {
                      if (node) rowButtonsRef.current.set(item.key, node);
                      else rowButtonsRef.current.delete(item.key);
                    }}
                    type="button"
                    aria-current={active ? "true" : undefined}
                    onClick={() => setSelectedKey(active ? null : item.key)}
                    className={cn(
                      "flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2 py-2 text-left text-sm transition-colors outline-none hover:bg-well focus-visible:ring-2 focus-visible:ring-ring",
                      active && "bg-well",
                    )}
                  >
                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">
                      <StateBadge
                        option={{
                          label: item.statusLabel,
                          stage: item.stage,
                        }}
                        phase={item.phase}
                      />
                      <span className="font-medium text-foreground">
                        {item.title}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {item.subtitle}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                      {item.countAtLeast ? "At least " : ""}
                      {formatCount(item.count)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
        {data.otherMemberStuckWork ? (
          <p className="text-xs text-muted-foreground">
            Another household member has stuck private work (details hidden by
            member scope).
          </p>
        ) : null}
      </Section>
    </FloatingInspectorLayout>
  );
}
