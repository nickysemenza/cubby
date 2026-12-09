/**
 * A record's display stage, in precedence order: the first that applies wins.
 * UI-only vocabulary for status pills and badges.
 */
export type RecordStage =
  | "ended"
  | "stuck"
  | "working"
  | "needs_you"
  | "waiting"
  | "done";
