import { type RunOut } from "@cubby/schemas/entities/run";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import type { RunDetail } from "~/contracts/run.contract";
import { runHref } from "~/entity/routing/purchase-import-links";
import { FieldEnumValue } from "~/features/fields/field-enum-value";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { Row } from "~/ui/surfaces/row";

import { runHasAgent, useAgentReviewSync } from "./agent-observation";
import {
  PARKED_POLL_MS,
  runHealthPollInterval,
  runPollInterval,
} from "./run-polling";

/** Shared live Run read for detail slots and pointers to continued work. */
export function useRun(runId: RunOut["id"]) {
  const [agentLive, setAgentLive] = useState(false);
  const query = useQuery({
    ...runOperations.work.queryOptions({ runId }),
    // The agent stream refreshes a live agent Run, so its read stays slow.
    refetchInterval: (current) => {
      const interval = runHealthPollInterval(current.state.data?.health);
      return interval === false || !agentLive
        ? interval
        : Math.max(interval, PARKED_POLL_MS);
    },
  });
  const live = useAgentReviewSync(
    query.data?.publicId ?? "",
    Boolean(
      query.data && runPollInterval(query.data, 1) && runHasAgent(query.data),
    ),
  );
  useEffect(() => setAgentLive(live), [live]);
  return query;
}

export function RunLink({
  label,
  publicId,
  status,
}: {
  label: string;
  publicId: string;
  status?: RunDetail["status"];
}) {
  return (
    <Row wrap gap="sm" align="center" justify="between" className="text-sm">
      <span className="text-muted-foreground">{label}</span>
      <Row wrap gap="sm" align="center">
        <a
          className="inline-flex items-center gap-1 font-mono text-xs text-primary hover:underline"
          href={runHref(publicId)}
          aria-label={`${label} ${publicId}`}
        >
          {publicId}
          <ArrowSquareOutIcon className="size-3" />
        </a>
        {status ? (
          <FieldEnumValue entity="run" field="status" value={status} />
        ) : null}
      </Row>
    </Row>
  );
}
