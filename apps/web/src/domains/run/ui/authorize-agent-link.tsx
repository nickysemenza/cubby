import type { RunDetail } from "~/domains/run/run.contract";

/** Starts the agent's permission flow; its callback resumes the member's paused Runs. */
function AuthorizeAgentLink() {
  return (
    <a
      href="/api/import/agent/oauth/start"
      className="inline-flex items-center rounded-chip text-xs font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
    >
      Authorize agent
    </a>
  );
}

/** The link authorizes whoever presses it, so only the Run's own member gets it. */
export function RunAuthorizeAgentLink({ run }: { run: RunDetail }) {
  return run.health.waitingOn?.cause === "authorization" &&
    run.controlledByViewer ? (
    <AuthorizeAgentLink />
  ) : null;
}
