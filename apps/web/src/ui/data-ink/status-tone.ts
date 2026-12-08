import type { KernelStage } from "@cubby/schemas/kernel/stage";
import { selectControlOptions } from "@cubby/schemas/select-control-options";

import { STAGE_PRESENTATION } from "~/ui/domain/state-badge";
import type { BadgeVariant } from "~/ui/primitives/badge";

/**
 * A badge tone per stage, read off `StateBadge`'s stage table: the filled
 * exception stages keep their colour (needs you is the needs blue, stuck
 * destructive); every other stage is a quiet secondary badge.
 */
const stageBadge = (stage: KernelStage): BadgeVariant =>
  STAGE_PRESENTATION[stage].fill === null
    ? "secondary"
    : stage === "stuck"
      ? "destructive"
      : "default";

/** Routine states stay quiet; only a member gap or a failure calls for attention. */
export function statusTone(
  domain: "task" | "project" | "audit" | "confidence",
  value: string | null | undefined,
): BadgeVariant {
  if (domain === "audit" || domain === "confidence") return "secondary";
  const options =
    domain === "task"
      ? selectControlOptions.taskStatus
      : selectControlOptions.projectStatus;
  const option = options.find((option) => option.value === value);
  return option?.stage ? stageBadge(option.stage) : "slate";
}

/** Text-colour class for a tone, for status shown as plain text rather than a chip. */
export const badgeToneTextClass = {
  default: "text-primary",
  secondary: "text-muted-foreground",
  destructive: "text-destructive",
  positive: "text-positive",
  warning: "text-warning-ink",
  plum: "text-plum",
  slate: "text-slate",
  outline: "text-muted-foreground",
  info: "text-info",
  signal: "text-signal-ink",
  urgency: "text-urgency",
} satisfies Record<BadgeVariant, string>;
