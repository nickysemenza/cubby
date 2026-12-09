import type { Entity } from "@cubby/schemas/entity";
import {
  operatorSlotOf,
  type OperatorHealth,
  type OperatorSummary,
  type ReportBlock,
} from "@cubby/schemas/entity-report";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { ClipboardIcon } from "@phosphor-icons/react/dist/csr/Clipboard";
import { useInfiniteQuery } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { EnumPill } from "~/ui/primitives/enum-pill";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import type { RecordStage } from "~/ui/primitives/record-stage";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { ReportBlocks } from "./report-slot";

const HEALTH_STAGE = {
  ok: "done",
  warning: "needs_you",
  error: "stuck",
  stalled: "stuck",
} as const satisfies Record<OperatorHealth, RecordStage>;

const HEALTH_LABEL: Record<OperatorHealth, string> = {
  ok: "Healthy",
  warning: "Needs attention",
  error: "Failing",
  stalled: "Stalled",
};

const formatMs = (ms: number) =>
  ms < 1_000
    ? `${ms}ms`
    : ms < 60_000
      ? `${Math.round(ms / 100) / 10}s`
      : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1_000)}s`;

/** Plain text an operator pastes into an issue or an agent prompt. */
function diagnosticsText(
  entity: Entity,
  id: string,
  operator: OperatorSummary | undefined,
  blocks: readonly ReportBlock[],
) {
  return [
    `${entity} ${id}`,
    operator
      ? `${HEALTH_LABEL[operator.health]}: ${operator.summary}`
      : "No summary",
    operator?.runId ? `Run ${operator.runId}` : null,
    operator?.durationMs === null || operator?.durationMs === undefined
      ? null
      : `Duration ${formatMs(operator.durationMs)}`,
    operator?.sentryUrl ? `Sentry ${operator.sentryUrl}` : null,
    "",
    JSON.stringify(blocks, null, 2),
  ]
    .filter((line) => line !== null)
    .join("\n");
}

function OperatorLinks({ operator }: { operator: OperatorSummary }) {
  return (
    <Row gap="xs" className="flex-wrap">
      {operator.runId ? (
        <EntityRefLink entity="run" id={operator.runId} />
      ) : null}
      {operator.sentryUrl ? (
        <a
          href={operator.sentryUrl}
          target="_blank"
          rel="noreferrer"
          className={buttonVariants({ variant: "outline", size: "sm" })}
        >
          <ArrowSquareOutIcon />
          Sentry
        </a>
      ) : null}
      {operator.cloudflareUrl ? (
        <a
          href={operator.cloudflareUrl}
          target="_blank"
          rel="noreferrer"
          className={buttonVariants({ variant: "outline", size: "sm" })}
        >
          <ArrowSquareOutIcon />
          Worker logs
        </a>
      ) : null}
    </Row>
  );
}

/**
 * The record's Operator Inspector (docs/guide/operator-inspector.md): one health line that
 * stays folded while the pipeline is healthy and opens itself when it warns, fails or stalls.
 * The body is the `<entity>.operator` report — the domain's deep inspector, then the baseline
 * every record shares.
 */
export function OperatorSection({
  entity,
  id,
}: {
  entity: Entity;
  id: string;
}) {
  const query = useInfiniteQuery(
    cursorQueryOptions(entityReport.get, {
      slot: operatorSlotOf(entity),
      scope: { kind: "record", id },
    }),
  );
  if (query.isPending)
    return (
      <output className="flex h-(--table-row-height) items-center text-xs text-muted-foreground">
        Loading…
      </output>
    );
  if (query.isError)
    return (
      <ErrorDisplay
        error={query.error}
        title="the operator inspector"
        onRetry={() => void query.refetch()}
      />
    );
  const [page] = query.data.pages;
  const operator = page?.operator;
  const blocks = page?.blocks ?? [];
  const health = operator?.health ?? "ok";
  return (
    <Stack gap="sm">
      <Disclosure
        trace
        defaultOpen={health !== "ok"}
        summary={
          <>
            <EnumPill optionRole="status" stage={HEALTH_STAGE[health]}>
              {HEALTH_LABEL[health]}
            </EnumPill>
            <span className="min-w-0 font-normal text-muted-foreground">
              {operator?.summary ?? "Pipeline and provenance"}
            </span>
          </>
        }
        meta={
          operator?.durationMs === null || operator?.durationMs === undefined
            ? null
            : formatMs(operator.durationMs)
        }
        aside={
          <Row gap="xs" className="flex-wrap">
            {operator ? <OperatorLinks operator={operator} /> : null}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() =>
                void copyTextWithToast(
                  diagnosticsText(entity, id, operator, blocks),
                  "Diagnostics copied",
                )
              }
            >
              <ClipboardIcon />
              Copy diagnostics
            </Button>
          </Row>
        }
      >
        <ReportBlocks
          slot={operatorSlotOf(entity)}
          scope={`${entity}:${id}:operator`}
          blocks={blocks}
          entity={entity}
        />
      </Disclosure>
    </Stack>
  );
}
