import { machineryCostLabel } from "@cubby/schemas/field-envelope-presentation";
import {
  formatRunWorkPhaseEstimate,
  type RunWorkPhase,
} from "@cubby/schemas/run-work-progress";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useEffect, useState } from "react";

import type { RunDetail } from "~/domains/run/run.contract";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCompactCount } from "~/lib/number-format";
import { StateBadge } from "~/ui/domain/state-badge";
import { BreakdownIcon } from "~/ui/icons/breakdown.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { InspectorIcon } from "~/ui/icons/inspector.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { Kbd } from "~/ui/primitives/kbd";
import { Pill } from "~/ui/primitives/pill";

import type {
  AnnunciatorTile,
  AnnunciatorTileId,
  ContextTelemetry,
} from "./run-annunciator";
import {
  formatRunErrorReport,
  type ArmedRunCommand,
  unifiedRunCommands,
} from "./run-console-shared";
import {
  clockTime,
  formatAge,
  formatCountdown,
  VERDICT_BADGE,
  verdictReason,
} from "./run-health-model";
import { RunPhaseWaterfall, type WaterfallMarker } from "./run-phase-waterfall";
import type { RunOverview } from "./run-view-model";

const TILE_TONE: Record<AnnunciatorTile["severity"], string> = {
  quiet: "border-border bg-card text-muted-foreground",
  info: "border-info/35 bg-info-surface text-foreground",
  warning: "border-warning/45 bg-warning-surface text-warning-ink",
  fault: "border-destructive/50 bg-destructive-surface text-destructive",
};

/**
 * Dark-cockpit annunciator band: tiles stay quiet when nominal and illuminate
 * on active faults; during a cascade, exactly one tile bears the `1st` root-cause
 * badge (ISA-18.2 first-out).
 */
export function AnnunciatorStrip({
  tiles,
  mode = "full",
  onSelectTile,
}: {
  tiles: readonly AnnunciatorTile[];
  /** `compact` shows only lit/fault tiles as crisp pills; `full` renders the 8-tile control band. */
  mode?: "compact" | "full";
  onSelectTile?: (id: AnnunciatorTileId) => void;
}) {
  if (mode === "compact") {
    const lit = tiles.filter(
      (tile) =>
        (tile.id !== "state" || tile.firstOut) &&
        (tile.firstOut ||
          tile.severity === "fault" ||
          tile.severity === "warning"),
    );
    if (lit.length === 0) return null;
    return (
      <div
        className="flex flex-wrap items-center gap-1.5"
        aria-label="Active run alerts"
      >
        {lit.map((tile) => (
          <button
            key={tile.id}
            type="button"
            onClick={() => onSelectTile?.(tile.id)}
            title={tile.detail ?? `${tile.label}: ${tile.value}`}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-chip border px-2 py-0.5 text-2xs font-medium tabular-nums transition-colors",
              TILE_TONE[tile.severity],
              onSelectTile && "cursor-pointer hover:brightness-95",
            )}
          >
            {tile.firstOut ? (
              <span className="rounded bg-destructive px-1 py-px font-mono text-2xs font-semibold text-destructive-foreground">
                1st
              </span>
            ) : null}
            <span className="tracking-[0.03em] uppercase opacity-80">
              {tile.label}
            </span>
            <span className="font-mono font-semibold">{tile.value}</span>
            {tile.detail ? (
              <span className="hidden truncate opacity-85 sm:inline">
                · {tile.detail}
              </span>
            ) : null}
          </button>
        ))}
      </div>
    );
  }

  return (
    <div
      className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 xl:grid-cols-8"
      aria-label="Run annunciator panel"
      data-testid="run-annunciator-band"
    >
      {tiles.map((tile) => (
        <button
          key={tile.id}
          type="button"
          onClick={() => onSelectTile?.(tile.id)}
          className={cn(
            "relative flex min-w-0 flex-col gap-0.5 rounded-well border px-2.5 py-1.5 text-left transition-colors",
            TILE_TONE[tile.severity],
            onSelectTile && "cursor-pointer hover:border-hairline-strong",
          )}
        >
          <div className="flex items-center justify-between gap-1">
            <span className="truncate text-2xs font-medium tracking-[0.04em] uppercase opacity-75">
              {tile.label}
            </span>
            {tile.firstOut ? (
              <span className="shrink-0 rounded bg-destructive px-1 py-px font-mono text-2xs font-semibold text-destructive-foreground">
                1st
              </span>
            ) : null}
          </div>
          <span
            className={cn(
              "truncate font-mono text-xs font-semibold tabular-nums",
              tile.severity === "quiet" && "text-foreground",
            )}
          >
            {tile.value}
          </span>
          {tile.detail ? (
            <span className="truncate text-2xs opacity-80">{tile.detail}</span>
          ) : null}
          {tile.ratio !== undefined ? (
            <span
              aria-hidden="true"
              className="mt-0.5 block h-1 w-full overflow-hidden rounded-full bg-well"
            >
              <span
                className={cn(
                  "block h-full rounded-full transition-[width] duration-300",
                  tile.severity === "fault"
                    ? "bg-destructive"
                    : tile.severity === "warning"
                      ? "bg-warning"
                      : "bg-running",
                )}
                style={{ width: `${Math.round(tile.ratio * 100)}%` }}
              />
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

/**
 * Sticky 2-row Run Deck for Orchard Console:
 * - Row 1: Authoritative verdict + first-out fault pills + inline 2-step armed controls + `T` timeline toggle + `V` Telemetry Deck toggle
 * - Row 2: Unified gauge strip (wall time, liveness drain bar, lease/wake countdown, AI cost + cache %, context fill, active work remaining)
 * - Expandable (`T`): Synchronized Phase Waterfall with beat markers
 */
export function RunDeck({
  run,
  workPhase,
  tiles,
  context,
  now,
  hasActiveAgent,
  overview,
  markers,
  cursorMs,
  onSelectTime,
  onSelectMarker,
  onExecuteControl,
  onAbortAgent,
  controlPending,
  controlError,
  onOpenTelemetryDeck,
  onOpenMachinery,
}: {
  run: RunDetail;
  workPhase: RunWorkPhase | null;
  tiles: readonly AnnunciatorTile[];
  context: ContextTelemetry;
  now: number;
  hasActiveAgent: boolean;
  overview: RunOverview | null;
  markers: readonly WaterfallMarker[];
  cursorMs: number | null;
  onSelectTime: (atMs: number | null) => void;
  onSelectMarker: (markerId: string) => void;
  onExecuteControl: (
    action: NonNullable<ArmedRunCommand["controlAction"]>,
  ) => void;
  onAbortAgent: () => void;
  controlPending: boolean;
  controlError: Error | null;
  onOpenTelemetryDeck: () => void;
  onOpenMachinery: () => void;
}) {
  const { health } = run;
  const badge = VERDICT_BADGE[health.verdict];
  const [timelineOpen, setTimelineOpen] = useState(
    () =>
      health.verdict === "stalled" ||
      health.verdict === "held" ||
      Boolean(overview),
  );
  const [armedId, setArmedId] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);

  useScopedHotkeys((event) => {
    if (event.key !== "t" && event.key !== "T") return false;
    if (event.metaKey || event.ctrlKey || event.altKey || event.repeat)
      return false;
    setTimelineOpen((open) => !open);
    return true;
  });

  useEffect(() => {
    if (!receipt) return;
    const id = setTimeout(() => setReceipt(null), 6_000);
    return () => clearTimeout(id);
  }, [receipt]);

  const commands = unifiedRunCommands(run, hasActiveAgent);
  const armedCommand = commands.find((cmd) => cmd.id === armedId) ?? null;
  const errorReport = formatRunErrorReport(run);

  const wallMs = Math.max(
    0,
    (run.endedAt ? Date.parse(run.endedAt) : now) - Date.parse(run.startedAt),
  );
  const ended = health.verdict === "ended";
  const heartbeatTile = tiles.find((t) => t.id === "heartbeat");
  const activeWork =
    !ended && workPhase
      ? formatRunWorkPhaseEstimate(
          workPhase,
          formatInstant(workPhase.sampledAt, "dateShortTime"),
        )
      : null;

  const confirmCommand = (cmd: ArmedRunCommand) => {
    setArmedId(null);
    if (cmd.kind === "abort_agent") {
      onAbortAgent();
      setReceipt("Abort requested · awaiting agent stop");
      return;
    }
    if (cmd.controlAction) {
      onExecuteControl(cmd.controlAction);
      setReceipt(`${cmd.label} sent · awaiting observed state`);
    }
  };

  return (
    <section
      aria-label="Run control deck"
      data-testid="run-deck"
      className="sticky top-0 z-20 -mx-3 border-b border-border bg-card/95 px-3 py-2.5 backdrop-blur-sm sm:-mx-4 sm:px-4"
    >
      {/* Row 1: Verdict, first-out alerts, armed controls, timeline/deck toggles */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <StateBadge
            option={{ label: badge.label, stage: badge.stage }}
            phase={badge.phase}
            stalled={health.verdict === "stalled"}
            reason={verdictReason(health, now)}
            size="header"
          />
          {health.waitingOn?.cause === "funding" ? (
            <Link
              to="/system/infra"
              search={{ view: "usage" }}
              hash="ai-funding"
              className="text-xs font-medium text-link hover:underline"
            >
              AI funding
            </Link>
          ) : null}
          {health.lastWatchdogNudgeAt ? (
            <Pill className="border-border text-muted-foreground">
              Nudged {clockTime(health.lastWatchdogNudgeAt)}
            </Pill>
          ) : null}
          <AnnunciatorStrip
            tiles={tiles}
            mode="compact"
            onSelectTile={() => onOpenMachinery()}
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {commands.map((cmd) => (
            <Button
              key={cmd.id}
              type="button"
              size="sm"
              variant={
                armedId === cmd.id
                  ? "default"
                  : cmd.tone === "primary"
                    ? "default"
                    : "outline"
              }
              aria-pressed={armedId === cmd.id}
              disabled={controlPending}
              onClick={() =>
                setArmedId((current) => (current === cmd.id ? null : cmd.id))
              }
            >
              {cmd.label}
            </Button>
          ))}
          {errorReport ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() =>
                void copyTextWithToast(errorReport, "Copied Run error")
              }
            >
              <CopyIcon className="size-3.5" aria-hidden="true" />
              Copy error
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant={timelineOpen ? "secondary" : "ghost"}
            aria-expanded={timelineOpen}
            title="Toggle phase timeline (T)"
            onClick={() => setTimelineOpen((open) => !open)}
          >
            <BreakdownIcon className="size-3.5" aria-hidden="true" />
            Timeline
            <Kbd className="ml-0.5 hidden sm:inline-flex">T</Kbd>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            title="Open Telemetry Deck / Full Record (V)"
            onClick={onOpenTelemetryDeck}
          >
            <InspectorIcon className="size-3.5" aria-hidden="true" />
            Deck
            <Kbd className="ml-0.5 hidden sm:inline-flex">V</Kbd>
          </Button>
        </div>
      </div>

      {/* Inline 2-step preflight confirmation bar */}
      {armedCommand ? (
        <fieldset className="mt-2 flex flex-wrap items-center gap-2 rounded-well border border-warning/40 bg-warning-surface px-2.5 py-1.5 text-xs">
          <legend className="sr-only">Confirm {armedCommand.label}</legend>
          <Badge variant="warning">Armed</Badge>
          <p className="min-w-0 flex-1 text-foreground">
            {armedCommand.preflight}
          </p>
          <Button
            type="button"
            size="sm"
            variant={
              armedCommand.tone === "destructive" ? "destructive" : "default"
            }
            disabled={controlPending}
            onClick={() => confirmCommand(armedCommand)}
          >
            {controlPending
              ? "Working…"
              : `Confirm ${armedCommand.label.toLowerCase()}`}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={controlPending}
            onClick={() => setArmedId(null)}
          >
            Cancel
          </Button>
        </fieldset>
      ) : null}

      {receipt ? (
        <output className="mt-1.5 block font-mono text-2xs text-muted-foreground">
          {receipt}
        </output>
      ) : null}

      {controlError ? (
        <div className="mt-2">
          <ActionFailureNotice
            title="Couldn't change the run"
            error={controlError}
          />
        </div>
      ) : null}

      {/* Row 2: Unified gauge strip (each metric appears once) */}
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border/70 pt-2 text-xs text-muted-foreground tabular-nums">
        <span className="inline-flex items-center gap-1.5">
          <span>Wall</span>
          <strong className="font-mono font-semibold text-foreground">
            {formatDuration(wallMs)}
          </strong>
        </span>

        {!ended && health.heartbeatAgeS !== null ? (
          <span className="inline-flex items-center gap-1.5">
            <span>Heartbeat</span>
            <strong
              className={cn(
                "font-mono font-semibold",
                heartbeatTile?.severity === "fault"
                  ? "text-destructive"
                  : heartbeatTile?.severity === "warning"
                    ? "text-warning-ink"
                    : "text-foreground",
              )}
            >
              {formatAge(health.heartbeatAgeS)} ago
            </strong>
            {heartbeatTile?.ratio !== undefined ? (
              <span
                aria-hidden="true"
                className="inline-block h-1.5 w-10 overflow-hidden rounded-full bg-well"
              >
                <span
                  className={cn(
                    "block h-full rounded-full",
                    heartbeatTile.severity === "fault"
                      ? "bg-destructive"
                      : heartbeatTile.severity === "warning"
                        ? "bg-warning"
                        : "bg-running",
                  )}
                  style={{ width: `${Math.round(heartbeatTile.ratio * 100)}%` }}
                />
              </span>
            ) : null}
          </span>
        ) : null}

        {!ended && health.lease ? (
          <span className="inline-flex items-center gap-1.5">
            <span>Lease</span>
            <strong
              className={cn(
                "font-mono font-semibold",
                health.lease.expired ? "text-destructive" : "text-foreground",
              )}
            >
              {health.lease.executor ?? "executor"}
              {health.lease.deadline
                ? health.lease.expired
                  ? ` · expired ${clockTime(health.lease.deadline)}`
                  : ` · ${clockTime(health.lease.deadline)}`
                : ""}
            </strong>
          </span>
        ) : null}

        {!ended && health.nextWakeAt ? (
          <span className="inline-flex items-center gap-1.5">
            <span>Wake</span>
            <strong className="font-mono font-semibold text-foreground">
              {formatCountdown(Date.parse(health.nextWakeAt), now)}
            </strong>
            {health.wakeSource ? (
              <span className="text-2xs">({health.wakeSource})</span>
            ) : null}
          </span>
        ) : null}

        {health.cost.micros > 0 || health.cost.tokensIn > 0 ? (
          <span className="inline-flex items-center gap-1.5">
            <span>AI</span>
            <strong className="font-mono font-semibold text-foreground">
              {machineryCostLabel(health.cost.micros)}
            </strong>
            <span className="font-mono text-2xs">
              {formatCompactCount(health.cost.tokensIn, 1)} in ·{" "}
              {formatCompactCount(health.cost.tokensOut, 1)} out
              {context.cacheHitPercent !== null
                ? ` · ${context.cacheHitPercent}% cached`
                : ""}
            </span>
          </span>
        ) : null}

        {context.latestInputTokens > 0 ? (
          <span className="inline-flex items-center gap-1.5">
            <span>Context</span>
            <strong className="font-mono font-semibold text-foreground">
              {context.fillPercent !== null
                ? `${context.fillPercent}%`
                : formatCompactCount(context.latestInputTokens, 1)}
            </strong>
            {context.fillPercent !== null ? (
              <span
                aria-hidden="true"
                className="inline-block h-1.5 w-10 overflow-hidden rounded-full bg-well"
              >
                <span
                  className={cn(
                    "block h-full rounded-full",
                    context.fillPercent >= 85 ? "bg-warning" : "bg-link",
                  )}
                  style={{ width: `${context.fillPercent}%` }}
                />
              </span>
            ) : null}
          </span>
        ) : null}

        {activeWork ? (
          <span className="inline-flex items-center gap-1.5">
            <span>Remaining</span>
            <strong className="font-mono font-semibold text-foreground">
              {activeWork}
            </strong>
          </span>
        ) : null}
      </div>

      {/* Expandable synchronized phase waterfall (`T`) */}
      {timelineOpen ? (
        <div className="mt-2.5 border-t border-border pt-2.5">
          <RunPhaseWaterfall
            health={health}
            overview={overview}
            waitUntil={health.waitingOn?.until ?? null}
            now={now}
            markers={markers}
            cursorMs={cursorMs}
            onSelectTime={onSelectTime}
            onSelectMarker={onSelectMarker}
            compact
          />
        </div>
      ) : null}
    </section>
  );
}
