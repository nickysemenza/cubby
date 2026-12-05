import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { Fragment, type ReactNode } from "react";

import { formatCurrency } from "~/lib/number-format";

import {
  type PulseData,
  pulseWakeTime,
  useHouseholdPulse,
} from "./household-pulse";

const TONE_DOT = {
  ok: "bg-positive",
  warn: "bg-warning-ink",
  quiet: "bg-muted-foreground",
} satisfies Record<PulseData["statusTone"], string>;

const phraseLink =
  "rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring";

/** Where one phrase of the sentence leads: a quiet feed, quiet retries, or Needs you. */
function phraseTarget(phrase: string, data: PulseData) {
  if (
    data.sourceHeartbeats.some(
      (source) => source.status === "quiet" && source.detail === phrase,
    )
  )
    return { to: "/system/sources", warn: true } as const;
  if (phrase.endsWith("retrying quietly"))
    return { to: "/system/pipelines", warn: false } as const;
  if (/needs? your attention$/u.test(phrase))
    return { to: "/work", warn: false } as const;
  return null;
}

function Dot({ tone }: { tone: PulseData["statusTone"] }) {
  return (
    <span
      aria-hidden
      data-tone={tone}
      className={cn("me-1 size-1.5 shrink-0 rounded-full", TONE_DOT[tone])}
    />
  );
}

function Line({ children }: { children: ReactNode }) {
  return (
    <span
      data-testid="caught-up-line"
      className="inline-flex flex-wrap items-center gap-x-0.5 gap-y-1"
    >
      {children}
    </span>
  );
}

/**
 * The household in one sentence under the date: caught up, a quiet feed,
 * arrivals and quiet retries, then paid AI only when there was any. It never
 * polls; a failed or empty night read is a line, never a thrown block.
 */
export function WorkStatusLine() {
  const pulse = useHouseholdPulse();
  if (pulse.isPending) return <span aria-hidden>&nbsp;</span>;
  const data = pulse.data?.data;
  if (!data) {
    return (
      <Line>
        <Dot tone="quiet" />
        {pulse.data?.meta.nightMode ? (
          `Quiet hours · Cubby catches up at ${pulseWakeTime(pulse.data.meta)}`
        ) : pulse.isError ? (
          <Link to="/system" className={phraseLink}>
            Household status unavailable
          </Link>
        ) : (
          "No household summary yet"
        )}
      </Line>
    );
  }
  const phrases = data.caughtUpSentence.split(" · ").filter(Boolean);
  return (
    <span className="inline-flex flex-col gap-0.5">
      <Line>
        <Dot tone={data.statusTone} />
        {phrases.map((phrase, index) => {
          const target = phraseTarget(phrase, data);
          return (
            <Fragment key={phrase}>
              {index > 0 ? <span className="whitespace-pre"> · </span> : null}
              {target ? (
                <Link
                  to={target.to}
                  className={cn(phraseLink, target.warn && "text-warning-ink")}
                >
                  {phrase}
                </Link>
              ) : (
                <span>{phrase}</span>
              )}
            </Fragment>
          );
        })}
      </Line>
      {data.paidAiWeekCents > 0 ? (
        <Link
          to="/system/infra"
          data-testid="paid-ai-line"
          className={cn(phraseLink, "w-fit text-xs")}
        >
          Cubby used{" "}
          <span className="font-mono tabular-nums">
            {formatCurrency(data.paidAiWeekCents / 100)}
          </span>{" "}
          of paid AI this week
        </Link>
      ) : null}
    </span>
  );
}
