import type { BackgroundOverviewData } from "@cubby/schemas/background-overview";
import { AGENT_AUTHORIZATION_WAIT } from "@cubby/schemas/import-run-agent";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { AuthorizeAgentLink } from "~/domains/run/ui/authorize-agent-link";
import { canClearProviderBlock } from "~/domains/system/ui/sources/provider-gate-model";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { maintenance } from "~/integrations/tanstack-query/generated/domains/maintenance.gen";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Section } from "~/ui/surfaces/section";

export function StuckItemsSection({
  stuck,
  providerGates,
  quietHoursActive,
  onClearedGate,
}: {
  stuck: BackgroundOverviewData["stuck"];
  providerGates: readonly ProviderGateState[];
  quietHoursActive: boolean;
  onClearedGate: () => void;
}) {
  const now = useDisplayNow();
  const clearGate = useMutation(
    maintenance.clearProviderGate.mutationOptions({
      onSuccess: onClearedGate,
      onError: (error: Error) =>
        showErrorToast(error, "Couldn't clear expired block"),
    }),
  );

  const gateByKey = new Map(
    providerGates.map((gate) => [gate.gateKey, gate] as const),
  );

  return (
    <Section
      headingAs="h2"
      title="Stuck items"
      count={formatCount(stuck.totalCount)}
    >
      <div className="overflow-hidden rounded-sheet bg-sheet shadow-sheet">
        {stuck.items.length === 0 ? (
          <div className="px-4 py-4">
            <EmptyState size="inline">
              {quietHoursActive
                ? "Nothing is stuck. Routine work is paused for quiet hours."
                : "Nothing is stuck."}
            </EmptyState>
          </div>
        ) : (
          <RecordPillHost host="prose">
            <ul
              aria-label="Stuck work items"
              className="divide-y divide-border"
            >
              {stuck.items.map((item, idx) => {
                const isProvider = item.kind.startsWith("provider:");
                const gateKey = isProvider
                  ? item.kind.slice("provider:".length)
                  : null;
                const gate = gateKey ? gateByKey.get(gateKey) : undefined;
                const canClear =
                  !quietHoursActive &&
                  gate !== undefined &&
                  now !== undefined &&
                  canClearProviderBlock({
                    status: gate.status,
                    blockedUntil: gate.blockedUntil,
                    nowMs: now,
                  });

                return (
                  <li
                    key={`${item.kind}:${item.runId ?? idx}`}
                    className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-sm"
                  >
                    <div className="flex min-w-0 flex-auto flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <StateBadge
                          option={{
                            label: isProvider ? "Blocked" : "Stuck",
                            stage: "stuck",
                          }}
                          phase="needs"
                        />
                        <span className="font-medium text-foreground">
                          {item.subject}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {item.goalLabel}
                        </span>
                      </div>
                      <p className="text-xs text-foreground-secondary">
                        {item.reason}{" "}
                        {item.reason === AGENT_AUTHORIZATION_WAIT &&
                        item.controlledByViewer ? (
                          <AuthorizeAgentLink />
                        ) : null}
                      </p>
                      {item.error ? (
                        <p className="font-mono text-2xs break-words text-muted-foreground">
                          {item.error}
                        </p>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {item.runId ? (
                        <EntityRefLink entity="run" id={item.runId} />
                      ) : null}
                      {canClear && gateKey ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={clearGate.isPending}
                          onClick={() => clearGate.mutate({ gateKey })}
                        >
                          Clear expired block
                        </Button>
                      ) : null}
                      <span
                        className="font-mono text-2xs text-muted-foreground tabular-nums"
                        title={formatInstant(item.at, "timestampExact")}
                      >
                        {now === undefined
                          ? formatInstant(item.at, "dateShortTime")
                          : formatCompactRelative(item.at, now)}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          </RecordPillHost>
        )}

        {stuck.totalCount > stuck.items.length ? (
          <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
            Showing {formatCount(stuck.items.length)} of{" "}
            {formatCount(stuck.totalCount)}.{" "}
            <Link to="/system/runs" className="text-link hover:underline">
              Open Runs
            </Link>
          </p>
        ) : null}
        {stuck.otherMemberStuckWork ? (
          <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
            Another household member has stuck private work. Details belong to
            that member.
          </p>
        ) : null}
      </div>
    </Section>
  );
}
