import type { SourcesOverview } from "@cubby/schemas/observability";

import { formatCompactRelative } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { Facts } from "~/ui/domain/facts";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type Data = NonNullable<SourcesOverview["data"]>;
type MailImportQueue = Data["mailImportQueue"];

/** Distinct Email stage counts in pipeline order. */
const GLOBAL_STAGES = [
  ["known", "Known"],
  ["related", "Order-related"],
  ["disregarded", "Disregarded"],
  ["bodyDropped", "Body dropped"],
  ["previewReady", "Preview ready"],
  ["previewSkipped", "Preview skipped"],
  ["accepted", "Accepted"],
  ["linked", "Linked"],
  ["failed", "Failed"],
  ["pending", "Pending"],
  ["unsettled", "Unsettled"],
] as const satisfies readonly (readonly [
  keyof Data["globalEmailFunnel"],
  string,
])[];

function LinkedEmailsMeter({
  linked,
  failed,
  related,
  pending,
  unit,
  relatedNoun,
  linkedSuffix,
}: {
  linked: number;
  failed: number;
  related: number;
  pending?: number;
  unit: string;
  relatedNoun: string;
  linkedSuffix?: string;
}) {
  const exceeds = linked > related;
  return (
    <ProgressMeter
      value={countedProgress({
        done: exceeds ? related : linked,
        failed,
        ...(pending !== undefined ? { active: pending } : {}),
        total: related,
        unit,
      })}
      label={
        exceeds ? (
          <>
            <b className="font-medium text-foreground">{formatCount(linked)}</b>{" "}
            linked across {formatCount(related)} {relatedNoun}
          </>
        ) : (
          <>
            <b className="font-medium text-foreground">{formatCount(linked)}</b>{" "}
            of {formatCount(related)} {relatedNoun}
            {linkedSuffix ? ` ${linkedSuffix}` : ""}
          </>
        )
      }
    />
  );
}

/** "12 emails · 3 runs · 4/run · 2m 5s median" for the last hour's completed Mail imports. */
function lastHourThroughput(queue: MailImportQueue) {
  if (queue.lastHourCompletedRuns === 0) return "No completed runs";
  return [
    `${formatCount(queue.lastHourCompletedEmails)} ${queue.lastHourCompletedEmails === 1 ? "email" : "emails"}`,
    `${formatCount(queue.lastHourCompletedRuns)} ${queue.lastHourCompletedRuns === 1 ? "run" : "runs"}`,
    ...(queue.lastHourAvgEmailsPerRun === null
      ? []
      : [`${formatCount(queue.lastHourAvgEmailsPerRun, 1)}/run`]),
    ...(queue.lastHourMedianDurationSec === null
      ? []
      : [`${formatDuration(queue.lastHourMedianDurationSec * 1000)} median`]),
  ].join(" · ");
}

/** Mail import's live queue: what waits, what researches, and recent throughput. */
function ImportQueue({ queue }: { queue: MailImportQueue }) {
  const now = useDisplayNow();
  const readyAge =
    now !== undefined && queue.readyToImport > 0 && queue.newestReadyReceivedAt
      ? [
          `newest ${formatCompactRelative(queue.newestReadyReceivedAt, now)}`,
          ...(queue.oldestReadyReceivedAt
            ? [
                `oldest ${formatCompactRelative(queue.oldestReadyReceivedAt, now)}`,
              ]
            : []),
        ].join(" · ")
      : null;
  return (
    <Section headingAs="h3" compact title="Import queue">
      <Facts
        layout="inline"
        facts={[
          {
            id: "readyToImport",
            label: "Ready to import",
            value: readyAge
              ? `${formatCount(queue.readyToImport)} (${readyAge})`
              : formatCount(queue.readyToImport),
            className: "font-mono tabular-nums",
          },
          {
            id: "waitingClassification",
            label: "Waiting classification",
            value: formatCount(queue.waitingClassification),
            className: "font-mono tabular-nums",
          },
          {
            id: "researching",
            label: "Researching",
            value: formatCount(queue.researching),
            className: "font-mono tabular-nums",
          },
          {
            id: "activeRuns",
            label: "Active runs",
            value: `${formatCount(queue.activeRuns)} / ${formatCount(queue.maxActiveRuns)}`,
            ...(queue.activeRuns >= queue.maxActiveRuns
              ? { tone: "warning" as const }
              : {}),
            className: "font-mono tabular-nums",
          },
          {
            id: "lastHour",
            label: "Last hour",
            value: lastHourThroughput(queue),
            className: "font-mono tabular-nums",
          },
        ]}
      />
    </Section>
  );
}

export function EmailFunnelSummary({ data }: { data: Data }) {
  const funnel = data.globalEmailFunnel;
  return (
    <Section
      headingAs="h2"
      title="Email intake"
      caption={funnel.approximateInboxNote}
    >
      <Stack gap="md">
        <LinkedEmailsMeter
          linked={funnel.linked}
          failed={funnel.failed}
          pending={funnel.pending}
          related={funnel.related}
          unit="order-related emails linked"
          relatedNoun="order-related emails"
          linkedSuffix="linked"
        />
        <Facts
          layout="inline"
          facts={GLOBAL_STAGES.map(([key, label]) => ({
            id: key,
            label,
            value: formatCount(funnel[key]),
            className: "font-mono tabular-nums",
          }))}
        />
        <ImportQueue queue={data.mailImportQueue} />
      </Stack>
    </Section>
  );
}
