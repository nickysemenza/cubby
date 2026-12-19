import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  type ArtifactStampSpec,
  verifyArtifactStamp,
  writeArtifactStamp,
} from "../../../tools/lib/artifact-stamp.ts";
import { CONTRACT_SNAPSHOT } from "./artifacts.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const PUBLISH_MANIFEST_REL = ".cubby-tasks/contracts-published-manifest.json";
const PUBLISH_STAMP_REL = ".cubby-tasks/contracts-published-stamp.json";

const NOISE_DIRS = new Set([
  "node_modules",
  ".git",
  "target",
  ".cloudflare",
  ".wrangler",
  ".tanstack",
  ".vinxi",
  "dist",
  "dist-ssr",
  "coverage",
  ".vitest",
  ".DS_Store",
]);

interface PublishManifest {
  readonly artifactPaths: readonly string[];
  readonly outputDirs: readonly string[];
}

function readPublishManifest(manifestPath: string): PublishManifest | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("artifactPaths" in parsed) ||
      !("outputDirs" in parsed)
    ) {
      return null;
    }
    const { artifactPaths, outputDirs } = parsed as Record<string, unknown>;
    if (
      !Array.isArray(artifactPaths) ||
      artifactPaths.length === 0 ||
      !artifactPaths.every((entry) => typeof entry === "string") ||
      !Array.isArray(outputDirs) ||
      !outputDirs.every((entry) => typeof entry === "string")
    ) {
      return null;
    }
    return { artifactPaths, outputDirs };
  } catch {
    return null;
  }
}

function writePublishManifest(
  manifestPath: string,
  manifest: PublishManifest,
): void {
  mkdirSync(dirname(manifestPath), { recursive: true });
  const temp = `${manifestPath}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(manifest)}\n`);
  renameSync(temp, manifestPath);
}

function sha256File(filePath: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

/** Drop directories already covered by a parent directory in the list. */
function pruneNestedDirs(dirs: readonly string[]): string[] {
  const sorted = [...new Set(dirs)].sort();
  const kept: string[] = [];
  for (const dir of sorted) {
    if (kept.some((parent) => dir === parent || dir.startsWith(`${parent}/`)))
      continue;
    kept.push(dir);
  }
  return kept;
}

/**
 * Fail-closed stamp spec covering the contract snapshot content digest,
 * generator publishers, skill/guide sources, and every output directory.
 * Hashing `contracts.json` bytes (rather than its stat) preserves stamp hits
 * when `vp` restores an identical snapshot from cache with a fresh inode/mtime.
 * Output directories are checked non-recursively (matching `removeExtraArtifacts`'s
 * direct `readdir` per output directory) so `apps/web/src/routeTree.gen.ts`
 * does not pull unrelated `apps/web/src/domains/**` source edits into the stamp.
 */
export function buildContractsPublishStampSpec(
  root = ROOT,
): ArtifactStampSpec | null {
  const manifestPath = resolve(root, PUBLISH_MANIFEST_REL);
  const manifest = readPublishManifest(manifestPath);
  if (!manifest) return null;
  const snapshotSha256 = sha256File(resolve(root, CONTRACT_SNAPSHOT));
  if (!snapshotSha256) return null;

  const recursiveTrees = pruneNestedDirs([
    "apps/web/src/routes/_authenticated",
    ".agents/skills",
    "docs/guide",
  ]);
  const shallowOutputDirs = [...new Set(manifest.outputDirs)]
    .filter(
      (dir) =>
        !recursiveTrees.some(
          (parent) => dir === parent || dir.startsWith(`${parent}/`),
        ),
    )
    .sort();

  return {
    scope: "contracts-publish",
    repoRoot: root,
    meta: { snapshotSha256 },
    requiredFiles: [
      manifestPath,
      resolve(root, "apps/web/generator/publish.ts"),
      resolve(root, "apps/web/generator/artifacts.ts"),
      resolve(root, "apps/web/generator/agent-prompts.ts"),
      resolve(root, "apps/web/generator/playbooks.ts"),
      resolve(root, "apps/web/generator/playbook-skills.ts"),
      resolve(root, "tools/lib/artifact-stamp.ts"),
    ],
    trees: [
      ...recursiveTrees.map((rel) => ({
        root: resolve(root, rel),
        skipDirs: NOISE_DIRS,
        skipFile: (name: string) =>
          name === ".DS_Store" || name.endsWith(".tmp"),
      })),
      ...shallowOutputDirs.map((rel) => ({
        root: resolve(root, rel),
        skipDir: () => true,
        skipFile: (name: string) =>
          name === ".DS_Store" || name.endsWith(".tmp"),
      })),
    ],
  };
}

async function readSnapshot(root: string) {
  const { z } = await import("zod");
  const snapshot = z
    .array(
      z.object({
        relativePath: z
          .string()
          .regex(
            /^(?:apps\/(?:apple|web\/src)|packages\/schemas\/src|docs\/guide)\//u,
          )
          .refine(
            (path) => !path.includes("\\") && !path.split("/").includes(".."),
          ),
        source: z.string(),
      }),
    )
    .nonempty();

  // A concurrent task run can replace the private file while we open it.
  // Retry only absent or incomplete JSON. Invalid artifacts fail before pruning.
  for (let attempt = 0; ; attempt++) {
    try {
      return snapshot.parse(
        JSON.parse(await readFile(resolve(root, CONTRACT_SNAPSHOT), "utf8")),
      );
    } catch (error) {
      if (
        attempt >= 4 ||
        !(
          error instanceof SyntaxError ||
          (error instanceof Error && "code" in error && error.code === "ENOENT")
        )
      )
        throw error;
      await setTimeout(10 * 2 ** attempt);
    }
  }
}

export async function publishContracts(
  root = ROOT,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ changed: string[]; removed: string[]; cached: boolean }> {
  const stampPath = join(root, PUBLISH_STAMP_REL);
  const existingSpec = buildContractsPublishStampSpec(root);
  if (existingSpec && verifyArtifactStamp(stampPath, existingSpec, env)) {
    return { changed: [], removed: [], cached: true };
  }

  const [
    { renderAgentPromptArtifact },
    { removeExtraArtifacts, writeArtifacts },
    { renderPlaybookArtifact },
  ] = await Promise.all([
    import("./agent-prompts.ts"),
    import("./artifacts.ts"),
    import("./playbooks.ts"),
  ]);

  const [contracts, prompt, playbooks] = await Promise.all([
    readSnapshot(root),
    renderAgentPromptArtifact(root),
    renderPlaybookArtifact(root),
  ]);
  const artifacts = [...contracts, prompt, playbooks];
  const changed = await writeArtifacts(root, artifacts);
  const removed = await removeExtraArtifacts(root, artifacts);

  const artifactPaths = artifacts
    .map(({ relativePath }) => relativePath)
    .sort();
  const outputDirs = [
    ...new Set(artifactPaths.map((relativePath) => dirname(relativePath))),
  ].sort();
  const manifestPath = resolve(root, PUBLISH_MANIFEST_REL);
  writePublishManifest(manifestPath, { artifactPaths, outputDirs });
  const nextSpec = buildContractsPublishStampSpec(root);
  if (nextSpec) writeArtifactStamp(stampPath, nextSpec, env);
  else rmSync(stampPath, { force: true });

  return { changed, removed, cached: false };
}

const invokedPath = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : undefined;
if (invokedPath === import.meta.url) {
  const { changed, removed } = await publishContracts(ROOT, process.env);
  console.log(`Published ${changed.length} changed artifacts.`);
  for (const path of removed) console.log(`Removed stale ${path}`);
}
