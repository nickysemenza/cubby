/**
 * The household skills every MCP client reads as playbooks (`playbook` tool
 * and SEP-2640 `io.modelcontextprotocol/skills` `skill://` resources).
 * Engineering skills stay repository-only.
 */
export const PLAYBOOK_SKILLS = [
  "purchase-import",
  "financial-evidence-import",
  "product-enrichment",
  "record-work",
  "cubby-meal-logging",
  "log-household-maintenance",
  "photo-inventory-import",
  "garden-plan-import",
  "diagnose-silent-feed",
] as const;

export const SKILLS_ROOT = ".agents/skills";
