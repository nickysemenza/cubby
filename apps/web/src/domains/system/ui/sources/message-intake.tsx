import type { EntityPhase } from "@cubby/schemas/entity-definitions/definition-constants";
import type { RecordStage as KernelStage } from "@cubby/schemas/field-provenance";
import type {
  IngestMessageOut,
  MessageIntakeCounts,
  MessageIntakeReceiptView,
  MessageIntakeStatus,
} from "@cubby/schemas/message-intake";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";

import { type MemberScope } from "~/domains/ledger-party/ui/member-scope";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { imports } from "~/integrations/tanstack-query/generated/domains/imports.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Textarea } from "~/ui/primitives/textarea";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { HouseholdFacts, OwnedValue, PagedTable } from "./paged-table";
import { SourceDaysChart } from "./source-days-chart";

type Data = NonNullable<SourcesOverview["data"]>;

const STATUS = {
  queued: { label: "Queued", stage: "waiting", phase: "active" },
  recorded: { label: "Recorded", stage: "done", phase: "finished" },
  duplicate: { label: "Duplicate", stage: "ended", phase: "finished" },
  unmatched: { label: "Unmatched", stage: "needs_you", phase: "needs" },
  ignored: { label: "Ignored", stage: "ended", phase: "finished" },
  failed: { label: "Failed", stage: "stuck", phase: "needs" },
} as const satisfies Record<
  MessageIntakeStatus,
  { label: string; stage: KernelStage; phase: EntityPhase }
>;

function Status({
  status,
  detail,
}: {
  status: MessageIntakeStatus;
  detail?: string;
}) {
  const { label, stage, phase } = STATUS[status];
  const badge = <StateBadge option={{ label, stage }} phase={phase} />;
  if (!detail) return badge;
  const tone = status === "failed" ? "text-destructive" : "text-warning-ink";
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {badge}
      <Popover>
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className={tone}
              aria-label="View intake error details"
            />
          }
        >
          Details
        </PopoverTrigger>
        <PopoverContent className="w-80 text-xs">
          <p className={`font-medium ${tone}`}>Intake detail</p>
          <p className="break-words whitespace-pre-wrap text-foreground">
            {detail}
          </p>
        </PopoverContent>
      </Popover>
    </span>
  );
}

function Refs({ refs }: { refs: MessageIntakeReceiptView["entityRefs"] }) {
  if (!refs.length) return <span className="text-muted-foreground">—</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {refs.map((ref) => (
        <EntityRefLink
          key={`${ref.entity}:${ref.id}`}
          entity={ref.entity}
          id={ref.id}
        />
      ))}
    </span>
  );
}

function countsLine(counts: MessageIntakeCounts) {
  return `${formatCount(counts.total)} · ${formatCount(counts.recorded)} recorded · ${formatCount(counts.unmatched)} unmatched · ${formatCount(counts.failed)} failed · ${formatCount(counts.ignored)} ignored`;
}

function RetryButton({ receipt }: { receipt: MessageIntakeReceiptView }) {
  const queryClient = useQueryClient();
  const retry = useMutation({
    mutationFn: () =>
      imports.retryMessageIntake.call({ receiptId: receipt.receiptId }),
    onSuccess: () => {
      void invalidateOperationTags(queryClient, ripple.machinery);
    },
    onError: (error: Error) => showErrorToast(error, "Retry didn't start"),
  });
  const outcome = retry.data?.status;
  const stillRetryable =
    outcome === undefined || outcome === "failed" || outcome === "unmatched";
  if (!stillRetryable) return <Status status={outcome} />;
  return (
    <span className="inline-flex items-center gap-2">
      {outcome ? <Status status={outcome} /> : null}
      <Button
        size="xs"
        variant="outline"
        disabled={retry.isPending}
        onClick={() => retry.mutate()}
      >
        Retry
      </Button>
    </span>
  );
}

function Result({ result }: { result: IngestMessageOut }) {
  return (
    <Stack gap="xs" aria-live="polite">
      <p className="text-sm">
        <Status status={result.status} />
        {result.dryRun ? " (dry run)" : ""} · {result.summary}
      </p>
      {result.entityRefs.length ? <Refs refs={result.entityRefs} /> : null}
      {result.candidates.length ? (
        <p className="text-sm text-muted-foreground">
          Candidates: <Refs refs={result.candidates} />
        </p>
      ) : null}
      {result.preview ? (
        <pre className="overflow-x-auto rounded-well bg-well p-3 font-mono text-xs whitespace-pre-wrap">
          {result.preview}
        </pre>
      ) : null}
    </Stack>
  );
}

/** Paste a synthetic text and see what intake would do, then send it for real. */
function TestMessage() {
  const fieldId = useId();
  const senderId = `${fieldId}-sender`;
  const contentId = `${fieldId}-content`;
  const [sender, setSender] = useState("");
  const [content, setContent] = useState("");
  const send = useMutation({
    mutationFn: (payload: {
      sender: string;
      content: string;
      dryRun: boolean;
    }) =>
      imports.ingestMessage.call({
        channel: "sms",
        sender: payload.sender,
        content: payload.content,
        receivedAt: new Date().toISOString(),
        hint: "auto",
        dryRun: payload.dryRun,
      }),
    onError: (error: Error) => showErrorToast(error, "Message didn't send"),
  });
  const trimmedSender = sender.trim();
  const ready = trimmedSender.length > 0 && content.trim().length > 0;
  const currentResult =
    !send.isError &&
    send.data &&
    send.variables?.sender === trimmedSender &&
    send.variables.content === content
      ? send.data
      : null;
  return (
    <Disclosure summary="Test a message">
      <Stack gap="sm" className="max-w-2xl">
        <div className="grid gap-1">
          <Label htmlFor={senderId}>Sender</Label>
          <Input
            id={senderId}
            value={sender}
            placeholder="A shortcode such as 12345"
            onChange={(event) => {
              setSender(event.target.value);
              if (send.data || send.isError) send.reset();
            }}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor={contentId}>Message</Label>
          <Textarea
            id={contentId}
            value={content}
            rows={4}
            placeholder="Paste a synthetic carrier text or Toast receipt link"
            onChange={(event) => {
              setContent(event.target.value);
              if (send.data || send.isError) send.reset();
            }}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || send.isPending}
            onClick={() =>
              send.mutate({ sender: trimmedSender, content, dryRun: true })
            }
          >
            Dry run
          </Button>
          <Button
            size="sm"
            disabled={!ready || send.isPending}
            onClick={() =>
              send.mutate({ sender: trimmedSender, content, dryRun: false })
            }
          >
            Send for real
          </Button>
          <Description size="xs">
            Send for real creates live intake records.
          </Description>
        </div>
        {currentResult ? <Result result={currentResult} /> : null}
      </Stack>
    </Disclosure>
  );
}

const helper = createCubbyColumnHelper<MessageIntakeReceiptView>();

const messageColumns = (scope: MemberScope) =>
  createCubbyColumnCollection<MessageIntakeReceiptView>((add) => {
    add(
      helper.accessor("receivedAt", {
        id: "received",
        header: "Received",
        size: 140,
        meta: attachCubbyColumnMeta<MessageIntakeReceiptView>({
          entityColumnRole: "identity",
          valueKind: "date",
          mono: true,
        }),
        cell: ({ row }) => (
          <span
            title={formatInstant(row.original.receivedAt, "timestampExact")}
          >
            {formatInstant(row.original.receivedAt, "monthDayTime")}
          </span>
        ),
      }),
    );
    add(
      helper.accessor("sender", {
        id: "sender",
        header: "From",
        size: 130,
        meta: attachCubbyColumnMeta<MessageIntakeReceiptView>({ mono: true }),
      }),
    );
    add(
      helper.accessor((row) => STATUS[row.status].label, {
        id: "status",
        header: "Result",
        size: 110,
        meta: attachCubbyColumnMeta<MessageIntakeReceiptView>({
          valueKind: "enum",
        }),
        cell: ({ row }) => (
          <OwnedValue scope={scope} owners={row.original.ledgerPartyId}>
            <Status
              status={row.original.status}
              detail={row.original.error ?? undefined}
            />
          </OwnedValue>
        ),
      }),
    );
    add(
      helper.accessor((row) => row.summary ?? "", {
        id: "summary",
        header: "What happened",
        size: 360,
        meta: attachCubbyColumnMeta<MessageIntakeReceiptView>({ prose: true }),
        cell: ({ row }) => (
          <span
            className="truncate"
            title={
              row.original.retainedSnippet ?? row.original.summary ?? undefined
            }
          >
            {row.original.summary ?? "—"}
          </span>
        ),
      }),
    );
    add(
      helper.display({
        id: "records",
        header: "Records",
        size: 220,
        cell: ({ row }) => <Refs refs={row.original.entityRefs} />,
      }),
    );
    add(
      helper.display({
        id: "retry",
        header: "Try again",
        size: 120,
        cell: ({ row: { original } }) =>
          (original.status === "failed" || original.status === "unmatched") &&
          original.retainedSnippet ? (
            <RetryButton receipt={original} />
          ) : null,
      }),
    );
  });

const ownerOf = (row: MessageIntakeReceiptView) => row.ledgerPartyId;
const rowId = (row: MessageIntakeReceiptView) => row.receiptId;

/**
 * Texts forwarded from members' phones: what each became, what missed, and a
 * sandbox to try one. Verification codes never reach here; the phone drops them.
 */
export function MessageIntakePanel({
  timeline,
  scope,
  days,
}: {
  timeline: Data["messageIntakeTimeline"];
  scope: MemberScope;
  /** Draws the daily chart; omit where only the receipts fit. */
  days?: Data["sourceDaysByMember"];
}) {
  const columns = useMemo(() => messageColumns(scope), [scope]);
  return (
    <Section
      headingAs="h2"
      title="Forwarded messages"
      caption="Carrier texts and Toast receipt links your phone sends to Cubby. Unmatched and failed ones can be tried again while Cubby still has their wording."
    >
      <Stack gap="md">
        <SourceDaysChart
          entries={days}
          source="messages"
          noun={{ one: "message", many: "messages" }}
          scope={scope}
        />
        <HouseholdFacts
          facts={[
            {
              label: "Last 7 days",
              value: countsLine(timeline.last7Days),
              className: "font-mono tabular-nums",
            },
            {
              label: "Last 30 days",
              value: countsLine(timeline.last30Days),
              className: "font-mono tabular-nums",
              tone: timeline.last30Days.failed ? "warning" : undefined,
            },
          ]}
        />
        <PagedTable
          rows={timeline.recent}
          columns={columns}
          scope={scope}
          ownersOf={ownerOf}
          getRowId={rowId}
          initialSorting={[{ id: "received", desc: true }]}
          ariaLabel="Recent forwarded messages"
          emptyState="No message has been forwarded yet."
          withoutImages="Rows are forwarded texts, not records."
        />
        <TestMessage />
      </Stack>
    </Section>
  );
}
