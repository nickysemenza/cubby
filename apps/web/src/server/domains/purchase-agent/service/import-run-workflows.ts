import type { AgentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import {
  fromManifest,
  parseSkill,
  type SkillManifestEntry,
} from "agents/skills";
import photoInventorySkill from "cubby/agent-skills/photo-inventory-import/SKILL.md?raw";
import productEnrichmentSkill from "cubby/agent-skills/product-enrichment/SKILL.md?raw";

import { skillReferences as references } from "./import-run-skill-references";
import { runInstructions } from "./run-instructions";

/** One repository skill with its `references/*.md` as readable resources. */
function skillEntry(
  raw: string,
  files: Record<string, string>,
): SkillManifestEntry {
  const parsed = parseSkill(raw);
  if (!parsed.ok) {
    throw new Error(`Bundled skill failed to parse: ${parsed.error.message}`);
  }
  const skill = parsed.value;
  return {
    name: skill.name,
    description: skill.description,
    body: skill.body,
    license: skill.license,
    compatibility: skill.compatibility,
    metadata: skill.metadata,
    allowedTools:
      skill.allowedTools.length > 0 ? skill.allowedTools.join(" ") : undefined,
    resources: Object.entries(files).map(([file, content]) => ({
      path: `references/${file.slice(file.lastIndexOf("/") + 1)}`,
      kind: "reference",
      content,
    })),
  };
}

const fromBundle = (id: string, skills: SkillManifestEntry[]) =>
  fromManifest({
    id,
    fingerprint: `${id}:${skills.map((skill) => skill.name).join(",")}`,
    skills,
  });

/** The run carries identity and tools; the workflow is shared Markdown. */
export function workflowForRun(
  purpose: AgentImportRunPurpose,
  runId: string,
  options: { escalation?: boolean } = {},
) {
  const enrichment = skillEntry(
    productEnrichmentSkill,
    references["product-enrichment"],
  );
  if (purpose === "agent_work")
    return {
      skills: fromBundle("cubby-agent-work", [enrichment]),
      instructions: runInstructions(purpose, runId),
    };
  if (purpose === "photo_inventory") {
    return {
      skills: fromBundle("cubby-photo-inventory", [
        skillEntry(photoInventorySkill, references["photo-inventory-import"]),
        enrichment,
      ]),
      instructions: runInstructions(purpose, runId),
    };
  }
  return {
    skills: null,
    instructions: runInstructions(purpose, runId, options.escalation),
  };
}
