import { useQuery } from "@tanstack/react-query";

import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import {
  timingResponseSchema,
  type TimingResponse,
} from "~/lib/perf/timing.contract";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { RefreshIcon } from "~/ui/icons/refresh.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Spinner } from "~/ui/primitives/spinner";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

export function CalendarFeedInspectorCard({
  headingAs = "h3",
}: {
  headingAs?: "h2" | "h3" | "h4";
} = {}) {
  // The Durable Object is read only on request.
  const { data, error, isFetching, isFetched, refetch } = useQuery({
    ...calendar.inspectFeed.queryOptions(),
    enabled: false,
  });
  const json = data ? JSON.stringify(data, null, 2) : null;
  const clearWrite = useActionMutation({
    mutationFn: calendar.clearUncertainWrite.mutationOptions,
    success: (result) =>
      result.cleared
        ? "Uncertain write cleared"
        : `Uncertain write still waiting on ${result.waitingFor}`,
    onSuccess: async (result) => {
      if (result.cleared) await refetch();
    },
    error: "The uncertain write could not be cleared. Try again.",
  });

  return (
    <Section
      title="Calendar state"
      headingAs={headingAs}
      compact
      caption="Durable Object metadata only. Credentials and calendar contents are omitted; jurisdiction is not the active colo."
      actions={
        <>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => void refetch()}
            disabled={isFetching}
          >
            {isFetching ? (
              <Spinner size="sm" />
            ) : (
              <RefreshIcon className="size-3" />
            )}
            {isFetching ? "Reading…" : isFetched ? "Refresh" : "Read state"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!json}
            onClick={() => {
              if (!json) return;
              void copyTextWithToast(json, "Calendar feed state copied");
            }}
          >
            <CopyIcon className="size-3" />
            Copy JSON
          </Button>
        </>
      }
    >
      {error ? (
        <InlineLoadFailure
          title="calendar state"
          error={error}
          isRetrying={isFetching}
          onRetry={() => void refetch()}
        />
      ) : json ? (
        <Stack gap="md">
          {data?.caldav?.uncertainWrites.map((write) => (
            <Stack key={`${write.collection}/${write.filename}`} gap="xs">
              <Description as="p" size="xs">
                Uncertain write: {write.collection}/{write.filename}
                {write.shortcode ? (
                  <>
                    {" "}
                    (<ShortcodeProse>{write.shortcode}</ShortcodeProse>)
                  </>
                ) : null}
                . Check this record in Cubby before clearing. Clearing only
                unblocks calendar edits; it never repeats or deletes a change.
              </Description>
              <Button
                variant="outline"
                size="xs"
                disabled={clearWrite.isPending}
                onClick={() =>
                  clearWrite.mutate({
                    collection: write.collection,
                    filename: write.filename,
                  })
                }
              >
                Clear uncertain write
              </Button>
            </Stack>
          ))}
          <pre className="max-h-[32rem] overflow-auto rounded-well bg-well p-4 font-mono text-xs">
            {json}
          </pre>
        </Stack>
      ) : (
        <Description as="p" size="xs">
          {isFetching
            ? "Reading calendar state…"
            : isFetched
              ? "No state returned."
              : "Not read yet."}
        </Description>
      )}
    </Section>
  );
}

export function LatencyProbeCard({
  headingAs = "h3",
}: {
  headingAs?: "h2" | "h3" | "h4";
} = {}) {
  const { data, error, isFetching, refetch, dataUpdatedAt } =
    useQuery<TimingResponse>({
      // Raw fetch of `/api/debug/timing` (not an operation), so it owns its
      // key rather than deriving one.
      queryKey: ["debug", "timing"] as const,
      queryFn: async () => {
        const res = await fetch("/api/debug/timing");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return timingResponseSchema.parse(await res.json());
      },
      // The check calls the USDA API and UPC lookup: it runs only on request.
      enabled: false,
    });

  return (
    <Section
      title="Diagnostics"
      headingAs={headingAs}
      compact
      caption="Latency of core infrastructure — database, USDA API, and UPC lookup."
      actions={
        <Button
          variant="outline"
          size="xs"
          onClick={() => refetch()}
          disabled={isFetching}
        >
          {isFetching ? "Measuring…" : data ? "Re-run" : "Measure"}
        </Button>
      }
    >
      <div className="divide-y divide-border/60">
        {error ? (
          <InlineLoadFailure
            title="timing check"
            error={error}
            isRetrying={isFetching}
            onRetry={() => void refetch()}
            className="py-4"
          />
        ) : !data ? (
          <Description as="p" size="xs" className="py-4">
            {isFetching ? "Measuring…" : "Not measured yet."}
          </Description>
        ) : (
          <>
            {data.results.map((result) => (
              <Row
                key={result.label}
                align="start"
                justify="between"
                gap="md"
                className="py-2"
              >
                <Stack gap="tight" className="min-w-0">
                  <code className="block truncate font-mono text-xs text-muted-foreground">
                    {result.label}
                  </code>
                  {result.error && (
                    <p className="text-xs text-destructive">{result.error}</p>
                  )}
                </Stack>
                <span className="shrink-0 font-mono text-sm font-medium tabular-nums">
                  {result.durationMs} ms
                </span>
              </Row>
            ))}
            <Row
              align="center"
              justify="between"
              gap="md"
              className="py-2 text-xs text-muted-foreground"
            >
              <span>
                Last run <DateDisplay timestamp={dataUpdatedAt} />
              </span>
              <span className="font-mono tabular-nums">
                total {data.totalMs} ms
              </span>
            </Row>
          </>
        )}
      </div>
    </Section>
  );
}
