import type { RecordStage as KernelStage } from "@cubby/schemas/field-provenance";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import type { SourceId } from "~/domains/system/ui/sources/source-recovery-model";
import type { SourcesView } from "~/domains/system/ui/sources/sources-search";
import { type Fact, Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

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
  sourcesView,
  sourcesSource,
}: {
  status: SourceSyncState;
  facts: readonly Fact[];
  actions?: ReactNode;
  sourcesLinkLabel?: string;
  sourcesView?: SourcesView;
  sourcesSource?: SourceId;
}) {
  const search = {
    ...(sourcesView ? { view: sourcesView } : {}),
    ...(sourcesSource ? { source: sourcesSource } : {}),
  };
  return (
    <Stack
      gap="sm"
      className="rounded-sheet border border-border/70 bg-well/30 p-3"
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
          search={search}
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
