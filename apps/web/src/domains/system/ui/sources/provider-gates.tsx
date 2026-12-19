import type {
  ProviderGateState,
  ProviderGateStatus,
} from "@cubby/schemas/provider-gate";
import { useMutation } from "@tanstack/react-query";
import { cn } from "cn";
import { useState } from "react";

import {
  formatCountdown,
  useSecondClock,
} from "~/domains/run/ui/run-health-model";
import { maintenance } from "~/integrations/tanstack-query/generated/domains/maintenance.gen";
import { formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button } from "~/ui/primitives/button";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  earliestUnblockMs,
  GATE_STATUS_LABEL,
  gateCountdown,
  hasFutureUnblock,
  isBlockedGate,
} from "./provider-gate-model";

const MONO = "font-mono tabular-nums whitespace-nowrap";
const NUM = `${MONO} text-right`;

const GATE_BADGE = {
  open: { stage: "done", phase: "finished" },
  rate_limited: { stage: "waiting", phase: "active" },
  quiet_hours: { stage: "waiting", phase: "active" },
  funding: { stage: "waiting", phase: "active" },
  disconnected: { stage: "ended", phase: "finished" },
} as const satisfies Record<
  ProviderGateStatus,
  { stage: "done" | "waiting" | "ended"; phase: "finished" | "active" }
>;

function GateStatusBadge({ gate }: { gate: ProviderGateState }) {
  const badge = GATE_BADGE[gate.status];
  return (
    <StateBadge
      option={{ label: GATE_STATUS_LABEL[gate.status], stage: badge.stage }}
      phase={badge.phase}
    />
  );
}

/** A figure that turns warning-coloured once it is non-zero. */
const warnWhenSet = (value: number) => (
  <span className={cn(value > 0 && "text-warning")}>{formatCount(value)}</span>
);

/**
 * Every provider gate in one table: the generic view of who is holding
 * background work back and until when. Provider-specific detail (Shop's sync
 * windows) renders as its own section beneath, framed by the gate above.
 */
export function ProviderGatesPanel({
  gates,
}: {
  gates: readonly ProviderGateState[];
}) {
  const clearGate = useMutation(
    maintenance.clearProviderGate.mutationOptions(),
  );
  const [mountedAt] = useState(Date.now);
  const ticking = hasFutureUnblock(gates, useDisplayNow() ?? mountedAt);
  const now = useSecondClock(ticking);
  if (!gates.length) return null;
  const open = gates.filter((gate) => gate.status === "open");
  const blocked = gates.filter(isBlockedGate);
  const disconnected = gates.filter((gate) => gate.status === "disconnected");
  const earliest = earliestUnblockMs(gates, now);
  const earliestAt =
    earliest === null ? null : new Date(earliest).toISOString();
  return (
    <Section
      headingAs="h2"
      title="Provider gates"
      count={gates.length}
      caption="A gate holds background work while a provider refuses, sleeps or waits on funding. Waiting Runs resume when it opens."
    >
      <Stack gap="md">
        <Facts
          layout="inline"
          facts={[
            {
              label: "Open gates",
              value: formatCount(open.length),
              className: MONO,
            },
            {
              label: "Blocked gates",
              value: formatCount(blocked.length),
              className: MONO,
              tone: blocked.length ? "warning" : undefined,
            },
            ...(disconnected.length > 0
              ? [
                  {
                    label: "Disconnected",
                    value: formatCount(disconnected.length),
                    className: MONO,
                    tone: "muted" as const,
                  },
                ]
              : []),
            {
              label: "Next unblock",
              value:
                earliestAt === null ? (
                  <span className="text-muted-foreground">None pending</span>
                ) : (
                  <span title={formatInstant(earliestAt, "dateShortTime")}>
                    {formatInstant(earliestAt, "clock")} (
                    {formatCountdown(earliest ?? now, now)})
                  </span>
                ),
              className: MONO,
            },
            {
              label: "Waiting Runs",
              value: formatCount(
                gates.reduce((sum, gate) => sum + gate.waitingRunCount, 0),
              ),
              className: MONO,
            },
          ]}
        />
        <StaticTable
          rows={gates}
          rowKey={(gate) => gate.gateKey}
          aria-label="Provider gates"
          className="min-w-3xl"
          columns={[
            {
              id: "gate",
              header: "Gate",
              rowHeader: true,
              cell: (gate) => (
                <span
                  className={cn(!gate.connected && "text-muted-foreground")}
                >
                  {gate.label}
                </span>
              ),
            },
            {
              id: "status",
              header: "Status",
              cell: (gate) => <GateStatusBadge gate={gate} />,
            },
            {
              id: "until",
              header: "Unblocks",
              cellClassName: MONO,
              cell: (gate) => {
                const countdown = gateCountdown(gate, now);
                if (!gate.blockedUntil || !countdown)
                  return <span className="text-muted-foreground">—</span>;
                return (
                  <span
                    title={formatInstant(gate.blockedUntil, "timestampExact")}
                  >
                    {formatInstant(gate.blockedUntil, "clock")} ({countdown})
                  </span>
                );
              },
            },
            {
              id: "upstream429Count",
              header: "429s",
              headClassName: "text-right",
              cellClassName: NUM,
              cell: (gate) => warnWhenSet(gate.upstream429Count),
            },
            {
              id: "localDeferralCount",
              header: "Deferred",
              headClassName: "text-right",
              cellClassName: NUM,
              cell: (gate) => formatCount(gate.localDeferralCount),
            },
            {
              id: "waitingRunCount",
              header: "Waiting runs",
              headClassName: "text-right",
              cellClassName: NUM,
              cell: (gate) => formatCount(gate.waitingRunCount),
            },
            {
              id: "streak",
              header: "Streak",
              headClassName: "text-right",
              cellClassName: NUM,
              cell: (gate) => formatCount(gate.streak),
            },
            {
              id: "lastErrorDetail",
              header: "Last error",
              cellClassName: "max-w-64 text-muted-foreground",
              cell: (gate) =>
                gate.lastErrorDetail ? (
                  <span
                    className="block truncate font-mono text-xs"
                    title={gate.lastErrorDetail}
                  >
                    {gate.lastErrorDetail}
                  </span>
                ) : (
                  "—"
                ),
            },
            {
              id: "action",
              header: "",
              cellClassName: "whitespace-nowrap text-right",
              cell: (gate) =>
                gate.status === "rate_limited" ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      clearGate.isPending &&
                      clearGate.variables?.gateKey === gate.gateKey
                    }
                    onClick={() => clearGate.mutate({ gateKey: gate.gateKey })}
                  >
                    Retry now
                  </Button>
                ) : null,
            },
          ]}
        />
      </Stack>
    </Section>
  );
}
