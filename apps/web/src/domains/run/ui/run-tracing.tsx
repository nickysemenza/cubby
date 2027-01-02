import type { AgentConversation } from "@cubby/schemas/agent-conversation";
import { useInfiniteQuery } from "@tanstack/react-query";

import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { CF_ACCOUNT_ID } from "~/lib/cloudflare-account";
import { CLOUDFLARE_OBSERVABILITY_URL } from "~/lib/error-diagnostics";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";

function Identifier({ label, value }: { label: string; value: string }) {
  return (
    <button
      type="button"
      className="flex min-w-0 flex-wrap items-center gap-x-2 text-left hover:text-foreground"
      title={"Copy " + label}
      onClick={() => void copyTextWithToast(value, label + " copied")}
    >
      <span>{label}</span>
      <code className="break-all select-text">{value}</code>
      <CopyIcon className="size-3" />
    </button>
  );
}

function GatewayLogs({ runId }: { runId: string }) {
  const usage = useInfiniteQuery({
    queryKey: ["run", "trace-gateway-logs", runId],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      runOperations.aiUsage.call({ runId, cursor: pageParam, limit: 100 }),
    getNextPageParam: (last) => last.nextCursor,
  });
  const rows = usage.data?.pages.flatMap((page) => page.records) ?? [];
  return (
    <div className="grid min-w-0 gap-1">
      {usage.isPending && <LoadingLine label="Loading AI Gateway IDs…" />}
      {rows.map((row) =>
        row.gatewayLogId ? (
          <Identifier
            key={row.id}
            label={row.feature + " · Gateway log ID"}
            value={row.gatewayLogId}
          />
        ) : null,
      )}
      {usage.isError ? (
        <InlineLoadFailure
          title="AI Gateway IDs"
          error={usage.error}
          isRetrying={usage.isFetching}
          onRetry={() =>
            void (usage.isFetchNextPageError
              ? usage.fetchNextPage()
              : usage.refetch())
          }
        />
      ) : usage.hasNextPage ? (
        <button
          type="button"
          className="text-left underline"
          disabled={usage.isFetching}
          onClick={() => void usage.fetchNextPage()}
        >
          Load older calls
        </button>
      ) : usage.isSuccess && !rows.some((row) => row.gatewayLogId) ? (
        <span>No Gateway IDs recorded for these calls.</span>
      ) : null}
    </div>
  );
}

export function RunTracing({
  runId,
  tracing,
}: {
  runId?: string;
  tracing: NonNullable<AgentConversation["tracing"]>;
}) {
  const conversations = new Set(
    tracing.agents.flatMap((a) => (a.conversationId ? [a.conversationId] : [])),
  );
  return (
    <Disclosure trace summary="Cloudflare traces">
      <div className="grid min-w-0 gap-2 py-2 text-xs text-muted-foreground">
        {[...conversations].map((id) => (
          <Identifier key={id} label="Conversation ID" value={id} />
        ))}
        {tracing.agents.map(({ traceId, spanId, piConversationId }) => (
          <div key={traceId + spanId} className="grid min-w-0 gap-1">
            <div className="flex flex-wrap items-center gap-x-3">
              <Identifier label="Agent trace ID" value={traceId} />
              <a
                className="text-foreground underline"
                target="_blank"
                rel="noreferrer"
                href={`https://dash.cloudflare.com/${CF_ACCOUNT_ID}/agents/cubby/traces/${traceId}?tab=timeline`}
              >
                Open timeline
              </a>
            </div>
            <Identifier label="Agent span ID" value={spanId} />
            {piConversationId && (
              <Identifier label="Pi conversation ID" value={piConversationId} />
            )}
          </div>
        ))}
        {tracing.workers.length > 0 && (
          <div className="grid min-w-0 gap-1">
            <p>
              Search{" "}
              <a
                className="underline"
                target="_blank"
                rel="noreferrer"
                href={CLOUDFLARE_OBSERVABILITY_URL}
              >
                Workers logs
              </a>{" "}
              by trace ID. Cloudflare keeps a waterfall for a sample of
              requests. Other invocations can appear under the conversation ID.
            </p>
            {tracing.workers.map(({ traceId, stage }) => (
              <Identifier
                key={traceId}
                label={
                  stage === "dispatch" ? "Dispatch trace ID" : "Worker trace ID"
                }
                value={traceId}
              />
            ))}
          </div>
        )}
        {runId && <GatewayLogs runId={runId} />}
      </div>
    </Disclosure>
  );
}
