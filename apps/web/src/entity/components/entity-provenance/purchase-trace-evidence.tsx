import type { RecordTrace } from "@cubby/schemas/observability";

import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";

import { TraceRecordLink } from "./trace-lens";

function EvidenceTime({ at }: { at: string }) {
  return (
    <time
      dateTime={at}
      className="inline-block font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums"
    >
      {formatInstant(at, "timestampExact")}
    </time>
  );
}

export function PurchaseTraceEvidence({
  evidence,
}: {
  evidence: NonNullable<RecordTrace["purchaseEvidence"]>;
}) {
  return (
    <>
      {evidence.intake.length > 0 ? (
        <section
          aria-label="Intake timing"
          className="grid min-w-0 gap-1 rounded-well border border-border bg-sheet p-3"
        >
          <h3 className="text-xs font-semibold">Intake timing</h3>
          {evidence.elapsed ? (
            <div className="grid justify-items-start gap-1 py-1 text-xs">
              {evidence.elapsed.emailToBookedMs !== null ? (
                <span>
                  Original email to booking ·{" "}
                  {formatDuration(evidence.elapsed.emailToBookedMs)}
                </span>
              ) : null}
              {evidence.elapsed.captureToBookedMs !== null ? (
                <span>
                  Capture to booking ·{" "}
                  {formatDuration(evidence.elapsed.captureToBookedMs)}
                </span>
              ) : null}
              <TraceRecordLink
                record={evidence.elapsed.email}
                className="w-fit"
              />
            </div>
          ) : null}
          <ul className="divide-y divide-border">
            {evidence.intake.map(({ kind, label, at, record }) => (
              <li
                key={`${kind}:${record.shortcode}`}
                className="grid min-w-0 gap-1 py-1.5 text-xs"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                  <span>{label}</span>
                  <EvidenceTime at={at} />
                </div>
                {kind !== "purchase_booked" ? (
                  <TraceRecordLink record={record} className="w-fit" />
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {evidence.catalog.length > 0 ? (
        <section
          aria-label="Product catalog"
          className="grid min-w-0 gap-1 rounded-well border border-border bg-sheet p-3"
        >
          <h3 className="text-xs font-semibold">Product catalog</h3>
          <ul className="divide-y divide-border">
            {evidence.catalog.map((entry) => {
              const lastActivity = entry.attemptedAt ?? entry.requestedAt;
              return (
                <li
                  key={entry.product.shortcode}
                  className="grid min-w-0 gap-1 py-1.5 text-xs"
                >
                  <TraceRecordLink record={entry.product} className="w-fit" />
                  <span className="break-words">
                    {entry.label}
                    {entry.missingIdentifier ? " · Catalog ID missing" : null}
                  </span>
                  {entry.reason ? (
                    <span className="break-words text-muted-foreground">
                      {entry.reason}
                    </span>
                  ) : null}
                  {lastActivity || entry.dueAt ? (
                    <dl className="grid min-w-0 gap-0.5 text-2xs text-muted-foreground">
                      {lastActivity ? (
                        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                          <dt>
                            {entry.attemptedAt ? "Last attempt" : "Requested"}
                          </dt>
                          <dd>
                            <EvidenceTime at={lastActivity} />
                          </dd>
                        </div>
                      ) : null}
                      {entry.dueAt ? (
                        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                          <dt>Due for lookup or recovery</dt>
                          <dd>
                            <EvidenceTime at={entry.dueAt} />
                          </dd>
                        </div>
                      ) : null}
                    </dl>
                  ) : null}
                  {entry.research ? (
                    <div className="grid justify-items-start gap-1 border-t border-border pt-1.5">
                      <span>
                        {entry.research.label} · {entry.research.status}
                      </span>
                      <span className="flex flex-wrap items-baseline gap-x-2 text-2xs text-muted-foreground">
                        Run created <EvidenceTime at={entry.research.at} />
                      </span>
                      <TraceRecordLink
                        record={entry.research.run}
                        className="w-fit"
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </>
  );
}
