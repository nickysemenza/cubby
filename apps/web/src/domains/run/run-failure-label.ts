import { humanizeKey } from "./ui/run-view-model";

const FAILURE_CODE_LABEL: Record<string, string> = {
  agent_failed: "Agent stopped with an error",
  agent_aborted: "Agent was interrupted",
  dispatch_failed: "Could not start the agent",
  dispatch_aborted: "Dispatch was aborted",
  execution_limit: "AI funding limit reached",
  job_failed: "Background work failed",
  user_cancelled: "Stopped by member",
  run_cancelled: "Run cancelled",
  stale_run_reaped: "Stopped after timing out",
  auth_required: "Account needs re-authorization",
};

/** What a Run's failure code means, in words a member can read. */
export function failureCodeTitle(code: string | null): string {
  if (!code) return "Run failed";
  return FAILURE_CODE_LABEL[code] ?? humanizeKey(code);
}
