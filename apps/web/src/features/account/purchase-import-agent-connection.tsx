import type { PurchaseAgentConnectionStatus } from "@cubby/schemas/purchase-import-debug";
import { getErrorMessage } from "@cubby/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { formatTimestamp } from "~/lib/date-format";
import { useSectionDigest } from "~/ui/data-table/detail-section-state";
import { Row } from "~/ui/layout/row";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/text/description";
import { StatusText } from "~/ui/text/status-text";

export function PurchaseImportAgentConnection({
  feedback,
}: {
  feedback?: PurchaseAgentConnectionStatus;
}) {
  const access = useQuery(run.agentConnection.queryOptions());
  useSectionDigest(
    access.data === undefined
      ? undefined
      : access.data.authorized
        ? "Authorized"
        : "Not authorized",
  );
  const disconnect = useMutation(
    run.disconnectAgent.mutationOptions({
      onSuccess: () => toast.success("Purchase import agent disconnected"),
    }),
  );
  return (
    <div className="space-y-3">
      <Description size="xs">
        Authorize the private agent to continue an interactive vendor import on
        your behalf.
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
      {access.isLoading ? (
        <StatusText>Checking agent access…</StatusText>
      ) : access.isError ? (
        <StatusText tone="destructive">
          {getErrorMessage(access.error)}
        </StatusText>
      ) : access.data?.authorized ? (
        <Row align="center" justify="between" gap="sm" wrap>
          <span className="text-sm text-muted-foreground">
            Authorized
            {access.data.expiresAt
              ? ` until ${formatTimestamp(access.data.expiresAt)}`
              : ""}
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
        <StatusText tone="destructive">
          {getErrorMessage(disconnect.error)}
        </StatusText>
      ) : null}
    </div>
  );
}
