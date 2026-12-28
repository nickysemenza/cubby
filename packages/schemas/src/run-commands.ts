import { z } from "zod";

/** What a member can tell a Run to do. `run.command` takes one of these ids. */
export const runCommandId = z.enum([
  "resume",
  "pause",
  "wake_now",
  "retry_failed_slice",
  "retry_dispatch",
  "abort_dispatch",
  "cancel",
  "abort_agent",
  "retry",
  "restart",
]);
export type RunCommandId = z.infer<typeof runCommandId>;

/**
 * One command a Run accepts from the member reading it. The server decides the
 * list and its wording; a client draws it and sends `id` and `revision` back.
 */
export const runCommand = z.object({
  id: runCommandId,
  label: z.string().min(1),
  /** One sentence on what it will do. */
  description: z.string().min(1),
  tone: z.enum(["primary", "outline", "destructive"]),
  /** Ask before running it. */
  confirm: z.boolean(),
  /**
   * Changes with the Run's status, attempt, dispatch, successor and targets.
   * Drop an open confirm step when it changes; `run.command` refuses an old one.
   */
  revision: z.string().min(1),
});
export type RunCommand = z.infer<typeof runCommand>;

/** The commands record lists and bulk selection offer as entity verbs. */
export const RUN_ROW_COMMANDS = [
  "pause",
  "resume",
  "retry",
  "restart",
] as const satisfies readonly RunCommandId[];
/** Why a row command is not offered, keyed by command. */
export const runCommandRefusals = z.partialRecord(
  z.enum(RUN_ROW_COMMANDS),
  z.string(),
);
export type RunCommandRefusals = z.infer<typeof runCommandRefusals>;
