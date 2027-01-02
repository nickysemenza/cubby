import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { FieldEnumValue } from "~/domains/fields/ui/field-enum-value";
import type { RunDetail } from "~/domains/run/run.contract";
import { runHref } from "~/entity/routing/purchase-import-links";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Row } from "~/ui/surfaces/row";

import { runHasAgent, useAgentReviewSync } from "./agent-observation";
import {
  PARKED_POLL_MS,
  runHealthPollInterval,
  runPollInterval,
} from "./run-polling";

type RunOut = EntityFieldEnvelopeRead<"run", "output">;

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
          className="inline-flex items-center gap-1 rounded-chip font-mono text-xs text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
          href={runHref(publicId)}
          aria-label={`${label} ${publicId}`}
        >
          {publicId}
          <ExternalLinkIcon className="size-3" />
        </a>
        {status ? (
          <FieldEnumValue entity="run" field="status" value={status} />
        ) : null}
      </Row>
    </Row>
  );
}
