import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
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
  readonly playbookInputFiles: readonly string[];
  readonly playbookCheckedTargets: readonly string[];
}

function readPublishManifest(manifestPath: string): PublishManifest | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("artifactPaths" in parsed) ||
      !("outputDirs" in parsed) ||
      !("playbookInputFiles" in parsed) ||
      !("playbookCheckedTargets" in parsed)
    ) {
      return null;
    }
    const {
      artifactPaths,
      outputDirs,
      playbookInputFiles,
      playbookCheckedTargets,
    } = parsed as Record<string, unknown>;
    if (
      !Array.isArray(artifactPaths) ||
      artifactPaths.length === 0 ||
      !artifactPaths.every((entry) => typeof entry === "string") ||
      !Array.isArray(outputDirs) ||
      !outputDirs.every((entry) => typeof entry === "string") ||
      !Array.isArray(playbookInputFiles) ||
      !playbookInputFiles.every((entry) => typeof entry === "string") ||
      !Array.isArray(playbookCheckedTargets) ||
      !playbookCheckedTargets.every((entry) => typeof entry === "string")
    ) {
      return null;
    }
    return {
      artifactPaths,
      outputDirs,
      playbookInputFiles,
      playbookCheckedTargets,
    };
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

function sha256Buffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function sha256File(filePath: string): string | null {
  try {
    return sha256Buffer(readFileSync(filePath));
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

function walkMatchingFiles(
  root: string,
  dirRel: string,
  predicate: (rel: string, name: string) => boolean,
  out: string[] = [],
): string[] {
  let entries;
  try {
    entries = readdirSync(resolve(root, dirRel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = `${dirRel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!NOISE_DIRS.has(entry.name)) {
        walkMatchingFiles(root, rel, predicate, out);
      }
    } else if (predicate(rel, entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Resolve every file currently matched by `EXTRA_ARTIFACT_GLOBS` in
 * `artifacts.ts` so stray generated files in retired nested directories always
 * invalidate the stamp and get pruned. Uses direct `readdirSync` walks instead
 * of `fs.globSync` for speed while matching the exact same file set.
 */
export function discoverCleanupGlobTargets(root: string): string[] {
  const implPrefix = "apps/web/src/lib/generated/route-page-impls/";
  const routesPrefix = "apps/web/src/routes/_authenticated/";
  return [
    ...new Set([
      ...walkMatchingFiles(
        root,
        "apps/web/src",
        (rel, name) =>
          name.endsWith(".gen.ts") ||
          (rel.startsWith(implPrefix) &&
            !rel.slice(implPrefix.length).includes("/") &&
            name.endsWith(".gen.tsx")) ||
          (rel.startsWith(routesPrefix) &&
            rel.slice(routesPrefix.length).split("/").length <= 2 &&
            name.endsWith(".tsx")),
      ),
      ...walkMatchingFiles(root, "packages/schemas/src", (_, name) =>
        name.endsWith(".gen.ts"),
      ),
      ...walkMatchingFiles(root, "apps/apple/CubbyKit/Sources", (_, name) =>
        name.endsWith(".gen.swift"),
      ),
      ...walkMatchingFiles(root, "apps/apple/Generated", (_, name) =>
        name.endsWith(".swift"),
      ),
    ]),
  ].sort();
}

/**
 * Fail-closed stamp spec covering the contract snapshot content digest,
 * generator publishers, every resolved playbook input (including linked repo
 * Markdown like `README.md`), every output directory, and every file matched
 * by `removeExtraArtifacts`'s recursive cleanup globs.
 *
 * Hashing `contracts.json` bytes (rather than its stat) preserves stamp hits
 * when `vp` restores an identical snapshot from cache with a fresh inode/mtime.
 * Output directories are checked non-recursively (matching `removeExtraArtifacts`'s
 * direct `readdir` per output directory) while `EXTRA_ARTIFACT_GLOBS` catches
 * any stray generated files in retired nested directories without pulling
 * unrelated `apps/web/src/domains/**` source edits into the stamp.
 */
export function buildContractsPublishStampSpec(
  root = ROOT,
  options: { readonly snapshotSha256?: string } = {},
): ArtifactStampSpec | null {
  const manifestPath = resolve(root, PUBLISH_MANIFEST_REL);
  const manifest = readPublishManifest(manifestPath);
  if (!manifest) return null;
  const snapshotSha256 =
    options.snapshotSha256 ?? sha256File(resolve(root, CONTRACT_SNAPSHOT));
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

  const cleanupTargets = discoverCleanupGlobTargets(root);
  const cleanupTargetsDigest = createHash("sha256")
    .update(cleanupTargets.join("\0"))
    .digest("hex");

  // Non-content playbook link targets (e.g. linked repo directories) only have
  // their existence verified by `localTargets`; hash existence booleans rather
  // than walking those directories recursively.
  const playbookTargetsDigest = createHash("sha256")
    .update(
      manifest.playbookCheckedTargets
        .map((rel) => `${rel}:${existsSync(resolve(root, rel)) ? "1" : "0"}`)
        .join("\0"),
    )
    .digest("hex");

  const requiredFiles = [
    ...new Set([
      manifestPath,
      resolve(root, "apps/web/generator/publish.ts"),
      resolve(root, "apps/web/generator/artifacts.ts"),
      resolve(root, "apps/web/generator/agent-prompts.ts"),
      resolve(root, "apps/web/generator/playbooks.ts"),
      resolve(root, "apps/web/generator/playbook-skills.ts"),
      resolve(root, "tools/lib/artifact-stamp.ts"),
      ...manifest.artifactPaths.map((rel) => resolve(root, rel)),
      ...manifest.playbookInputFiles.map((rel) => resolve(root, rel)),
      ...cleanupTargets.map((rel) => resolve(root, rel)),
    ]),
  ].sort();

  return {
    scope: "contracts-publish",
    repoRoot: root,
    meta: { snapshotSha256, cleanupTargetsDigest, playbookTargetsDigest },
    requiredFiles,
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
  // Hash the exact Buffer parsed so stamp writing never stamps unread bytes.
  for (let attempt = 0; ; attempt++) {
    try {
      const rawBuffer = await readFile(resolve(root, CONTRACT_SNAPSHOT));
      const snapshotSha256 = sha256Buffer(rawBuffer);
      const contracts = snapshot.parse(JSON.parse(rawBuffer.toString("utf8")));
      return { contracts, snapshotSha256 };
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
  options: { readonly onAfterReadSnapshot?: () => void } = {},
): Promise<{
  changed: string[];
  removed: string[];
  cached: boolean;
  snapshotSha256?: string;
}> {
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

  const [{ contracts, snapshotSha256 }, prompt, playbooks] = await Promise.all([
    readSnapshot(root),
    renderAgentPromptArtifact(root),
    renderPlaybookArtifact(root),
  ]);
  options.onAfterReadSnapshot?.();
  const artifacts = [...contracts, prompt, playbooks.artifact];
  const changed = await writeArtifacts(root, artifacts);
  const removed = await removeExtraArtifacts(root, artifacts);

  const artifactPaths = artifacts
    .map(({ relativePath }) => relativePath)
    .sort();
  const outputDirs = [
    ...new Set(artifactPaths.map((relativePath) => dirname(relativePath))),
  ].sort();
  const manifestPath = resolve(root, PUBLISH_MANIFEST_REL);
  writePublishManifest(manifestPath, {
    artifactPaths,
    outputDirs,
    playbookInputFiles: playbooks.inputFiles,
    playbookCheckedTargets: playbooks.checkedTargets,
  });

  // Guard against TOCTOU: stamp the exact `snapshotSha256` parsed from
  // `rawBuffer` above without re-reading `contracts.json` from disk. If a
  // concurrent writer replaced `contracts.json` mid-publish, the stamp records
  // the consumed digest so the next invocation hashes the newer file, misses,
  // and republishes it.
  const nextSpec = buildContractsPublishStampSpec(root, { snapshotSha256 });
  if (nextSpec) writeArtifactStamp(stampPath, nextSpec, env);
  else rmSync(stampPath, { force: true });

  return { changed, removed, cached: false, snapshotSha256 };
}

const invokedPath = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : undefined;
if (invokedPath === import.meta.url) {
  const { changed, removed } = await publishContracts(ROOT, process.env);
  console.log(`Published ${changed.length} changed artifacts.`);
  for (const path of removed) console.log(`Removed stale ${path}`);
}
