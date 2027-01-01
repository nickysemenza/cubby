import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { Fragment, type ReactNode } from "react";

import { formatInstant } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";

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

/** Link each observation to the view that explains it. */
function phraseTarget(phrase: string, data: PulseData) {
  if (
    data.sourceHeartbeats.some(
      (source) => source.status === "quiet" && source.detail === phrase,
    )
  )
    return {
      to: "/system/background",
      search: { view: "providers" },
      warn: true,
    } as const;
  if (/blocked providers?$|^Provider status unavailable$/u.test(phrase))
    return { to: "/system/background", warn: true } as const;
  if (/paused work items?$/u.test(phrase))
    return {
      to: "/system/background",
      search: { view: "queue" },
      warn: false,
    } as const;
  if (/scheduled retr(?:y|ies)$/u.test(phrase))
    return { to: "/system/background", warn: false } as const;
  if (/open questions?$|^Question count unavailable$/iu.test(phrase))
    return { to: "/work", search: { tab: "decide" }, warn: false } as const;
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
          <>
            <Link to="/system/background" className={phraseLink}>
              Household status unavailable
            </Link>
            <Button
              size="xs"
              variant="outline"
              onClick={() => void pulse.refetch()}
            >
              Retry household status
            </Button>
          </>
        ) : (
          "No household summary yet"
        )}
      </Line>
    );
  }
  const phrases = data.caughtUpSentence.split(" · ").filter(Boolean);
  const meta = pulse.data?.meta;
  const retained = pulse.isError || meta?.fromCache;
  return (
    <span className="inline-flex flex-col gap-x-3 gap-y-0.5 md:flex-row md:flex-wrap md:items-center">
      <Line>
        <Dot tone={retained ? "quiet" : data.statusTone} />
        {phrases.map((phrase, index) => {
          const target = phraseTarget(phrase, data);
          return (
            <Fragment key={phrase}>
              {index > 0 ? <span className="whitespace-pre"> · </span> : null}
              {target ? (
                <Link
                  to={target.to}
                  search={"search" in target ? target.search : undefined}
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
      {retained && meta?.computedAt ? (
        <span className="text-xs text-muted-foreground">
          Observed {formatInstant(meta.computedAt, "timestampExact")}
        </span>
      ) : null}
      {pulse.isError ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          Refresh failed
          <Button
            size="xs"
            variant="outline"
            onClick={() => void pulse.refetch()}
          >
            Retry household status
          </Button>
        </div>
      ) : null}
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
