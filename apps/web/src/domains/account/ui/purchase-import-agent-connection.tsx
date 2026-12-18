import type { PurchaseAgentConnectionStatus } from "@cubby/schemas/purchase-import-debug";
import { useMutation, useSuspenseQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";

export function PurchaseImportAgentConnection({
  feedback,
}: {
  feedback?: PurchaseAgentConnectionStatus;
}) {
  return (
    <div className="space-y-3">
      <Description size="xs">
        Lets the private import agent finish interactive vendor imports for you.
      </Description>

      {feedback === "authorized" ? (
        <StatusText tone="positive">
          Purchase import agent authorized.
        </StatusText>
      ) : feedback === "denied" ? (
        <StatusText tone="destructive">
          Purchase import authorization was not completed.
        </StatusText>
      ) : feedback === "failed" ? (
        <StatusText tone="destructive">
          Authorization expired or could not be completed. Authorize the agent
          again.
        </StatusText>
      ) : feedback === "dispatch_failed" ? (
        <StatusText tone="destructive">
          The agent is authorized, but some work could not be dispatched. Open
          the affected run and retry dispatch.
        </StatusText>
      ) : null}
      <QuerySection
        title="Purchase import agent access"
        fallback={
          <Row
            align="center"
            justify="between"
            gap="sm"
            aria-busy
            aria-label="Checking agent access"
          >
            <Skeleton className="h-3 w-32" />
            <Skeleton className="h-8 w-32" />
          </Row>
        }
      >
        <AgentAccess />
      </QuerySection>
    </div>
  );
}

function AgentAccess() {
  const { data: access } = useSuspenseQuery(run.agentConnection.queryOptions());
  const disconnect = useMutation(
    run.disconnectAgent.mutationOptions({
      onSuccess: () => toast.success("Purchase import agent disconnected"),
    }),
  );
  return (
    <>
      {access.authorized ? (
        <Row align="center" justify="between" gap="sm" wrap>
          <span className="text-sm text-muted-foreground">
            Authorized
            {access.expiresAt ? (
              <>
                {" until "}
                <DateDisplay timestamp={access.expiresAt} />
              </>
            ) : null}
            .
          </span>
          <Button
            type="button"
            variant="outline"
            onClick={() => disconnect.mutate()}
            disabled={disconnect.isPending}
          >
            Disconnect agent
          </Button>
        </Row>
      ) : (
        <Row align="center" justify="between" gap="sm" wrap>
          <span className="text-sm text-muted-foreground">Not authorized.</span>
          <Button
            nativeButton={false}
            render={
              <a
                href="/api/import/agent/oauth/start"
                aria-label="Authorize purchase import agent"
              />
            }
          >
            Authorize agent
          </Button>
        </Row>
      )}
      {disconnect.isError ? (
        <ActionFailureNotice
          title="Couldn't disconnect the agent"
          error={disconnect.error}
        />
      ) : null}
    </>
  );
}
