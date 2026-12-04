import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Discover merged project names and roots from the downloaded blobs instead of
// loading apps/web/vitest.config.ts and its runtime Vite/Workerd plugins.
function discoverProjects(blobDir: string) {
  const roots = new Map<string, string | undefined>();
  if (!existsSync(blobDir)) return [];

  for (const entry of readdirSync(blobDir)) {
    if (!entry.endsWith(".json")) continue;
    const raw: unknown = JSON.parse(readFileSync(join(blobDir, entry), "utf8"));
    if (!Array.isArray(raw) || !Array.isArray(raw[0])) continue;

    const deref = (value: unknown): unknown =>
      typeof value === "string" && /^\d+$/u.test(value)
        ? raw[Number(value)]
        : value;

    const files = deref(raw[0][1]);
    if (Array.isArray(files)) {
      for (const fileRef of files) {
        const file = deref(fileRef);
        if (!isRecord(file)) continue;
        const projectName = deref(file.projectName);
        if (typeof projectName !== "string") continue;
        if (!roots.get(projectName)) {
          const filepath = deref(file.filepath);
          const name = deref(file.name);
          const suffix = typeof name === "string" ? `/${name}` : "";
          const root =
            typeof filepath === "string" && suffix && filepath.endsWith(suffix)
              ? filepath.slice(0, -suffix.length)
              : undefined;
          roots.set(projectName, root);
        }
      }
    }

    const envModules = deref(raw[0][5]);
    if (isRecord(envModules)) {
      for (const projectName of Object.keys(envModules)) {
        if (!roots.has(projectName)) roots.set(projectName, undefined);
      }
    }
  }

  return [...roots.entries()].map(([name, root]) => ({
    test: {
      name,
      ...(root && existsSync(root) ? { root } : {}),
    },
  }));
}

export default defineConfig({
  test: {
    projects: discoverProjects(join(process.cwd(), ".vitest/blob")),
  },
});
