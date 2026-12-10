import type {
  IngestMessageOut,
  MessageIntakeCounts,
  MessageIntakeReceiptView,
  MessageIntakeStatus,
} from "@cubby/schemas/message-intake";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { imports } from "~/integrations/tanstack-query/generated/domains/imports.gen";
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

const STATUS_LABEL = {
  queued: "Queued",
  recorded: "Recorded",
  duplicate: "Duplicate",
  unmatched: "Unmatched",
  ignored: "Ignored",
  failed: "Failed",
} as const satisfies Record<MessageIntakeStatus, string>;

const STATUS_TONE = {
  queued: "muted",
  recorded: "positive",
  duplicate: "muted",
  unmatched: "warning",
  ignored: "muted",
  failed: "destructive",
} as const satisfies Record<
  MessageIntakeStatus,
  "muted" | "positive" | "warning" | "destructive"
>;

function Status({
  status,
  title,
}: {
  status: MessageIntakeStatus;
  title?: string;
}) {
  return (
    <StatusText tone={STATUS_TONE[status]} title={title}>
      {STATUS_LABEL[status]}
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
  const [settled, setSettled] = useState<MessageIntakeStatus | null>(null);
  const retry = useMutation({
    mutationFn: () =>
      imports.retryMessageIntake.call({ receiptId: receipt.receiptId }),
    onSuccess: (result) => setSettled(result.status),
    onError: (error: Error) => showErrorToast(error, "Retry didn't start"),
  });
  if (settled) return <Status status={settled} />;
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={retry.isPending}
      onClick={() => retry.mutate()}
    >
      Retry
    </Button>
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
  const [result, setResult] = useState<IngestMessageOut | null>(null);
  const send = useMutation({
    mutationFn: (dryRun: boolean) =>
      imports.ingestMessage.call({
        channel: "sms",
        sender: sender.trim(),
        content,
        receivedAt: new Date().toISOString(),
        hint: "auto",
        dryRun,
      }),
    onSuccess: setResult,
    onError: (error: Error) => showErrorToast(error, "Message didn't send"),
  });
  const ready = sender.trim().length > 0 && content.trim().length > 0;
  return (
    <Disclosure summary="Test a message">
      <Stack gap="sm" className="max-w-2xl">
        <div className="grid gap-1">
          <Label htmlFor="message-intake-sender">Sender</Label>
          <Input
            id="message-intake-sender"
            value={sender}
            placeholder="A shortcode such as 12345"
            onChange={(event) => setSender(event.target.value)}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="message-intake-content">Message</Label>
          <Textarea
            id="message-intake-content"
            value={content}
            rows={4}
            placeholder="Paste a synthetic carrier text or Toast receipt link"
            onChange={(event) => setContent(event.target.value)}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || send.isPending}
            onClick={() => send.mutate(true)}
          >
            Dry run
          </Button>
          <Button
            size="sm"
            disabled={!ready || send.isPending}
            onClick={() => send.mutate(false)}
          >
            Send for real
          </Button>
        </div>
        {result ? <Result result={result} /> : null}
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
          columns={[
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
            {
              id: "member",
              header: "Member",
              cell: (row) =>
                row.ledgerPartyId ? (
                  <EntityRefLink entity="ledgerParty" id={row.ledgerPartyId} />
                ) : (
                  <span className="text-muted-foreground">—</span>
                ),
            },
            {
              id: "sender",
              header: "Sender",
              cellClassName: MONO,
              cell: (row) => row.sender,
            },
            {
              id: "status",
              header: "Status",
              cell: (row) => (
                <Status status={row.status} title={row.error ?? undefined} />
              ),
            },
            {
              id: "summary",
              header: "Result",
              cell: (row) => (
                <span title={row.retainedSnippet ?? undefined}>
                  {row.summary ?? "—"}
                </span>
              ),
            },
            {
              id: "records",
              header: "Records",
              cell: (row) => <Refs refs={row.entityRefs} />,
            },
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
