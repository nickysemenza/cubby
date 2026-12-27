import { MACHINERY_UNKNOWN_CALL_NOTE } from "@cubby/schemas/field-envelope-presentation";
import { AGENT_AUTHORIZATION_REQUIRED } from "@cubby/schemas/import-run-agent";
import { workRetryTarget } from "@cubby/schemas/work-status";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { AuthorizeAgentLink } from "~/domains/run/ui/authorize-agent-link";
import { formatCountdown } from "~/domains/run/ui/run-health-model";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  canClearProviderBlock,
  type DiagnosticsFailure,
  isRetryWindowActive,
  parseRetryUntilIso,
} from "./sources/source-recovery-model";

const ITEM_CAP = 10;

const sentenceCase = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

export const formatDiagnosticKindLabel = (kind: string) =>
  sentenceCase(kind.replaceAll(/[-_.:]+/gu, " ").trim());

const failureKey = (failure: DiagnosticsFailure) =>
  JSON.stringify(failure.target);

function RecoveryFailureItem({
  failure,
  now,
  onRetried,
}: {
  failure: DiagnosticsFailure;
  now: number;
  onRetried: () => void;
}) {
  const target = failure.target;
  const retryTarget =
    target.type === "pass" && target.kind.startsWith("provider:")
      ? workRetryTarget.safeParse(target).data
      : undefined;
  const retryUntilIso =
    failure.reason === "provider_blocked"
      ? parseRetryUntilIso(failure.error)
      : null;
  const retryWindowActive = isRetryWindowActive(retryUntilIso, now);
  const allowClear =
    Boolean(retryTarget) &&
    canClearProviderBlock({
      failureClass: failure.failureClass,
      blockedUntil: retryUntilIso,
      nowMs: now,
    });
  const retry = useMutation(
    workQueue.retry.mutationOptions({
      onSuccess: onRetried,
      onError: (error: Error) => showErrorToast(error, "Retry didn't start"),
    }),
  );

  const isAuthFailure =
    failure.reason === "auth_required" ||
    failure.failureClass === AGENT_AUTHORIZATION_REQUIRED;

  return (
    <li className="py-0.5">
      <Row wrap align="center" gap="sm" className="min-h-8 gap-y-1">
        {failure.record ? (
          <EntityRefLink
            entity={failure.record.entity}
            id={failure.record.id}
            name={failure.label}
          />
        ) : (
          <span className="font-mono text-xs break-all text-muted-foreground">
            {target.type === "ask" ? target.id : `${target.kind} ${target.key}`}
          </span>
        )}
        <span className="text-xs text-muted-foreground">
          <DateDisplay timestamp={failure.at} clock="day" />
        </span>
        {failure.failureClass ? (
          <span className="text-xs text-muted-foreground">
            {formatDiagnosticKindLabel(failure.failureClass)}
          </span>
        ) : null}
        {failure.failureClass === AGENT_AUTHORIZATION_REQUIRED &&
        failure.controlledByViewer ? (
          <AuthorizeAgentLink />
        ) : isAuthFailure && failure.controlledByViewer === false ? (
          <span className="text-xs text-muted-foreground">
            Requires authorization from that household member
          </span>
        ) : null}
        {retry.data ? (
          <output className="text-xs text-muted-foreground">
            {retry.data.retried
              ? "Expired provider block cleared."
              : "The provider is already unblocked."}
          </output>
        ) : failure.unknown ? (
          <span className="text-xs text-muted-foreground">Outcome unknown</span>
        ) : failure.reason === "provider_blocked" &&
          retryWindowActive &&
          retryUntilIso ? (
          <span
            className="font-mono text-xs text-muted-foreground tabular-nums"
            title={formatInstant(retryUntilIso, "timestampExact")}
          >
            Next eligible retry {formatInstant(retryUntilIso, "clock")} (
            {formatCountdown(Date.parse(retryUntilIso), now)})
          </span>
        ) : allowClear && retryTarget ? (
          <Button
            size="xs"
            variant="outline"
            disabled={retry.isPending}
            onClick={() => retry.mutate(retryTarget)}
          >
            Clear expired block
          </Button>
        ) : null}
      </Row>
    </li>
  );
}

function RecoveryErrorGroup({
  error,
  failures,
  now,
  onRetried,
}: {
  error: string;
  failures: readonly DiagnosticsFailure[];
  now: number;
  onRetried: () => void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? failures : failures.slice(0, ITEM_CAP);
  return (
    <Stack gap="xs">
      <Panel
        tone="muted"
        caption={
          failures.length === 1
            ? "Diagnostic"
            : `Diagnostic shared by ${formatCount(failures.length)} items`
        }
        actions={
          error ? (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => void copyTextWithToast(error, "Details copied")}
            >
              Copy
            </Button>
          ) : null
        }
      >
        {error ? (
          <pre className="max-h-[30vh] overflow-auto font-mono text-xs/4 break-words whitespace-pre-wrap text-foreground">
            {error}
          </pre>
        ) : (
          <p className="text-xs text-muted-foreground">
            No diagnostic was recorded.
          </p>
        )}
      </Panel>
      {failures.some((failure) => failure.unknown) ? (
        <p className="max-w-prose text-xs text-muted-foreground">
          {MACHINERY_UNKNOWN_CALL_NOTE}
        </p>
      ) : null}
      {failures.some(
        (failure) =>
          failure.record !== null &&
          failure.reason !== "auth_required" &&
          !failure.unknown,
      ) ? (
        <p className="text-xs text-muted-foreground">
          Inspect each affected Run before retrying.
        </p>
      ) : null}
      <RecordPillHost host="prose">
        <ul>
          {shown.map((failure) => (
            <RecoveryFailureItem
              key={failureKey(failure)}
              failure={failure}
              now={now}
              onRetried={onRetried}
            />
          ))}
        </ul>
      </RecordPillHost>
      {failures.length > ITEM_CAP ? (
        <Button
          variant="ghost"
          size="xs"
          className="self-start"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? "Show fewer" : `Show all ${formatCount(failures.length)}`}
        </Button>
      ) : null}
    </Stack>
  );
}

/**
 * Shared failure evidence and affected-record list used by both the unified
 * Sources detail and the Impact Ledger in Work/Pipelines.
 */
export function RecoveryFailureList({
  failures,
  totalCount,
  countAtLeast = false,
  now,
  onRetried,
}: {
  failures: readonly DiagnosticsFailure[];
  totalCount: number;
  countAtLeast?: boolean;
  now: number;
  onRetried: () => void;
}) {
  const byError = new Map<string, DiagnosticsFailure[]>();
  for (const failure of failures) {
    const list = byError.get(failure.error) ?? [];
    list.push(failure);
    byError.set(failure.error, list);
  }
  const hiddenCount = Math.max(0, totalCount - failures.length);

  return (
    <Stack gap="sm">
      {hiddenCount > 0 ? (
        <p className="text-xs text-muted-foreground">
          {failures.length > 0
            ? `Showing the ${formatCount(failures.length)} oldest visible item${failures.length === 1 ? "" : "s"} of ${countAtLeast ? "at least " : ""}${formatCount(totalCount)} in this group (100-item sample cap).`
            : "Items in this group fall outside the 100 oldest visible sample cap."}
        </p>
      ) : null}
      {[...byError].map(([error, groupFailures]) => (
        <RecoveryErrorGroup
          key={error}
          error={error}
          failures={groupFailures}
          now={now}
          onRetried={onRetried}
        />
      ))}
    </Stack>
  );
}
