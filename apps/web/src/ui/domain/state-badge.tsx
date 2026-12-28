import type { EntityPhase } from "@cubby/schemas/entity-definitions/definition-constants";
import { describeRunWait, type RunWaitingOn } from "@cubby/schemas/execution";
import { TARGETED_MAIL_SEARCH_WAIT_KIND } from "@cubby/schemas/execution";
import { kernelStageLabel } from "@cubby/schemas/field-envelope-presentation";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";

import { SHOP_RATE_LIMIT_WAIT } from "~/domains/run/shop-rate-limit-wait";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { CloseIcon } from "~/ui/icons/close.gen";
import { PauseIcon } from "~/ui/icons/pause.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Pill } from "~/ui/primitives/pill";
import type { RecordStage } from "~/ui/primitives/record-stage";
import { LazyTooltip } from "~/ui/primitives/tooltip";

/**
 * How each kernel stage draws, everywhere it draws (ADR 0029 section 10). The
 * one table behind `StateBadge`, `EnumPill` status chips, list stage cells,
 * and search-state glyphs; no surface keeps its own stage colours.
 *
 * - `glyph`: the mark's shape, so states never differ by colour alone.
 * - `tone`: the label's text colour beside the mark (on `fill` when filled).
 * - `mark`: the mark's colour as a text class; dots and rings paint
 *   `currentColor`, icons inherit it.
 * - `fill`: the filled-pill surface for the two exception stages; every
 *   other stage is a mark and a label.
 */
export const STAGE_PRESENTATION = {
  // Attention = Citron: the one filled pill that asks for the household.
  needs_you: {
    glyph: "needs",
    tone: "text-signal-ink",
    mark: "text-needs",
    fill: "bg-signal",
  },
  stuck: {
    glyph: "failed",
    tone: "text-destructive",
    mark: "text-destructive",
    fill: "bg-destructive-surface",
  },
  working: {
    glyph: "dot",
    tone: "text-running",
    mark: "text-running",
    fill: null,
  },
  waiting: {
    glyph: "ring",
    tone: "text-muted-foreground",
    mark: "text-queued",
    fill: null,
  },
  done: {
    glyph: "dot",
    tone: "text-positive",
    mark: "text-positive",
    fill: null,
  },
  ended: {
    glyph: "dot",
    tone: "text-muted-foreground",
    mark: "text-muted-foreground",
    fill: null,
  },
} as const satisfies Record<
  RecordStage,
  {
    glyph: "needs" | "failed" | "dot" | "ring";
    tone: string;
    mark: string;
    fill: string | null;
  }
>;

/** A stage's own mark: the needs square, the failed X, a dot or a ring. */
export function StageGlyph({
  stage,
  className,
}: {
  stage: RecordStage;
  className?: string;
}) {
  const { glyph, mark } = STAGE_PRESENTATION[stage];
  if (glyph === "needs" || glyph === "failed")
    return (
      <StateMark
        kind={glyph}
        className={cn(glyph === "needs" && "bg-current", mark, className)}
      />
    );
  return (
    <span
      aria-hidden
      className={cn(
        "size-2 shrink-0 rounded-full",
        glyph === "ring" ? "border-[1.5px] border-current" : "bg-current",
        mark,
        className,
      )}
    />
  );
}

/**
 * A state's treatment is its stage: needs you and stuck are filled pills;
 * working, waiting, done and ended are a glyph and a label. `paused` is a
 * waiting state drawn with the pause glyph, and `stalled` a stuck one with its
 * own fill.
 */
type StateRole = RecordStage | "paused" | "stalled";

/**
 * The declared stage, else the phase's (needs is Needs you, finished is
 * Ended, active is Working). Stalled work is stalled whatever it declares; a
 * wait refines Working into Waiting or paused. Colour never decides the role.
 * Pinned with Apple's `RecordState` by `golden-vectors/record-state-role.json`.
 */
export function stateRole({
  phase,
  stage,
  stalled,
  wait,
}: {
  phase: EntityPhase;
  stage?: RecordStage;
  stalled?: boolean;
  wait?: Pick<RunWaitingOn, "reason">;
}): StateRole {
  if (stalled) return "stalled";
  const declared =
    stage ??
    (phase === "needs"
      ? "needs_you"
      : phase === "finished"
        ? "ended"
        : "working");
  if (declared !== "working" && declared !== "waiting") return declared;
  if (wait?.reason === "paused") return "paused";
  if (wait && wait.reason !== "in_progress") return "waiting";
  return declared;
}

/** The wait on the display clock, so "about 16 min" counts down between reads. */
function waitTextAt(
  wait: RunWaitingOn | undefined,
  now: number | undefined,
): string | null {
  if (!wait) return null;
  return now === undefined
    ? wait.label
    : describeRunWait(wait, new Date(now), (at) => formatInstant(at, "clock"));
}

/** What the estimate rests on, for the header's detail line. */
function paceText(wait: RunWaitingOn): string | null {
  if (wait.kind === TARGETED_MAIL_SEARCH_WAIT_KIND) {
    const count = Math.round((wait.perMinute ?? 0) * wait.paceMinutes);
    return `${countLabel(count, "targeted mail search", { formatted: true })} completed in the last ${wait.paceMinutes} minutes.`;
  }
  if (wait.position === null || wait.kind === null) return null;
  const kind = wait.kind;
  return wait.perMinute === null
    ? `No ${kind} work finished in the last ${wait.paceMinutes} minutes, so the pace is unknown.`
    : `${kind} finished ${formatCount(wait.perMinute, 1)} a minute over the last ${wait.paceMinutes} minutes.`;
}

/** Drops a leading repeat of the label so "Queued" is not followed by "Queued ·". */
function withoutLabel(text: string, label: string): string {
  const head = `${label} · `;
  return text.toLowerCase().startsWith(head.toLowerCase())
    ? text.slice(head.length)
    : text;
}

/**
 * The needs and failed marks, shared by the badge and the detail side's
 * Needs you rows: needs is a square, failed an X, so the two never differ by
 * colour alone.
 */
export function StateMark({
  kind,
  className,
}: {
  kind: "needs" | "failed";
  className?: string;
}) {
  return kind === "failed" ? (
    <CloseIcon
      aria-hidden
      weight="bold"
      className={cn("size-3 shrink-0 text-destructive", className)}
    />
  ) : (
    <span
      aria-hidden
      className={cn(
        "size-1.75 shrink-0 rounded-[1.5px] bg-needs-foreground",
        className,
      )}
    />
  );
}

/**
 * One state, drawn the same on a list row, the detail header and a batch row.
 * `option.stage` is the option's declared stage and `phase` its `optionPhase`;
 * `reason` is muted text after the label; `wait` adds the queue position and
 * estimate. `size="header"` draws the larger pill and the wait's detail lines.
 */
export function StateBadge({
  option,
  phase,
  reason,
  wait,
  stalled,
  size = "row",
  tone = "default",
}: {
  option: { label: string; stage?: RecordStage };
  phase: EntityPhase;
  reason?: string | null;
  wait?: RunWaitingOn;
  stalled?: boolean;
  size?: "row" | "header";
  tone?: "default" | "quiet";
}) {
  const now = useDisplayNow();
  const shopRetryAt =
    wait?.reason === "rate_limit" && wait.errorClass === SHOP_RATE_LIMIT_WAIT
      ? wait.etaAt
      : null;
  const retryMs =
    shopRetryAt && now !== undefined ? Date.parse(shopRetryAt) - now : null;
  const activeWait = retryMs !== null && retryMs <= 0 ? undefined : wait;
  const role = stateRole({
    phase,
    stage: option.stage,
    stalled,
    wait: activeWait,
  });
  const shopWait = role === "waiting" && shopRetryAt ? activeWait : undefined;
  const label = stalled
    ? kernelStageLabel("stuck")
    : (shopWait?.label ?? option.label);
  const waitText = waitTextAt(activeWait, now);
  const trailing = shopWait
    ? retryMs === null
      ? null
      : `Retry in ${formatDuration(Math.ceil(retryMs / 1000) * 1000)}`
    : (reason ?? (waitText ? withoutLabel(waitText, option.label) : null));
  const header = size === "header";
  // Pill owns the geometry; a state pill is filled, so its border is clear.
  const pill = cn(
    "shrink-0 gap-1.25 border-transparent font-semibold whitespace-nowrap",
    header && "h-6 px-2 text-sm",
  );
  const pace = header && wait ? paceText(wait) : null;
  const jobs = header && wait?.jobs ? `Live jobs: ${wait.jobs}` : null;

  const stage =
    role === "paused" ? "waiting" : role === "stalled" ? "stuck" : role;
  const presentation = STAGE_PRESENTATION[stage];
  const main =
    role === "stalled" ? (
      <Pill className={cn(pill, "bg-stalled-surface text-stalled")}>
        <WarningIcon aria-hidden weight="bold" className="size-3" />
        {label}
      </Pill>
    ) : presentation.fill ? (
      tone === "quiet" && stage === "needs_you" ? (
        <Pill
          className={cn(
            "shrink-0 gap-1.25 border-warning/30 bg-warning-surface font-medium whitespace-nowrap text-warning-ink",
            header && "h-6 px-2 text-sm",
          )}
        >
          <StageGlyph stage={stage} className="text-warning-ink" />
          {label}
        </Pill>
      ) : (
        <Pill className={cn(pill, presentation.fill, presentation.tone)}>
          <StageGlyph
            stage={stage}
            className={stage === "needs_you" ? "text-signal-ink" : undefined}
          />
          {label}
        </Pill>
      )
    ) : (
      <span
        className={cn(
          // Same type size as the filled pills beside it in a row.
          "inline-flex min-w-0 shrink-0 items-center gap-1.5 font-medium whitespace-nowrap",
          header ? "text-sm" : "text-(length:--pill-font-size)",
          presentation.tone,
        )}
      >
        {role === "paused" ? (
          <PauseIcon
            aria-hidden
            weight="bold"
            className="size-3 shrink-0 text-muted-foreground"
          />
        ) : (
          <StageGlyph stage={stage} />
        )}
        {label}
      </span>
    );

  return (
    <span
      data-state-role={role}
      // Bounded by the cell, not its inline wrappers: a narrow column clipped
      // the reason mid-word instead of ending it in an ellipsis.
      className="grid max-w-full min-w-0 grid-cols-[minmax(0,1fr)] gap-0.5"
      title={
        !header ? (trailing ? `${label} · ${trailing}` : label) : undefined
      }
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {main}
        {trailing ? (
          header ? (
            <span className="min-w-0 text-sm break-words text-muted-foreground">
              {trailing}
            </span>
          ) : (
            // A row truncates the reason; focus shows it whole, as hover does.
            <LazyTooltip content={trailing}>
              <span
                // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the tooltip reveals the truncated reason to keyboard users.
                tabIndex={0}
                data-state-reason=""
                className="min-w-0 truncate rounded-chip text-(length:--pill-font-size) text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {trailing}
              </span>
            </LazyTooltip>
          )
        ) : null}
      </span>
      {pace ? (
        <span className="text-xs break-words text-muted-foreground">
          {pace}
        </span>
      ) : null}
      {jobs ? (
        <span className="text-xs break-words text-muted-foreground">
          {jobs}
        </span>
      ) : null}
    </span>
  );
}
