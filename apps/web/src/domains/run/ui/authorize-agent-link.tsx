import type { RunDetail } from "~/domains/run/run.contract";

/** Starts the agent's permission flow; its callback resumes the member's paused Runs. */
export function AuthorizeAgentLink() {
  return (
    <a
      href="/api/import/agent/oauth/start"
      className="text-xs font-medium text-link hover:underline"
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
