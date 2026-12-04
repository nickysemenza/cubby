import type { AgentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import photoWorkflow from "cubby/agent-skills/photo-inventory-import/references/run-workflow.md?raw";
import extractionRules from "cubby/agent-skills/purchase-import/references/extraction.md?raw";
import settlementRules from "cubby/agent-skills/purchase-import/references/financial-settlement.md?raw";
import mailImportWorkflow from "cubby/agent-skills/purchase-import/references/mail-import.md?raw";

/**
 * Said only to a primary that can escalate (`escalation.ts`), so a Run
 * without an escalation model keeps its instructions and prompt cache.
 */
const ESCALATION_INSTRUCTIONS = `## Escalation

You can ask a stronger model one question about the current Email with
\`escalate_import_work\`, classified as extraction, identity, contradiction, or
unclassified when you cannot classify it reliably. Ask only when stronger
reasoning over the Email could settle a specific fact; put that fact in
\`question\` and what you already established in \`facts\`. The answer comes
back to you: you keep this Email and make every write. Each Email may ask twice.
A missing original, a member-only decision, a source held by another Run or a
transient provider failure is not a reasoning problem: follow its owning
recovery policy or resolve this Email unresolved with the exact gap, then claim
the next. A schema refusal names its repair contract; correct it once instead
of repeating unchanged calls. An unresolved outcome or prepare refusal never
automatically asks a stronger model.
`;

/** The run carries identity and tools; the workflow is shared Markdown. */
export function workflowForRun(
  purpose: AgentImportRunPurpose,
  runId: string,
  options: { escalation?: boolean } = {},
) {
  if (purpose === "photo_inventory") {
    return {
      instructions: photoWorkflow.replaceAll("{{runId}}", runId),
    };
  }
  return {
    instructions: [
      mailImportWorkflow,
      extractionRules,
      settlementRules,
      ...(options.escalation ? [ESCALATION_INSTRUCTIONS] : []),
    ].join("\n\n"),
  };
}
