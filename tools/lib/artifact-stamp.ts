import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { dirname, join } from "node:path";

// Dependency-free on purpose: tools/ensure.ts and host scripts load this before
// workspace dependencies are installed or inside isolated checkouts.
const STAMP_SCHEMA_VERSION = 1;

interface StampTreeSpec {
  readonly root: string;
  readonly skipDirs?: ReadonlySet<string>;
  readonly skipDir?: (name: string) => boolean;
  readonly skipFile?: (name: string) => boolean;
}

export interface ArtifactStampSpec {
  readonly scope: string;
  readonly repoRoot: string;
  /** Scalar isolation metadata (checkout, profile, instance, build mode). */
  readonly meta?: Readonly<Record<string, string | boolean | number | null>>;
  /** Exact environment variable names that affect the artifact. */
  readonly envNames?: readonly string[];
  /** Additional environment variable name patterns (e.g. Cargo/Rust flags). */
  readonly envPatterns?: readonly RegExp[];
  /** Environment variables excluded from `envPatterns`. */
  readonly envExclude?: ReadonlySet<string>;
  /** Executables resolved along PATH (follows symlinks to the real binary). */
  readonly executables?: readonly string[];
  /** Files whose presence or absence affects the artifact. */
  readonly optionalFiles?: readonly string[];
  /** Files that must exist as regular files; any missing file fails closed. */
  readonly requiredFiles?: readonly string[];
  /**
   * Files verified by SHA-256 content digest of their on-disk bytes. When
   * `precomputedFileDigests` supplies the exact in-memory SHA-256 for a file
   * during stamp writing, `writeArtifactStamp` binds that expected digest
   * directly without re-reading the file from disk.
   */
  readonly contentFiles?: readonly string[];
  /** In-memory expected SHA-256 hex digests for `contentFiles` (write-side only). */
  readonly precomputedFileDigests?: Readonly<Record<string, string>>;
  /** Directory trees whose full entry layout and file stats must stay identical. */
  readonly trees: readonly StampTreeSpec[];
  /** Output trees that must exist and contain at least one file. */
  readonly requiredTrees?: readonly StampTreeSpec[];
}

interface PersistedStamp {
  readonly version: number;
  readonly scope: string;
  readonly repoRoot: string;
  readonly digest: string;
}

function formatStat(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function resolveExecutable(
  name: string,
  pathEnv: string | undefined,
): string | null {
  if (!pathEnv) return null;
  for (const directory of pathEnv.split(
    process.platform === "win32" ? ";" : ":",
  )) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      const stat = statSync(candidate);
      if (stat.isFile()) return `${candidate}\0${formatStat(stat)}`;
    } catch {
      // Probe next PATH entry.
    }
  }
  return null;
}

function hashTree(
  hash: ReturnType<typeof createHash>,
  tree: StampTreeSpec,
  required: boolean,
): boolean {
  let rootStat: Stats;
  try {
    rootStat = lstatSync(tree.root);
  } catch {
    if (required) return false;
    hash.update("M\0").update(tree.root).update("\0");
    return true;
  }
  if (!rootStat.isDirectory()) return false;
  let fileCount = 0;

  const visit = (directory: string, relPrefix: string): boolean => {
    hash.update("D\0").update(relPrefix).update("\0");
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return false;
    }
    entries.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (tree.skipDirs?.has(entry.name) || tree.skipDir?.(entry.name)) {
          continue;
        }
        const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (!visit(join(directory, entry.name), nextRel)) return false;
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (tree.skipFile?.(entry.name)) continue;
      const absPath = join(directory, entry.name);
      let stat: Stats;
      try {
        stat = lstatSync(absPath);
      } catch {
        return false;
      }
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (stat.isSymbolicLink()) {
        let target: string;
        try {
          target = readlinkSync(absPath);
        } catch {
          return false;
        }
        hash
          .update("L\0")
          .update(relPath)
          .update("\0")
          .update(target)
          .update("\0")
          .update(formatStat(stat))
          .update("\0");
      } else if (stat.isFile()) {
        hash
          .update("F\0")
          .update(relPath)
          .update("\0")
          .update(formatStat(stat))
          .update("\0");
      } else {
        continue;
      }
      fileCount++;
    }
    return true;
  };

  hash.update("T\0").update(tree.root).update("\0");
  if (!visit(tree.root, "")) return false;
  if (required && fileCount === 0) return false;
  return true;
}

/**
 * Computes a fail-closed SHA-256 stamp over metadata, tracked environment,
 * toolchains, required files, and directory trees. Returns `null` when any
 * required input/output is missing, unreadable, or empty.
 */
export function computeArtifactStampDigest(
  spec: ArtifactStampSpec,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const hash = createHash("sha256");
  hash
    .update(`v${STAMP_SCHEMA_VERSION}\0`)
    .update(spec.scope)
    .update("\0")
    .update(spec.repoRoot)
    .update("\0");

  if (spec.meta) {
    const keys = Object.keys(spec.meta).sort();
    for (const key of keys) {
      hash
        .update("M\0")
        .update(key)
        .update("\0")
        .update(JSON.stringify(spec.meta[key] ?? null))
        .update("\0");
    }
  }

  const trackedEnvNames = new Set<string>(spec.envNames ?? []);
  if (spec.envPatterns?.length) {
    for (const key of Object.keys(env)) {
      if (spec.envExclude?.has(key)) continue;
      if (spec.envPatterns.some((pattern) => pattern.test(key))) {
        trackedEnvNames.add(key);
      }
    }
  }
  for (const key of [...trackedEnvNames].sort()) {
    const value = env[key];
    hash
      .update("E\0")
      .update(key)
      .update("\0")
      .update(value === undefined ? "<unset>" : `=${value}`)
      .update("\0");
  }

  for (const executable of spec.executables ?? []) {
    const resolved = resolveExecutable(executable, env.PATH);
    hash
      .update("X\0")
      .update(executable)
      .update("\0")
      .update(resolved ?? "<missing>")
      .update("\0");
  }

  for (const file of spec.optionalFiles ?? []) {
    hash.update("O\0").update(file).update("\0");
    try {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) {
        hash
          .update("L:")
          .update(readlinkSync(file))
          .update(":")
          .update(formatStat(stat))
          .update("\0");
      } else if (stat.isFile()) {
        hash.update("F:").update(formatStat(stat)).update("\0");
      } else {
        hash.update("N\0");
      }
    } catch {
      hash.update("missing\0");
    }
  }

  for (const file of spec.requiredFiles ?? []) {
    let stat: Stats;
    try {
      stat = lstatSync(file);
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;
    hash
      .update("R\0")
      .update(file)
      .update("\0")
      .update(formatStat(stat))
      .update("\0");
  }

  for (const file of spec.contentFiles ?? []) {
    const precomputed = spec.precomputedFileDigests?.[file];
    let fileSha256: string;
    if (precomputed !== undefined) {
      fileSha256 = precomputed;
    } else {
      try {
        fileSha256 = createHash("sha256")
          .update(readFileSync(file))
          .digest("hex");
      } catch {
        return null;
      }
    }
    hash
      .update("C\0")
      .update(file)
      .update("\0")
      .update(fileSha256)
      .update("\0");
  }

  for (const tree of spec.trees) {
    if (!hashTree(hash, tree, false)) return null;
  }
  for (const tree of spec.requiredTrees ?? []) {
    if (!hashTree(hash, tree, true)) return null;
  }

  return hash.digest("hex");
}

function readPersistedStamp(stampPath: string): PersistedStamp | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(stampPath, "utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("version" in parsed) ||
      !("scope" in parsed) ||
      !("repoRoot" in parsed) ||
      !("digest" in parsed)
    ) {
      return null;
    }
    const candidate = parsed as Record<string, unknown>;
    if (
      candidate.version !== STAMP_SCHEMA_VERSION ||
      typeof candidate.scope !== "string" ||
      typeof candidate.repoRoot !== "string" ||
      typeof candidate.digest !== "string"
    ) {
      return null;
    }
    return {
      version: candidate.version,
      scope: candidate.scope,
      repoRoot: candidate.repoRoot,
      digest: candidate.digest,
    };
  } catch {
    return null;
  }
}

/**
 * Verifies a persisted stamp against `spec` and returns its verified digest,
 * or `null` when missing, stale, or mismatched. Set `ignoreFresh: true` only
 * when verifying inner prerequisite stamps during post-run certification under
 * `CUBBY_FRESH=1` (outer readiness reads still enforce `CUBBY_FRESH`).
 */
export function readVerifiedArtifactStampDigest(
  stampPath: string,
  spec: ArtifactStampSpec,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly ignoreFresh?: boolean } = {},
): string | null {
  if (!options.ignoreFresh && env.CUBBY_FRESH) return null;
  const persisted = readPersistedStamp(stampPath);
  if (
    !persisted ||
    persisted.scope !== spec.scope ||
    persisted.repoRoot !== spec.repoRoot
  ) {
    return null;
  }
  const current = computeArtifactStampDigest(spec, env);
  return current !== null && current === persisted.digest
    ? persisted.digest
    : null;
}

/**
 * Returns true only when the persisted stamp exists, matches schema/scope/root,
 * `CUBBY_FRESH` is unset, and every input/output stat digest matches exactly.
 */
export function verifyArtifactStamp(
  stampPath: string,
  spec: ArtifactStampSpec,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return readVerifiedArtifactStampDigest(stampPath, spec, env) !== null;
}

/**
 * Atomically writes the current artifact stamp. Removes any stale stamp file
 * and returns false if required files/trees are missing.
 */
export function writeArtifactStamp(
  stampPath: string,
  spec: ArtifactStampSpec,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const digest = computeArtifactStampDigest(spec, env);
  if (digest === null) {
    rmSync(stampPath, { force: true });
    return false;
  }
  mkdirSync(dirname(stampPath), { recursive: true });
  const payload: PersistedStamp = {
    version: STAMP_SCHEMA_VERSION,
    scope: spec.scope,
    repoRoot: spec.repoRoot,
    digest,
  };
  const temp = `${stampPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(payload)}\n`);
    renameSync(temp, stampPath);
    return true;
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
