import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { glob, readFile } from "node:fs/promises";
import { posix, resolve } from "node:path";

import { sourceFileUrl } from "@cubby/schemas/values/repository";

import { type EntityArtifacts, tsModule } from "./artifacts.ts";

import { PLAYBOOK_SKILLS, SKILLS_ROOT } from "./playbook-skills.ts";

const LINK = /(?<!!)\[([^\]]*)\]\(([^)\s]+)\)/gu;
const PLAYBOOK_SKILL_SET = new Set<string>(PLAYBOOK_SKILLS);

interface PlaybookSkillResource {
  readonly uri: string;
  /** Key into `PLAYBOOK_FILES`, using the URI for a distinct shared copy. */
  readonly file: string;
  readonly digest: string;
  readonly size: number;
}

interface PlaybookSkill {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly uri: string;
  readonly frontmatter: Readonly<{
    name: string;
    description: string;
    [key: string]: string;
  }>;
  readonly files: readonly string[];
  readonly resources: readonly PlaybookSkillResource[];
}

interface PlaybookBundle {
  readonly skills: readonly PlaybookSkill[];
  /** Every served file by repository path, links rewritten. */
  readonly files: Readonly<Record<string, string>>;
}

/** SKILL.md YAML frontmatter (single-line scalar fields), verbatim for SEP-2640. */
function skillFrontmatter(raw: string, path: string) {
  const block = /^---\n([\s\S]*?)\n---\n/u.exec(raw)?.[1];
  if (!block) throw new Error(`${path}: missing YAML frontmatter block`);
  const fields: Record<string, string> = {};
  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0)
      throw new Error(`${path}: unsupported frontmatter line: ${line}`);
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  const { name, description } = fields;
  if (!name || !description)
    throw new Error(`${path}: frontmatter needs name and description`);
  return { ...fields, name, description };
}

/** Relative links resolved against `from`, as repository paths plus anchor. */
function localTargets(root: string, from: string, markdown: string) {
  const targets: { raw: string; path: string; anchor: string }[] = [];
  for (const match of markdown.matchAll(LINK)) {
    const raw = match[2] ?? "";
    if (/^(?:[a-z][a-z+.-]*:|#|\/)/iu.test(raw)) continue;
    const [file = "", anchor = ""] = raw.split("#", 2);
    const path = posix.normalize(posix.join(posix.dirname(from), file));
    if (path.startsWith("..") || !existsSync(resolve(root, path)))
      throw new Error(
        `${from}: link ${raw} does not resolve in the repository`,
      );
    targets.push({ raw, path, anchor: anchor ? `#${anchor}` : "" });
  }
  return targets;
}

/**
 * Depth-1 virtual path inside a skill's `skill://<name>/` tree for a 1-hop
 * linked repo or cross-skill reference file. Keeping it at depth 1 (`shared/*`)
 * matches `references/*`, so relative `../shared/*` links resolve identically
 * whether a file is read from its owning skill or mounted as a shared reference.
 */
function sharedRelativePath(repoPath: string): string {
  const trimmed = repoPath.startsWith(`${SKILLS_ROOT}/`)
    ? repoPath.slice(SKILLS_ROOT.length + 1)
    : repoPath;
  return `shared/${trimmed.replaceAll("/", "--")}`;
}

/** If `repoPath` is a household skill's `SKILL.md`, returns that skill's name. */
function playbookSkillEntryName(repoPath: string): string | null {
  const prefix = `${SKILLS_ROOT}/`;
  if (!repoPath.startsWith(prefix) || !repoPath.endsWith("/SKILL.md"))
    return null;
  const rest = repoPath.slice(prefix.length, -"/SKILL.md".length);
  return !rest.includes("/") && PLAYBOOK_SKILL_SET.has(rest) ? rest : null;
}

/** If `repoPath` lives inside a household skill folder, returns that skill's name. */
function owningSkillName(repoPath: string): string | null {
  const prefix = `${SKILLS_ROOT}/`;
  if (!repoPath.startsWith(prefix)) return null;
  const name = repoPath.slice(prefix.length).split("/")[0] ?? "";
  return PLAYBOOK_SKILL_SET.has(name) ? name : null;
}

function sha256Resource(
  uri: string,
  file: string,
  text: string,
): PlaybookSkillResource {
  const bytes = Buffer.from(text, "utf8");
  return {
    uri,
    file,
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    size: bytes.byteLength,
  };
}

/**
 * Every playbook's Markdown files plus each repository Markdown file they
 * link to (one hop). Skill files keep skill-relative links (`references/...`,
 * `shared/...`, `../<sibling>/SKILL.md`) so SEP-2640 clients and Cloudflare
 * MCP Portals resolve supporting files through `resources/read` without
 * rewriting absolute URIs; unbundled files become public GitHub URLs.
 */
async function collectPlaybooks(root: string): Promise<PlaybookBundle> {
  const sources = new Map<string, string>();
  const rawSkills: {
    name: string;
    description: string;
    path: string;
    frontmatter: PlaybookSkill["frontmatter"];
    files: string[];
    sharedTargets: Set<string>;
  }[] = [];

  for (const skill of PLAYBOOK_SKILLS) {
    const directory = `${SKILLS_ROOT}/${skill}`;
    const files: string[] = [];
    for await (const file of glob("**/*.md", { cwd: resolve(root, directory) }))
      files.push(`${directory}/${file}`);
    files.sort();
    const path = `${directory}/SKILL.md`;
    for (const file of files)
      sources.set(file, await readFile(resolve(root, file), "utf8"));
    const raw = sources.get(path);
    if (raw === undefined) throw new Error(`${path}: missing playbook entry`);
    const frontmatter = skillFrontmatter(raw, path);
    if (frontmatter.name !== skill)
      throw new Error(`${path}: name must be ${skill}`);
    rawSkills.push({
      name: frontmatter.name,
      description: frontmatter.description,
      path,
      frontmatter,
      files,
      sharedTargets: new Set<string>(),
    });
  }

  // One hop: only the skills' own links, so docs-of-docs stay GitHub links.
  for (const skill of rawSkills) {
    const skillPrefix = `${SKILLS_ROOT}/${skill.name}/`;
    for (const file of skill.files) {
      for (const { path } of localTargets(
        root,
        file,
        sources.get(file) ?? "",
      )) {
        const skillsRootPrefix = `${SKILLS_ROOT}/`;
        if (path.startsWith(skillsRootPrefix)) {
          const linkedSkill =
            path.slice(skillsRootPrefix.length).split("/")[0] ?? "";
          if (!PLAYBOOK_SKILL_SET.has(linkedSkill)) {
            throw new Error(
              `${file}: link ${path} drags engineering-only skill ${linkedSkill} into PLAYBOOK_FILES`,
            );
          }
        }
        if (!path.endsWith(".md")) continue;
        if (!sources.has(path)) {
          const content = await readFile(resolve(root, path), "utf8");
          sources.set(path, content);
        }
        if (!path.startsWith(skillPrefix) && !playbookSkillEntryName(path)) {
          skill.sharedTargets.add(path);
        }
      }
    }
  }
  // Ensure depth-1 shared slugs never collide across bundled repo paths.
  const sharedSlugOwners = new Map<string, string>();
  for (const repoPath of sources.keys()) {
    const slug = sharedRelativePath(repoPath);
    const existing = sharedSlugOwners.get(slug);
    if (existing && existing !== repoPath) {
      throw new Error(
        `Shared playbook path collision: ${existing} and ${repoPath} both map to ${slug}`,
      );
    }
    sharedSlugOwners.set(slug, repoPath);
  }

  const files: Record<string, string> = {};
  for (const [file, markdown] of [...sources].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const owner = owningSkillName(file);
    const ownerPrefix = owner ? `${SKILLS_ROOT}/${owner}/` : null;
    const fromRel = ownerPrefix ? file.slice(ownerPrefix.length) : null;
    const targets = new Map(
      localTargets(root, file, markdown).map((target) => [target.raw, target]),
    );
    files[file] = markdown.replaceAll(
      LINK,
      (whole, text: string, raw: string) => {
        const target = targets.get(raw);
        if (!target) return whole;
        if (!owner || !sources.has(target.path)) {
          return `[${text}](${sourceFileUrl(target.path)}${target.anchor})`;
        }
        if (owner && ownerPrefix && fromRel) {
          if (target.path.startsWith(ownerPrefix)) {
            const rel = posix.relative(
              posix.dirname(fromRel),
              target.path.slice(ownerPrefix.length),
            );
            return `[${text}](${rel}${target.anchor})`;
          }
          const siblingSkill = playbookSkillEntryName(target.path);
          if (siblingSkill) {
            const rel = posix.relative(
              posix.dirname(`${owner}/${fromRel}`),
              `${siblingSkill}/SKILL.md`,
            );
            return `[${text}](${rel}${target.anchor})`;
          }
          const rel = posix.relative(
            posix.dirname(fromRel),
            sharedRelativePath(target.path),
          );
          return `[${text}](${rel}${target.anchor})`;
        }
        return `[${text}](${target.path}${target.anchor})`;
      },
    );
  }

  const skills: PlaybookSkill[] = rawSkills.map((skill) => {
    const skillPrefix = `${SKILLS_ROOT}/${skill.name}/`;
    const resources: PlaybookSkillResource[] = [
      ...skill.files.map((file) => {
        const uri = `skill://${skill.name}/${file.slice(skillPrefix.length)}`;
        return sha256Resource(uri, file, files[file] ?? "");
      }),
      ...[...skill.sharedTargets]
        .sort((a, b) => a.localeCompare(b))
        .map((repoPath) => {
          const uri = `skill://${skill.name}/${sharedRelativePath(repoPath)}`;
          const markdown = sources.get(repoPath) ?? "";
          const targets = new Map(
            localTargets(root, repoPath, markdown).map((target) => [
              target.raw,
              target,
            ]),
          );
          const rewritten = markdown.replaceAll(
            LINK,
            (whole, text: string, raw: string) => {
              const target = targets.get(raw);
              if (!target) return whole;
              const sibling = playbookSkillEntryName(target.path);
              const mounted = target.path.startsWith(skillPrefix)
                ? `skill://${skill.name}/${target.path.slice(skillPrefix.length)}`
                : sibling
                  ? `skill://${sibling}/SKILL.md`
                  : skill.sharedTargets.has(target.path)
                    ? `skill://${skill.name}/${sharedRelativePath(target.path)}`
                    : sourceFileUrl(target.path);
              return `[${text}](${mounted}${target.anchor})`;
            },
          );
          const file = rewritten === files[repoPath] ? repoPath : uri;
          files[file] = rewritten;
          return sha256Resource(uri, file, rewritten);
        }),
    ].sort((a, b) => a.uri.localeCompare(b.uri));
    return {
      name: skill.name,
      description: skill.description,
      path: skill.path,
      uri: `skill://${skill.name}/SKILL.md`,
      frontmatter: skill.frontmatter,
      files: skill.files,
      resources,
    };
  });

  return { skills, files };
}

export async function renderPlaybookArtifact(
  root: string,
): Promise<EntityArtifacts> {
  const bundle = await collectPlaybooks(root);
  return {
    relativePath: "apps/web/src/server/generated/playbooks.gen.ts",
    source: tsModule({
      consts: [
        { name: "PLAYBOOK_SKILLS", value: bundle.skills },
        {
          name: "PLAYBOOK_FILES",
          type: "Readonly<Record<string, string>>",
          value: bundle.files,
        },
      ],
    }),
  };
}
