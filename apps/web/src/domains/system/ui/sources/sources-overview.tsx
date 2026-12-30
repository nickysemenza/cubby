import type { SourcesOverview } from "@cubby/schemas/observability";
import { useMemo } from "react";

import {
  HouseholdTag,
  type MemberScope,
  useMemberScope,
} from "~/domains/ledger-party/ui/member-scope";
import { ImpactLedger } from "~/domains/system/ui/impact-ledger";
import { formatCompactCurrency, formatCount } from "~/lib/number-format";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import { type KeyNumber, KeyNumbers } from "~/ui/domain/key-numbers";
import { Button } from "~/ui/primitives/button";
import { Stack } from "~/ui/surfaces/stack";

import { isBlockedGate } from "./provider-gate-model";
import { gateOwner } from "./source-member-scope";
import {
  sourceIdForDiagnosticKind,
  sourceIdForFocusKey,
  type SourceId,
  type WorkDiagnosticsData,
} from "./source-recovery-model";
import { SourceTelemetry } from "./source-telemetry";
import type { SourcesView } from "./sources-search";
import { UnifiedSourcesList } from "./unified-sources-list";

type Data = NonNullable<SourcesOverview["data"]>;

/** A figure's context line, tagged when the figure covers the household. */
const context = (text: string, household: boolean) =>
  household ? (
    <span className="inline-flex flex-wrap items-center gap-x-1.5">
      {text}
      <HouseholdTag />
    </span>
  ) : (
    text
  );

/** The four headline figures for whoever is on screen. */
function overviewFigures(data: Data, scope: MemberScope): KeyNumber[] {
  const mine = scope.showToggle && !scope.isBoth ? scope.selfMember : null;
  const householdPart = (count: number) =>
    mine && count > 0 ? [`${formatCount(count)} household`] : [];

  const gates = data.providerGates.filter((gate) =>
    scope.includes(gateOwner(gate)),
  );
  const blocked = gates.filter(isBlockedGate).length;
  const open = gates.filter((gate) => gate.status === "open").length;
  const disconnected = gates.filter(
    (gate) => gate.status === "disconnected",
  ).length;

  const ownMail = mine
    ? data.mailByMember?.find((entry) => entry.ledgerPartyId === mine.shortcode)
    : undefined;
  const funnel = ownMail?.funnel ?? data.globalEmailFunnel;
  const queue = ownMail?.queue ?? data.mailImportQueue;

  const recovery = data.orderRecoveryInbox.filter(
    ({ ledgerPartyIds }) =>
      !ledgerPartyIds?.length || ledgerPartyIds.some(scope.includes),
  );
  // An older snapshot does not say whose each lead is.
  const recoveryUnsplit = recovery.some(
    ({ ledgerPartyIds }) => ledgerPartyIds === undefined,
  );
  const recoveryCents = recovery.reduce(
    (sum, item) => sum + item.totalCents,
    0,
  );

  return [
    {
      id: "gates",
      label: "Provider access",
      value:
        blocked > 0
          ? `${formatCount(blocked)} blocked`
          : `${formatCount(open)} open`,
      tone: blocked > 0 ? "warning" : open > 0 ? "positive" : "muted",
      context: [
        ...(blocked > 0 ? [`${formatCount(open)} open`] : []),
        ...(disconnected > 0
          ? [`${formatCount(disconnected)} disconnected`]
          : []),
        `${formatCount(gates.length)} total`,
        ...householdPart(gates.filter((gate) => !gateOwner(gate)).length),
      ].join(" · "),
    },
    {
      id: "email-linked",
      label: "Emails linked",
      value: `${formatCount(funnel.linked)} / ${formatCount(funnel.related)}`,
      tone: funnel.failed > 0 ? "warning" : undefined,
      context: context(
        `${formatCount(funnel.failed)} failed · ${formatCount(queue.readyToImport)} ready`,
        mine !== null && !ownMail,
      ),
    },
    {
      id: "convergence",
      label: "3-way matched",
      value: `${formatCount(data.purchaseConvergence.threeWayMatched)} / ${formatCount(data.purchaseConvergence.total)}`,
      context: context(
        `${formatCount(data.purchaseConvergence.missingEvidence)} missing evidence`,
        true,
      ),
    },
    {
      id: "recovery",
      label: "Order recovery",
      value: formatCount(recovery.length),
      tone: recovery.length > 0 ? "warning" : "positive",
      context: context(
        recovery.length === 0
          ? "All leads matched"
          : [
              recoveryCents > 0
                ? `${formatCompactCurrency(recoveryCents / 100)} recoverable value`
                : "Value unavailable",
              ...(recoveryUnsplit
                ? []
                : householdPart(
                    recovery.filter((item) => !item.ledgerPartyIds?.length)
                      .length,
                  )),
            ].join(" · "),
        mine !== null && recoveryUnsplit,
      ),
    },
  ];
}

/** Every day any source's history covers, so one cursor reads them all. */
function activityPeriods(data: Data): string[] {
  return [
    ...new Set(
      [
        ...(data.mailByMember ?? []),
        ...(data.sourceDaysByMember ?? []),
        { days: data.activityHistory ?? [] },
        ...Object.values(data.receiptHistory ?? {}).map((days) => ({ days })),
      ].flatMap(({ days }) => days.map(({ day }) => day)),
    ),
  ].sort();
}

/** Filter diagnostics down to household-wide items not already hosted in a Source row. */
function unmappedDiagnostics(
  diagnostics: WorkDiagnosticsData,
): WorkDiagnosticsData {
  return {
    ...diagnostics,
    groups: diagnostics.groups.filter(
      (group) =>
        group.type === "integrity" ||
        sourceIdForDiagnosticKind(group.kind) === null,
    ),
    failures: diagnostics.failures.filter(
      (failure) =>
        failure.target.type === "scope" ||
        sourceIdForDiagnosticKind(failure.kind) === null,
    ),
  };
}

function hasUnmappedRecovery(
  diagnostics: WorkDiagnosticsData,
  nonSourceFocus: string | undefined,
): boolean {
  if (nonSourceFocus) return true;
  if (diagnostics.groups.length > 0) return true;
  if (diagnostics.otherMemberStuckWork) return true;
  if (
    !diagnostics.sources.runsAvailable ||
    !diagnostics.sources.providersAvailable ||
    diagnostics.sources.unavailableIntegrityChecks.length > 0
  ) {
    return true;
  }
  const recompute = diagnostics.derivedRecompute;
  if (recompute && !recompute.available) return true;
  return Boolean(
    recompute &&
    (recompute.health !== "ok" ||
      recompute.pendingWrites > 0 ||
      recompute.waitingSweeps > 0 ||
      recompute.runningSweeps > 0 ||
      (recompute.queuedSweeps ?? 0) > 0),
  );
}

/** What needs attention, then every source with its daily history. */
export function SourcesOverviewTab({
  data,
  sourceStatuses,
  diagnostics,
  diagnosticsError,
  diagnosticsErrorObj,
  diagnosticsFetching,
  onRefetchOverview,
  onRefetchDiagnostics,
  selectedSource,
  focus,
  onSelectSource,
  onFocusChange,
  onOpenView,
}: {
  data: Data;
  sourceStatuses: SourcesOverview["sourceStatuses"];
  diagnostics: WorkDiagnosticsData | undefined;
  diagnosticsError: boolean;
  diagnosticsErrorObj: unknown;
  diagnosticsFetching: boolean;
  onRefetchOverview: () => void;
  onRefetchDiagnostics: () => void;
  selectedSource?: string;
  focus?: string;
  onSelectSource?: (next: SourceId | null) => void;
  onFocusChange?: (next: string | null) => void;
  onOpenView?: (view: SourcesView) => void;
}) {
  const scope = useMemberScope();
  const figures = useMemo(() => overviewFigures(data, scope), [data, scope]);

  const nonSourceFocus =
    focus && sourceIdForFocusKey(focus) === null ? focus : undefined;
  const otherRecovery = useMemo(
    () => (diagnostics ? unmappedDiagnostics(diagnostics) : undefined),
    [diagnostics],
  );
  const showOtherRecovery = Boolean(
    otherRecovery && hasUnmappedRecovery(otherRecovery, nonSourceFocus),
  );

  const cursorPeriods = useMemo(() => activityPeriods(data), [data]);

  return (
    <SeriesCursorProvider periods={cursorPeriods}>
      <Stack gap="lg">
        <KeyNumbers layout="strip" label="Sources summary" items={figures} />
        {diagnosticsError && (!diagnostics || !showOtherRecovery) ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              {diagnostics
                ? "Live Run and provider recovery refresh failed; showing retained diagnostics."
                : "Live Run and provider recovery diagnostics are temporarily unavailable."}
            </span>
            <Button
              size="xs"
              variant="outline"
              disabled={diagnosticsFetching}
              onClick={onRefetchDiagnostics}
            >
              Retry recovery diagnostics
            </Button>
          </div>
        ) : null}
        <UnifiedSourcesList
          data={data}
          sourceStatuses={sourceStatuses}
          diagnostics={diagnostics}
          selectedSource={selectedSource}
          focusKey={focus}
          onSelectSource={onSelectSource}
          onOpenView={onOpenView}
          onRefetchOverview={onRefetchOverview}
          onRefetchDiagnostics={onRefetchDiagnostics}
        />
        {showOtherRecovery && otherRecovery ? (
          <ImpactLedger
            title="Other household recovery"
            data={otherRecovery}
            now={Date.parse(otherRecovery.observedAt)}
            isError={diagnosticsError}
            error={diagnosticsErrorObj}
            isFetching={diagnosticsFetching}
            onRefetch={onRefetchDiagnostics}
            focus={nonSourceFocus}
            onFocusChange={onFocusChange}
          />
        ) : null}
        {data.receiptHistory ? (
          <SourceTelemetry history={data.receiptHistory} />
        ) : null}
      </Stack>
    </SeriesCursorProvider>
  );
}
