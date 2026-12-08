import type { ReactNode } from "react";

import { Page } from "~/entity/page/page";
import { BackgroundWorkPage } from "~/features/activity/background-work-page";
import { WorkQueuePage } from "~/features/work-queue/work-queue-page";
import type {
  PipelinesPane,
  WorkQueueSearch,
} from "~/features/work-queue/work-queue-search";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { Picker } from "~/ui/forms/picker";
import { Stack } from "~/ui/surfaces/stack";

import { QueueSchedulerPage } from "./queue-scheduler-page";
import { ScheduledJobsSection } from "./scheduled-jobs";
import { HealthLine, StuckWork } from "./stuck-work";

const PANES = [
  { value: "overview", label: "Overview" },
  { value: "scheduler", label: "Scheduler" },
  { value: "background", label: "Background" },
  { value: "queue", label: "Queue" },
] as const satisfies readonly { value: PipelinesPane; label: string }[];

/**
 * Pipelines: the kernel pulse, every scheduled job and stuck work; open
 * background work by state; and the live work queue.
 */
export function PipelinesPage({
  search,
  renderedAt,
  onPaneChange,
}: {
  search: WorkQueueSearch;
  /** The loader's clock, so SSR and hydration print the same ages. */
  renderedAt: number;
  onPaneChange: (pane: PipelinesPane) => void;
}) {
  const pane = search.pane ?? "overview";
  const switcher = (
    <Picker
      mode="segmented"
      label="Pipelines view"
      compact
      options={PANES}
      value={pane}
      onValueChange={(value) => {
        const next = PANES.find((option) => option.value === value)?.value;
        if (next) onPaneChange(next);
      }}
    />
  );
  if (pane === "queue")
    return <WorkQueuePage search={search} paneSwitcher={switcher} />;
  if (pane === "scheduler")
    return (
      <QueueSchedulerPage paneSwitcher={switcher} renderedAt={renderedAt} />
    );
  if (pane === "background")
    return <BackgroundWorkPage paneSwitcher={switcher} />;
  return <PipelinesOverview switcher={switcher} renderedAt={renderedAt} />;
}

function PipelinesOverview({
  switcher,
  renderedAt,
}: {
  switcher: ReactNode;
  renderedAt: number;
}) {
  const now = useDisplayNow() ?? renderedAt;
  return (
    <Page
      variant="list"
      title="Pipelines"
      layout="full"
      bodyGutter="standard"
      actions={switcher}
    >
      <Stack gap="lg">
        <HealthLine now={now} />
        <ScheduledJobsSection />
        <StuckWork now={now} />
      </Stack>
    </Page>
  );
}
