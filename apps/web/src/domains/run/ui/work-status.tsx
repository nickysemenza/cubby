import type { StepWait } from "~/domains/run/ui/run-view-model";
import { WaitingIcon } from "~/ui/icons/waiting.gen";
import { EnumPill } from "~/ui/primitives/enum-pill";

/** A run condition's color, for `EnumPill` with `optionRole="status"`. */
export const STATUS_TONE_COLOR = {
  info: "var(--info)",
  positive: "var(--positive)",
  warning: "var(--warning)",
  destructive: "var(--destructive)",
  neutral: "var(--neutral-status)",
} as const;
export type StatusTone = keyof typeof STATUS_TONE_COLOR;

/** Why work is not moving: a tone pill, its window, and the raw stored detail. */
export function WaitNotice({ wait }: { wait: StepWait }) {
  const tone =
    wait.reason === "retry"
      ? "warning"
      : wait.reason === "ai_funding_window"
        ? "warning"
        : "info";
  return (
    <div className="grid gap-1.5" data-testid="wait-notice">
      <div className="flex flex-wrap items-center gap-2">
        <EnumPill
          optionRole="status"
          color={STATUS_TONE_COLOR[tone]}
          icon={<WaitingIcon />}
        >
          {wait.label}
        </EnumPill>
        {wait.until ? (
          <span className="text-xs text-muted-foreground">{wait.until}</span>
        ) : null}
      </div>
      {wait.raw ? (
        <pre className="max-h-[30vh] overflow-auto rounded-lg bg-muted px-2.5 py-2 font-mono text-xs/4.25 break-words whitespace-pre-wrap text-foreground">
          {wait.raw}
        </pre>
      ) : null}
    </div>
  );
}
