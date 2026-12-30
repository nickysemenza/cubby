import type {
  IngestMessageOut,
  MessageIntakeCounts,
  MessageIntakeReceiptView,
  MessageIntakeStatus,
} from "@cubby/schemas/message-intake";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { imports } from "~/integrations/tanstack-query/generated/domains/imports.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { StatusText } from "~/ui/primitives/status-text";
import { Textarea } from "~/ui/primitives/textarea";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type Timeline = NonNullable<SourcesOverview["data"]>["messageIntakeTimeline"];

const MONO = "font-mono tabular-nums whitespace-nowrap";

const STATUS = {
  queued: { label: "Queued", tone: "muted" },
  recorded: { label: "Recorded", tone: "positive" },
  duplicate: { label: "Duplicate", tone: "muted" },
  unmatched: { label: "Unmatched", tone: "warning" },
  ignored: { label: "Ignored", tone: "muted" },
  failed: { label: "Failed", tone: "destructive" },
} as const satisfies Record<
  MessageIntakeStatus,
  { label: string; tone: "muted" | "positive" | "warning" | "destructive" }
>;

function Status({
  status,
  title,
}: {
  status: MessageIntakeStatus;
  title?: string;
}) {
  const { label, tone } = STATUS[status];
  return (
    <StatusText tone={tone} title={title}>
      {label}
    </StatusText>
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
        <pre className="overflow-x-auto rounded-sm bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
          {result.preview}
        </pre>
      ) : null}
    </Stack>
  );
}

/** Paste a synthetic text and see what intake would do, then send it for real. */
function TestMessage() {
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
          <Label htmlFor="message-intake-sender">Sender</Label>
          <Input
            id="message-intake-sender"
            value={sender}
            placeholder="A shortcode such as 12345"
            onChange={(event) => {
              setSender(event.target.value);
              if (send.data || send.isError) send.reset();
            }}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="message-intake-content">Message</Label>
          <Textarea
            id="message-intake-content"
            value={content}
            rows={4}
            placeholder="Paste a synthetic carrier text or Toast receipt link"
            onChange={(event) => {
              setContent(event.target.value);
              if (send.data || send.isError) send.reset();
            }}
          />
        </div>
        <div className="flex flex-wrap gap-2">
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
        </div>
        {currentResult ? <Result result={currentResult} /> : null}
      </Stack>
    </Disclosure>
  );
}

/**
 * Texts forwarded from members' phones: what each became, what missed, and a
 * sandbox to try one. Verification codes never reach here; the phone drops them.
 */
export function MessageIntakePanel({ timeline }: { timeline: Timeline }) {
  return (
    <Section
      headingAs="h2"
      title="Message intake"
      count={timeline.recent.length}
      caption="Carrier texts and Toast receipt links forwarded by the Send Message to Cubby automation. Unmatched and failed texts keep their wording for 30 days so they can be retried."
    >
      <Stack gap="md">
        <Facts
          layout="inline"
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
        <StaticTable
          rows={timeline.recent}
          rowKey={(row) => row.receiptId}
          aria-label="Recent forwarded messages"
          className="min-w-3xl"
          emptyMessage="No message has been forwarded yet."
          columns={(col) => [
            {
              id: "received",
              header: "Received",
              rowHeader: true,
              cellClassName: MONO,
              cell: (row) => (
                <span title={formatInstant(row.receivedAt, "timestampExact")}>
                  {formatInstant(row.receivedAt, "monthDayTime")}
                </span>
              ),
            },
            col.text("Member", (row) =>
              row.ledgerPartyId ? (
                <EntityRefLink entity="ledgerParty" id={row.ledgerPartyId} />
              ) : (
                <span className="text-muted-foreground">—</span>
              ),
            ),
            col.text("Sender", (row) => row.sender, { cellClassName: MONO }),
            col.text("Status", (row) => (
              <Status status={row.status} title={row.error ?? undefined} />
            )),
            col.text("Result", (row) => (
              <span title={row.retainedSnippet ?? undefined}>
                {row.summary ?? "—"}
              </span>
            )),
            col.text("Records", (row) => <Refs refs={row.entityRefs} />),
            {
              id: "retry",
              header: "",
              cell: (row) =>
                (row.status === "failed" || row.status === "unmatched") &&
                row.retainedSnippet ? (
                  <RetryButton receipt={row} />
                ) : null,
            },
          ]}
        />
        <TestMessage />
      </Stack>
    </Section>
  );
}
