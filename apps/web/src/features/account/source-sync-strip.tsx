import type { KernelStage } from "@cubby/schemas/kernel/stage";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { type Fact, Facts } from "~/ui/records/facts";
import { StateBadge } from "~/ui/records/state-badge";

export type SourceSyncState = {
  label: string;
  stage: KernelStage;
  reason?: string;
};

/**
 * Shared observability strip for any household data source (Shop, Gmail, etc.):
 * live status badge, concise metrics row, ad-hoc sync/backfill actions, and a
 * direct link into `/system/sources`.
 */
export function SourceSyncStrip({
  status,
  facts,
  actions,
  sourcesLinkLabel = "View source log",
}: {
  status: SourceSyncState;
  facts: readonly Fact[];
  actions?: ReactNode;
  sourcesLinkLabel?: string;
}) {
  return (
    <Stack
      gap="sm"
      className="rounded-lg border border-border/70 bg-muted/30 p-3"
    >
      <Row align="center" justify="between" gap="sm" wrap>
        <StateBadge
          option={{ label: status.label, stage: status.stage }}
          phase={
            status.stage === "done" || status.stage === "ended"
              ? "finished"
              : status.stage === "needs_you"
                ? "needs"
                : "active"
          }
          reason={status.reason}
        />
        <Link
          to="/system/sources"
          search={{}}
          className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          {sourcesLinkLabel}
        </Link>
      </Row>
      {facts.length > 0 ? <Facts layout="inline" facts={facts} /> : null}
      {actions ? (
        <Row align="center" gap="sm" wrap>
          {actions}
        </Row>
      ) : null}
    </Stack>
  );
}
