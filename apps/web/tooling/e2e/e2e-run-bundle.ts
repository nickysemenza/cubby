import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import path from "node:path";
import { readSourceIdentity, worktreeDirty } from "../workerd/source-identity";
import { walkFiles } from "cubby/tooling/tree-digest";

interface E2ERunBundleInput {
  repoRoot: string;
  outputDir: string;
  evidence: string[];
  status: string;
  command: string[];
  cases?: Array<{
    name: string;
    status: string;
    durationMs?: number;
  }>;
  runtime?: Record<string, string>;
  profile?: string;
  scenario?: string;
  fixture?: string;
  fixtureVersion?: number;
  phase?: string;
  phases?: Array<{ name: string; durationMs: number }>;
  /** Lane-owned artifacts (native app binaries) beyond the task-built Worker. */
  build?: {
    fingerprint: string | null;
    matchesSource: boolean;
    sourceFresh?: boolean;
    details?: Record<string, string | boolean | number>;
  };
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Leave a replayable, content-checked summary without copying env or DB data. */
export function writeE2ERunBundle(input: E2ERunBundleInput): string {
  mkdirSync(input.outputDir, { recursive: true });
  const { commit, branch } = readSourceIdentity(input.repoRoot);
  const source = { commit, branch, dirty: worktreeDirty(input.repoRoot) };
  const files = [
    ...new Set(input.evidence.flatMap((target) => walkFiles(target))),
  ]
    .filter(
      (file) =>
        !["run-manifest.json", "SHA256SUMS"].includes(path.basename(file)),
    )
    .sort()
    .map((file) => {
      const relativePath = path.relative(input.outputDir, file);
      if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
        throw new Error(`E2E evidence outside bundle: ${file}`);
      }
      return { path: relativePath, sha256: sha256(readFileSync(file)) };
    });
  const manifest = {
    schemaVersion: 2,
    kind: "native",
    status: input.status,
    completedAt: new Date().toISOString(),
    source,
    build: input.build ?? null,
    replayableFromCommit:
      !source.dirty && (input.build === undefined || input.build.matchesSource),
    command: input.command.map((arg) =>
      /(?:password|secret|token|api[_-]?key)=/iu.test(arg) ? "[redacted]" : arg,
    ),
    ...(input.profile && { profile: input.profile }),
    ...(input.scenario && { scenario: input.scenario }),
    ...(input.fixture && { fixture: input.fixture }),
    ...(input.fixtureVersion !== undefined && {
      fixtureVersion: input.fixtureVersion,
    }),
    ...(input.phase && { phase: input.phase }),
    ...(input.phases && { phases: input.phases }),
    runtime: {
      node: process.version,
      platform: process.platform,
      osRelease: release(),
      architecture: process.arch,
      ...input.runtime,
    },
    cases: input.cases ?? [],
    evidence: files,
  };
  const manifestPath = path.join(input.outputDir, "run-manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  files.push({
    path: path.basename(manifestPath),
    sha256: sha256(readFileSync(manifestPath)),
  });
  writeFileSync(
    path.join(input.outputDir, "SHA256SUMS"),
    `${files.map((file) => `${file.sha256}  ${file.path}`).join("\n")}\n`,
  );
  return manifestPath;
}
