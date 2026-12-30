import {
  ProtocolError,
  ProtocolErrorCode,
  type Resource,
} from "@modelcontextprotocol/server";
import {
  type Skill,
  SkillsExtension,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";

import { createAppError } from "~/server/errors/app-error";
import {
  PLAYBOOK_FILES,
  PLAYBOOK_SKILLS,
} from "~/server/generated/playbooks.gen";

/** Above this size an unsectioned read returns the outline, not the text. */
const PLAYBOOK_READ_LIMIT = 40_000;

/** Static per Worker deploy; 5 min freshness hint per SEP-2640 examples. */
const SKILLS_CACHE_HINT = {
  ttlMs: 300_000,
  cacheScope: "public",
} as const;

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)\r?$/u;

function canonicalSkillUri(uri: string): string | undefined {
  try {
    return new URL(uri).href;
  } catch {
    return undefined;
  }
}

const SKILL_ENTRIES: readonly Skill[] = PLAYBOOK_SKILLS.map((skill) => ({
  uri: skill.uri,
  frontmatter: { ...skill.frontmatter },
  resources: skill.resources.map(({ uri, digest, size }) => ({
    uri,
    digest,
    size,
  })),
})).toSorted((a, b) => a.uri.localeCompare(b.uri));

const SKILL_BY_URI = new Map<string, Skill>(
  SKILL_ENTRIES.map((entry) => [entry.uri, entry]),
);

const FILE_BY_URI = new Map<string, string>();
const FILE_BY_SCOPED_PATH = new Map<string, string>();
const RELATIVE_PATH_MATCHES = new Map<string, Set<string>>();

for (const skill of PLAYBOOK_SKILLS) {
  for (const resource of skill.resources) {
    FILE_BY_URI.set(resource.uri, resource.file);
    const scopedPath = resource.uri.slice("skill://".length);
    FILE_BY_SCOPED_PATH.set(scopedPath, resource.file);
    const skillPrefix = `${skill.name}/`;
    const relative = scopedPath.slice(skillPrefix.length);
    const matches = RELATIVE_PATH_MATCHES.get(relative) ?? new Set<string>();
    matches.add(resource.file);
    RELATIVE_PATH_MATCHES.set(relative, matches);
  }
}

const FILE_BY_UNIQUE_RELATIVE_PATH = new Map<string, string>();
for (const [relative, files] of RELATIVE_PATH_MATCHES) {
  if (files.size === 1) {
    for (const only of files) {
      FILE_BY_UNIQUE_RELATIVE_PATH.set(relative, only);
    }
  }
}

const LISTED_SKILL_RESOURCES: readonly Resource[] = PLAYBOOK_SKILLS.flatMap(
  (skill) => {
    const ownFiles = new Set<string>(skill.files);
    return skill.resources
      .filter((resource) => ownFiles.has(resource.file))
      .map((resource) => {
        const isEntry = resource.uri === skill.uri;
        return {
          uri: resource.uri,
          name: isEntry ? skill.name : resource.uri.slice("skill://".length),
          description: isEntry
            ? skill.description
            : `Supporting reference for the ${skill.name} skill.`,
          mimeType: "text/markdown",
          size: resource.size,
        };
      });
  },
).toSorted((a, b) => a.uri.localeCompare(b.uri));

const cubbySkillSource: SkillSource = {
  async list({ cursor }) {
    if (cursor !== undefined) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "Invalid cursor",
      );
    }
    return { skills: [...SKILL_ENTRIES] };
  },
  async get(uri) {
    const canonical = canonicalSkillUri(uri);
    return canonical ? SKILL_BY_URI.get(canonical) : undefined;
  },
  async read(uri) {
    const canonical = canonicalSkillUri(uri);
    const file = canonical ? FILE_BY_URI.get(canonical) : undefined;
    if (!file) return undefined;
    const text = PLAYBOOK_FILES[file];
    return text === undefined ? undefined : { text, mimeType: "text/markdown" };
  },
  async listResources() {
    return [...LISTED_SKILL_RESOURCES];
  },
};

/**
 * SEP-2640 `io.modelcontextprotocol/skills` extension for Cubby's household
 * playbooks. Built once per isolate from build-time digests (`playbooks.gen.ts`)
 * and attached per request in `createMcpServer()`. `directoryRead` is omitted
 * because Cloudflare MCP Portals do not support `resources/directory/read`.
 */
export const cubbySkillsExtension = new SkillsExtension({
  source: cubbySkillSource,
  cacheHint: SKILLS_CACHE_HINT,
  strict: true,
});

/** GitHub's heading anchor: lowercase, punctuation dropped, spaces hyphenated. */
const headingSlug = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replaceAll(/\s/gu, "-");

/** Headings outside fenced code blocks, with their line index. */
function headings(lines: readonly string[]) {
  const found: { index: number; level: number; text: string; slug: string }[] =
    [];
  const slugs = new Map<string, number>();
  let fence: string | undefined;
  lines.forEach((line, index) => {
    const marker = FENCE.exec(line);
    const run = marker?.[1];
    const remainder = marker?.[2] ?? "";
    if (fence) {
      if (run?.startsWith(fence) && !remainder.trim()) fence = undefined;
      return;
    }
    if (run && (run.startsWith("~") || !remainder.includes("`"))) {
      fence = run;
      return;
    }
    const match = HEADING.exec(line);
    if (!match?.[1] || !match[2]) return;
    const base = headingSlug(match[2]);
    let slug = base;
    let suffix = slugs.get(base) ?? 0;
    while (slugs.has(slug)) slug = `${base}-${++suffix}`;
    slugs.set(base, suffix);
    slugs.set(slug, 0);
    found.push({ index, level: match[1].length, text: match[2], slug });
  });
  return found;
}

/** One section by anchor slug or heading text, through its last subsection. */
export function markdownSection(markdown: string, heading: string) {
  const lines = markdown.split("\n");
  const all = headings(lines);
  const wanted = headingSlug(heading.replace(/^#/u, ""));
  const textMatch = heading.startsWith("#")
    ? -1
    : all.findIndex((entry) => headingSlug(entry.text) === wanted);
  const start =
    textMatch >= 0
      ? textMatch
      : all.findIndex((entry) => entry.slug === wanted);
  const head = all[start];
  if (!head) return null;
  const end = all
    .slice(start + 1)
    .find((entry) => entry.level <= head.level)?.index;
  return lines.slice(head.index, end).join("\n").trimEnd();
}

const outline = (markdown: string) =>
  headings(markdown.split("\n")).map(
    (entry) => `${"#".repeat(entry.level)} ${entry.text}`,
  );

function resolvePlaybookPath(rawPath: string): string | undefined {
  const cleaned = rawPath.split("#", 1)[0] ?? "";
  if (cleaned.startsWith("skill://")) {
    const canonical = canonicalSkillUri(cleaned);
    return canonical ? FILE_BY_URI.get(canonical) : undefined;
  }
  const normalized = cleaned.replace(/^(?:\.\.?\/)+/u, "");
  if (PLAYBOOK_FILES[normalized] !== undefined) return normalized;
  return (
    FILE_BY_SCOPED_PATH.get(normalized) ??
    FILE_BY_UNIQUE_RELATIVE_PATH.get(normalized)
  );
}

export const listPlaybooks = () =>
  PLAYBOOK_SKILLS.map(({ name, description, path, files }) => ({
    name,
    description,
    path,
    files: [...files],
  }));

export function getPlaybook(name: string) {
  const skill = PLAYBOOK_SKILLS.find((entry) => entry.name === name);
  if (!skill)
    throw createAppError(
      "PLAYBOOK_NOT_FOUND",
      `No playbook ${name}; playbook.list names ${PLAYBOOK_SKILLS.map((entry) => entry.name).join(", ")}`,
    );
  return {
    name: skill.name,
    description: skill.description,
    path: skill.path,
    files: [...skill.files],
    content: PLAYBOOK_FILES[skill.path] ?? "",
  };
}

export function readPlaybookFile(path: string, heading?: string) {
  const resolved = resolvePlaybookPath(path);
  const markdown = resolved ? PLAYBOOK_FILES[resolved] : undefined;
  if (markdown === undefined)
    throw createAppError(
      "PLAYBOOK_NOT_FOUND",
      `${path} is not a playbook file; read paths linked from a playbook or listed in playbook.list files`,
    );
  if (heading) {
    const content = markdownSection(markdown, heading);
    if (content === null)
      throw createAppError(
        "PLAYBOOK_NOT_FOUND",
        `${path} has no heading ${heading}; its headings are:\n${outline(markdown).join("\n")}`,
      );
    return { path, heading, content, outline: null };
  }
  return markdown.length > PLAYBOOK_READ_LIMIT
    ? { path, heading: null, content: null, outline: outline(markdown) }
    : { path, heading: null, content: markdown, outline: null };
}
