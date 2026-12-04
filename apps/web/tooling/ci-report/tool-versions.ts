import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REQUIRED = ["vitest", "@vitest/ui", "vite", "playwright"] as const;
const requiredSet = new Set<string>(REQUIRED);

function unquote(value: string): string {
  return value.replace(/^['"]|['"]$/gu, "");
}

function resolveVersions(lockfilePath: string): Map<string, string> {
  const resolved = new Map<string, string>();
  const lines = readFileSync(lockfilePath, "utf8").split(/\r?\n/u);
  let inImporters = false;
  let inWeb = false;
  let inDevDeps = false;
  let currentPkg: string | null = null;

  for (const line of lines) {
    if (line.trim() === "" || /^\s*#/u.test(line)) continue;
    if (/^\S/u.test(line)) {
      if (inWeb) break;
      inImporters = line === "importers:";
      continue;
    }
    if (!inImporters) continue;

    if (!inWeb) {
      if (/^  ['"]?apps\/web['"]?:\s*$/u.test(line)) inWeb = true;
      continue;
    }
    if (/^  \S/u.test(line)) break;

    if (!inDevDeps) {
      if (/^    devDependencies:\s*$/u.test(line)) inDevDeps = true;
      continue;
    }
    if (/^    \S/u.test(line)) break;

    const pkgMatch = /^      ([^:\s][^:]*):\s*$/u.exec(line);
    if (pkgMatch?.[1]) {
      const name = unquote(pkgMatch[1]);
      currentPkg = requiredSet.has(name) ? name : null;
      continue;
    }

    if (currentPkg) {
      const versionMatch = /^        version:\s*(.+?)\s*$/u.exec(line);
      if (versionMatch?.[1]) {
        const version = unquote(versionMatch[1]).replace(/\(.*$/u, "");
        if (!/^\d+\.\d+\.\d+/u.test(version)) {
          throw new Error(
            `Invalid resolved version for ${currentPkg}: ${version}`,
          );
        }
        resolved.set(currentPkg, version);
        currentPkg = null;
      }
    }
  }

  for (const name of REQUIRED) {
    if (!resolved.has(name)) {
      throw new Error(
        `Missing ${name} under apps/web devDependencies in ${lockfilePath}`,
      );
    }
  }
  return resolved;
}

const lockfilePath =
  process.argv[2] ?? join(import.meta.dirname, "../../../../pnpm-lock.yaml");
const versions = resolveVersions(lockfilePath);
const vitest = versions.get("vitest");
const ui = versions.get("@vitest/ui");
const vite = versions.get("vite");
const playwright = versions.get("playwright");
if (!vitest || !ui || !vite || !playwright) {
  throw new Error("Incomplete report tool versions");
}

const key = `vitest-${vitest}-ui-${ui}-vite-${vite}-playwright-${playwright}`;
const specs = [
  `vitest@${vitest}`,
  `@vitest/ui@${ui}`,
  `vite@${vite}`,
  `playwright@${playwright}`,
].join(" ");

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `key=${key}\nspecs=${specs}\n`);
}
console.log(`key=${key}`);
console.log(`specs=${specs}`);
