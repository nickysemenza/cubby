import type { PurchaseAgentConnectionStatus } from "@cubby/schemas/purchase-import-debug";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { toast } from "sonner";

import { UnlinkedMemberNotice } from "~/domains/account/ui/settings-member-scope";
import type { MemberTarget } from "~/domains/ledger-party/ui/member-scope";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";

export function PurchaseImportAgentConnection({
  feedback,
  target,
  compact = false,
}: {
  feedback?: PurchaseAgentConnectionStatus;
  target?: MemberTarget;
  compact?: boolean;
}) {
  const isOther = Boolean(target && !target.isSelf);
  if (isOther && target && !target.userId) {
    return <UnlinkedMemberNotice member={target} />;
  }
  return (
    <div className="space-y-3">
      {!compact ? (
        <Description size="xs">
          The private import agent can finish interactive vendor imports and
          group photos into items for your review.
        </Description>
      ) : null}

      {!isOther && feedback === "authorized" ? (
        <StatusText tone="positive">Import agent authorized.</StatusText>
      ) : !isOther && feedback === "denied" ? (
        <StatusText tone="destructive">
          Import agent authorization was not completed.
        </StatusText>
      ) : !isOther && feedback === "failed" ? (
        <StatusText tone="destructive">
          Authorization expired or could not be completed. Authorize the agent
          again.
        </StatusText>
      ) : !isOther && feedback === "dispatch_failed" ? (
        <StatusText tone="destructive">
          The agent is authorized, but some work could not be dispatched. Open
          the affected run and retry dispatch.
        </StatusText>
      ) : null}
      <QuerySection
        title="Import agent access"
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
        <AgentAccess target={target} />
      </QuerySection>
    </div>
  );
}

function AgentAccess({ target }: { target?: MemberTarget }) {
  const queryClient = useQueryClient();
  const isOther = Boolean(target && !target.isSelf);
  const memberInput =
    isOther && target ? { member: target.shortcode } : undefined;
  const accessQuery = run.agentConnection.queryOptions(memberInput);
  const { data: access } = useSuspenseQuery(accessQuery);
  const disconnect = useMutation(
    run.disconnectAgent.mutationOptions({
      onSuccess: (next) => {
        queryClient.setQueryData(accessQuery.queryKey, next);
        toast.success(
          isOther && target
            ? `Disconnected ${target.name}'s import agent`
            : "Import agent disconnected",
        );
      },
    }),
  );
  return (
    <>
      {access.authorized ? (
        <Row align="center" justify="between" gap="sm" wrap>
          <span className="text-sm text-muted-foreground">
            {isOther
              ? "Authorized until disconnected."
              : "Authorized until you disconnect it."}
          </span>
          <Button
            type="button"
            variant="outline"
            onClick={() => disconnect.mutate(memberInput)}
            disabled={disconnect.isPending}
          >
            Disconnect agent
          </Button>
        </Row>
      ) : isOther && target ? (
        <StatusText>
          Not authorized. Sign in as {target.name} to authorize their import
          agent.
        </StatusText>
      ) : (
        <Row align="center" justify="between" gap="sm" wrap>
          <span className="text-sm text-muted-foreground">Not authorized.</span>
          <Button
            nativeButton={false}
            render={
              <a
                aria-label="Authorize agent"
                href="/api/import/agent/oauth/start"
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
