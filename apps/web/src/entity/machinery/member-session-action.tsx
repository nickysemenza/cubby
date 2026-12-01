import { copyTextWithToast } from "~/lib/clipboard";
import { Button } from "~/ui/primitives/button";

/** A Member session starts in the member's agent, outside Cubby. */
export function MemberSessionAction({ record }: { record?: string }) {
  const prompt = record
    ? `Use the member-session-drain skill to investigate ${record} in Cubby. Read its current evidence and work, preserve member decisions, and use the owning operations.`
    : "Use the member-session-drain skill to work Cubby's Agent queue. Read current work and evidence, preserve member decisions, and use the owning operations.";
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => void copyTextWithToast(prompt, "Session prompt copied")}
    >
      Copy Member session prompt
    </Button>
  );
}
