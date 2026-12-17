import { BackgroundWorkPage } from "~/domains/activity/ui/background-work-page";
import type {
  PipelinesView,
  WorkQueueSearch,
} from "~/domains/work-queue/ui/work-queue-search";
import { Page } from "~/entity/page/page";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { Picker } from "~/ui/forms/picker";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { Stack } from "~/ui/surfaces/stack";

import { ScheduledJobsSection } from "./scheduled-jobs";
import { HealthLine, StuckWork } from "./stuck-work";

const SystemMap = browserOnlyLazy(
  import.meta.env.SSR ? null : () => import("./system-map"),
  () => <output>Loading system map…</output>,
);

const VIEWS = [
  { value: "overview", label: "Overview" },
  { value: "queue", label: "Queue" },
  { value: "map", label: "Map" },
] as const satisfies readonly { value: PipelinesView; label: string }[];

/**
 * Pipelines: the pulse, every scheduled job and stuck work; and open
 * background queue work by state.
 */
export function PipelinesPage({
  search,
  renderedAt,
  onViewChange,
  onFocusChange,
}: {
  search: WorkQueueSearch;
  /** The loader's clock, so SSR and hydration print the same ages. */
  renderedAt: number;
  onViewChange: (view: PipelinesView) => void;
  onFocusChange?: (focus: string | null) => void;
}) {
  const view: PipelinesView = search.view ?? "overview";
  const now = useDisplayNow() ?? renderedAt;

  return (
    <Page
      variant="list"
      deferredBody
      title="Pipelines"
      layout="full"
      bodyGutter="standard"
    >
      <Stack gap="lg">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Picker
            mode="segmented"
            label="Pipelines view"
            compact
            options={VIEWS}
            value={view}
            onValueChange={(value) => {
              const next = VIEWS.find(
                (option) => option.value === value,
              )?.value;
              if (next) onViewChange(next);
            }}
          />
        </div>
        {view === "map" ? (
          <SystemMap />
        ) : view === "queue" ? (
          <BackgroundWorkPage />
        ) : (
          <>
            <HealthLine now={now} />
            <StuckWork
              now={now}
              focus={search.focus}
              onFocusChange={onFocusChange}
            />
            <ScheduledJobsSection />
          </>
        )}
      </Stack>
    </Page>
  );
}
