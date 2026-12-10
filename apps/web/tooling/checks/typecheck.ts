// Failure modes: declarations must be fresh without touching unchanged output;
// removed exports must disappear; a failed emit must never publish partial types.
// The strict server program checks bodies; isolated declaration emission only
// supplies the client boundary. Run the two programs sequentially for peak RSS.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { checkTypecheckBoundaries } from "./typecheck-boundaries.ts";
import { typeChecker as compiler } from "cubby/tooling/type-checker";
import { repositoryPrograms } from "./typecheck-repositories.ts";

const app = resolve(import.meta.dirname, "../..");
const pending = join(app, "artifacts/server-contracts.pending");
const output = join(app, "artifacts/server-contracts");

function compile(args: string[]) {
  const result = spawnSync(process.execPath, [compiler, ...args], {
    cwd: app,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

repositoryPrograms.configure();
rmSync(pending, { recursive: true, force: true });
compile(["-p", "tsconfig.contracts.json"]);
const emitted = new Set(globSync("**/*.d.ts", { cwd: pending }));
for (const path of emitted) {
  const target = join(output, path);
  const content = readFileSync(join(pending, path), "utf8");
  if (existsSync(target) && readFileSync(target, "utf8") === content) continue;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}
for (const path of globSync("**/*.d.ts", { cwd: output })) {
  if (!emitted.has(path)) rmSync(join(output, path));
}
rmSync(pending, { recursive: true, force: true });

function compileAsync(args: string[]): Promise<number> {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [compiler, ...args], {
      cwd: app,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", (code) => accept(code ?? 1));
  });
}

const [mode = "app", ...args] = process.argv.slice(2);
if (mode === "app" || mode === "full") {
  repositoryPrograms.build(compiler, compile, args);
  for (const config of [
    repositoryPrograms.serverConfig,
    "tsconfig.client.json",
  ])
    compile(["--build", config, ...args]);
  if (mode === "full") {
    const [tscResult, guardResult] = await Promise.allSettled([
      compileAsync(["--noEmit", "-p", "tsconfig.json", ...args]),
      checkTypecheckBoundaries(app, compiler),
    ]);
    let failed = false;
    if (tscResult.status === "rejected") {
      console.error(tscResult.reason);
      failed = true;
    } else if (tscResult.value !== 0) {
      failed = true;
    }
    if (guardResult.status === "rejected") {
      console.error(guardResult.reason);
      failed = true;
    }
    if (failed) {
      process.exit(
        tscResult.status === "fulfilled" && tscResult.value !== 0
          ? tscResult.value
          : 1,
      );
    }
  }
} else if (mode === "guard") await checkTypecheckBoundaries(app, compiler);
else if (mode === "repositories")
  repositoryPrograms.build(compiler, compile, args);
else if (mode !== "contracts")
  throw new Error(`Unknown typecheck mode: ${mode}`);
