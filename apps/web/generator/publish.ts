import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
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
  computeArtifactStampDigest,
  verifyArtifactStamp,
  writeArtifactStamp,
} from "../../../tools/lib/artifact-stamp.ts";
import {
  CONTRACT_SNAPSHOT,
  discoverExtraArtifactTargets,
} from "./artifacts.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
export const PUBLISH_MANIFEST_REL =
  ".cubby-tasks/contracts-published-manifest.json";
export const PUBLISH_STAMP_REL = ".cubby-tasks/contracts-published-stamp.json";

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
): string {
  mkdirSync(dirname(manifestPath), { recursive: true });
  const serialized = `${JSON.stringify(manifest)}\n`;
  const temp = `${manifestPath}.${process.pid}.tmp`;
  writeFileSync(temp, serialized);
  renameSync(temp, manifestPath);
  return serialized;
}

function sha256Buffer(buffer: Buffer | string): string {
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

function hashUtf8FilesFromDisk(
  root: string,
  relFiles: readonly string[],
): string | null {
  const hash = createHash("sha256");
  for (const file of relFiles) {
    try {
      const content = readFileSync(resolve(root, file), "utf8");
      hash.update(file).update("\0").update(content).update("\0");
    } catch {
      return null;
    }
  }
  return hash.digest("hex");
}

function buildPrePublishInputSpec(root: string): ArtifactStampSpec {
  const recursiveTrees = pruneNestedDirs([".agents/skills", "docs/guide"]);
  return {
    scope: "contracts-publish-inputs",
    repoRoot: root,
    requiredFiles: [
      resolve(root, "apps/web/generator/publish.ts"),
      resolve(root, "apps/web/generator/artifacts.ts"),
      resolve(root, "apps/web/generator/agent-prompts.ts"),
      resolve(root, "apps/web/generator/playbooks.ts"),
      resolve(root, "apps/web/generator/playbook-skills.ts"),
      resolve(root, "tools/lib/artifact-stamp.ts"),
    ],
    trees: recursiveTrees.map((rel) => ({
      root: resolve(root, rel),
      skipDirs: NOISE_DIRS,
      skipFile: (name: string) => name === ".DS_Store" || name.endsWith(".tmp"),
    })),
  };
}

function hashCheckedTargetsAllPresent(targets: readonly string[]): string {
  return createHash("sha256")
    .update(targets.map((rel) => `${rel}:1`).join("\0"))
    .digest("hex");
}

function hashCheckedTargetsFromDisk(
  root: string,
  targets: readonly string[],
): string {
  return createHash("sha256")
    .update(
      targets
        .map((rel) => `${rel}:${existsSync(resolve(root, rel)) ? "1" : "0"}`)
        .join("\0"),
    )
    .digest("hex");
}

function formatFileStat(absPath: string): string {
  try {
    const stat = lstatSync(absPath);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return "<missing>";
  }
}

/**
 * Hashes output directory entry names and non-artifact file stats so stray or
 * modified untracked files in output directories always invalidate the stamp,
 * without statting published artifact files (whose exact bytes are certified
 * via `contentFiles` + `precomputedFileDigests`).
 */
function hashOutputDirectoryLayout(
  root: string,
  recursiveDirs: readonly string[],
  shallowDirs: readonly string[],
  cleanupTargets: readonly string[],
  artifactSet: ReadonlySet<string>,
): string {
  const hash = createHash("sha256");

  const visit = (dirRel: string, recursive: boolean): void => {
    hash.update("D\0").update(dirRel).update("\0");
    let entries;
    try {
      entries = readdirSync(resolve(root, dirRel), { withFileTypes: true });
    } catch {
      hash.update("M\0");
      return;
    }
    entries.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.name === ".DS_Store" || entry.name.endsWith(".tmp")) continue;
      const rel = `${dirRel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (recursive && !NOISE_DIRS.has(entry.name)) {
          visit(rel, true);
        }
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (artifactSet.has(rel)) {
        hash.update("A\0").update(rel).update("\0");
      } else {
        hash
          .update("E\0")
          .update(rel)
          .update("\0")
          .update(formatFileStat(resolve(root, rel)))
          .update("\0");
      }
    }
  };

  for (const dir of recursiveDirs) visit(dir, true);
  for (const dir of shallowDirs) visit(dir, false);
  for (const rel of cleanupTargets) {
    if (artifactSet.has(rel)) {
      hash.update("CA\0").update(rel).update("\0");
    } else {
      hash
        .update("CE\0")
        .update(rel)
        .update("\0")
        .update(formatFileStat(resolve(root, rel)))
        .update("\0");
    }
  }
  return hash.digest("hex");
}

/**
 * Fail-closed stamp spec covering the contract snapshot content digest,
 * static input trees/generator scripts, every resolved playbook Markdown file's
 * contents (including linked repo files like `README.md`), checked link target
 * existence, every published output file's exact SHA-256 content digest, and
 * output directory / cleanup target layouts.
 *
 * When `precomputed` is supplied by `publishContracts` post-publish, BOTH input
 * digests and expected output content digests are bound directly from in-memory
 * values so `writeArtifactStamp` performs zero disk reads or stats (making both
 * inputs and outputs race-free).
 */
export function buildContractsPublishStampSpec(
  root = ROOT,
  precomputed: {
    readonly snapshotSha256?: string;
    readonly playbookContentsDigest?: string;
    readonly playbookTargetsDigest?: string;
    readonly staticInputsDigest?: string;
    readonly cleanupTargetsDigest?: string;
    readonly outputLayoutDigest?: string;
    readonly precomputedFileDigests?: Readonly<Record<string, string>>;
  } = {},
): ArtifactStampSpec | null {
  const manifestPath = resolve(root, PUBLISH_MANIFEST_REL);
  const allPrecomputed =
    precomputed.snapshotSha256 !== undefined &&
    precomputed.playbookContentsDigest !== undefined &&
    precomputed.playbookTargetsDigest !== undefined &&
    precomputed.staticInputsDigest !== undefined &&
    precomputed.cleanupTargetsDigest !== undefined &&
    precomputed.outputLayoutDigest !== undefined &&
    precomputed.precomputedFileDigests !== undefined;

  if (allPrecomputed) {
    const contentFiles = Object.keys(precomputed.precomputedFileDigests).sort();
    return {
      scope: "contracts-publish",
      repoRoot: root,
      meta: {
        snapshotSha256: precomputed.snapshotSha256,
        playbookContentsDigest: precomputed.playbookContentsDigest,
        playbookTargetsDigest: precomputed.playbookTargetsDigest,
        staticInputsDigest: precomputed.staticInputsDigest,
        cleanupTargetsDigest: precomputed.cleanupTargetsDigest,
        outputLayoutDigest: precomputed.outputLayoutDigest,
      },
      contentFiles,
      precomputedFileDigests: precomputed.precomputedFileDigests,
      trees: [],
    };
  }

  const manifest = readPublishManifest(manifestPath);
  if (!manifest) return null;
  const snapshotSha256 =
    precomputed.snapshotSha256 ?? sha256File(resolve(root, CONTRACT_SNAPSHOT));
  if (!snapshotSha256) return null;

  const playbookContentsDigest =
    precomputed.playbookContentsDigest ??
    hashUtf8FilesFromDisk(root, manifest.playbookInputFiles);
  if (!playbookContentsDigest) return null;

  const playbookTargetsDigest =
    precomputed.playbookTargetsDigest ??
    hashCheckedTargetsFromDisk(root, manifest.playbookCheckedTargets);

  const staticInputsDigest =
    precomputed.staticInputsDigest ??
    computeArtifactStampDigest(buildPrePublishInputSpec(root));
  if (!staticInputsDigest) return null;

  const outputRecursiveTrees = ["apps/web/src/routes/_authenticated"];
  const shallowOutputDirs = [...new Set(manifest.outputDirs)]
    .filter(
      (dir) =>
        !outputRecursiveTrees.some(
          (parent) => dir === parent || dir.startsWith(`${parent}/`),
        ),
    )
    .sort();

  let cleanupTargetsDigest = precomputed.cleanupTargetsDigest;
  let outputLayoutDigest = precomputed.outputLayoutDigest;
  if (cleanupTargetsDigest === undefined || outputLayoutDigest === undefined) {
    const cleanupTargets = discoverExtraArtifactTargets(root);
    cleanupTargetsDigest ??= createHash("sha256")
      .update(cleanupTargets.join("\0"))
      .digest("hex");
    outputLayoutDigest ??= hashOutputDirectoryLayout(
      root,
      outputRecursiveTrees,
      shallowOutputDirs,
      cleanupTargets,
      new Set(manifest.artifactPaths),
    );
  }

  const contentFiles = [
    ...new Set([
      manifestPath,
      ...manifest.artifactPaths.map((rel) => resolve(root, rel)),
    ]),
  ].sort();

  return {
    scope: "contracts-publish",
    repoRoot: root,
    meta: {
      snapshotSha256,
      playbookContentsDigest,
      playbookTargetsDigest,
      staticInputsDigest,
      cleanupTargetsDigest,
      outputLayoutDigest,
    },
    contentFiles,
    precomputedFileDigests: precomputed.precomputedFileDigests,
    trees: [],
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
  options: {
    readonly onAfterReadSnapshot?: () => void;
    readonly onBeforeWriteStamp?: () => void;
  } = {},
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

  const preInputSpec = buildPrePublishInputSpec(root);
  const preInputDigest = computeArtifactStampDigest(preInputSpec, env);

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
  const manifestSerialized = writePublishManifest(manifestPath, {
    artifactPaths,
    outputDirs,
    playbookInputFiles: playbooks.inputFiles,
    playbookCheckedTargets: playbooks.checkedTargets,
  });

  // Guard against TOCTOU across BOTH inputs AND outputs: verify inputs stayed
  // unchanged, compute expected output SHA-256 digests directly from the
  // in-memory artifact sources + manifest bytes, and bind both into the stamp
  // so `writeArtifactStamp` never re-reads inputs or outputs from disk.
  const postInputDigest = computeArtifactStampDigest(preInputSpec, env);
  const currentSnapshotSha256 = sha256File(resolve(root, CONTRACT_SNAPSHOT));
  const currentPlaybookContentsDigest = hashUtf8FilesFromDisk(
    root,
    playbooks.inputFiles,
  );
  const allCheckedTargetsExist = playbooks.checkedTargets.every((rel) =>
    existsSync(resolve(root, rel)),
  );
  const inputsUnchanged =
    preInputDigest !== null &&
    postInputDigest === preInputDigest &&
    currentSnapshotSha256 === snapshotSha256 &&
    currentPlaybookContentsDigest === playbooks.inputContentsDigest &&
    allCheckedTargetsExist;

  if (!inputsUnchanged) {
    rmSync(stampPath, { force: true });
    return { changed, removed, cached: false, snapshotSha256 };
  }

  const precomputedFileDigests: Record<string, string> = {
    [manifestPath]: sha256Buffer(manifestSerialized),
  };
  for (const artifact of artifacts) {
    precomputedFileDigests[resolve(root, artifact.relativePath)] = sha256Buffer(
      artifact.source,
    );
  }
  const outputRecursiveTrees = ["apps/web/src/routes/_authenticated"];
  const shallowOutputDirs = [...new Set(outputDirs)]
    .filter(
      (dir) =>
        !outputRecursiveTrees.some(
          (parent) => dir === parent || dir.startsWith(`${parent}/`),
        ),
    )
    .sort();
  const cleanupTargets = discoverExtraArtifactTargets(root);
  const cleanupTargetsDigest = createHash("sha256")
    .update(cleanupTargets.join("\0"))
    .digest("hex");
  const outputLayoutDigest = hashOutputDirectoryLayout(
    root,
    outputRecursiveTrees,
    shallowOutputDirs,
    cleanupTargets,
    new Set(artifactPaths),
  );

  options.onBeforeWriteStamp?.();
  const nextSpec = buildContractsPublishStampSpec(root, {
    snapshotSha256,
    playbookContentsDigest: playbooks.inputContentsDigest,
    playbookTargetsDigest: hashCheckedTargetsAllPresent(
      playbooks.checkedTargets,
    ),
    staticInputsDigest: preInputDigest,
    cleanupTargetsDigest,
    outputLayoutDigest,
    precomputedFileDigests,
  });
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
