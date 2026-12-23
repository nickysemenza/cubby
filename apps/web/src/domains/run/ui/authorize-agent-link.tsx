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
