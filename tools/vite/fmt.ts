import type { UserConfig } from "vite-plus";

const configuredRayonThreads = process.env.RAYON_NUM_THREADS;
const rayonThreads =
  configuredRayonThreads && /^[1-9]\d*$/u.test(configuredRayonThreads)
    ? configuredRayonThreads
    : "2";

export const staged: NonNullable<UserConfig["staged"]> = {
  "*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}": `env RAYON_NUM_THREADS=${rayonThreads} vp lint --fix --threads=2 --no-error-on-unmatched-pattern`,
  "*": "vp fmt --threads=2 --no-error-on-unmatched-pattern",
  // Any package.json (basename match) or the workspace file.
  "{package.json,pnpm-workspace.yaml}": () =>
    "pnpm install --lockfile-only --frozen-lockfile --ignore-scripts",
};

export const fmt: NonNullable<UserConfig["fmt"]> = {
  printWidth: 80,
  sortPackageJson: {
    sortScripts: false,
  },
  overrides: [
    {
      files: ["apps/web/src/**/*.{js,jsx,ts,tsx}"],
      excludeFiles: ["apps/web/src/**/*.gen.{js,jsx,ts,tsx}"],
      options: {
        sortImports: true,
        sortTailwindcss: {
          functions: ["cn", "clsx", "cva"],
          stylesheet: "apps/web/src/styles.css",
        },
      },
    },
  ],
  ignorePatterns: [
    "**/build/**",
    "**/coverage/**",
    "**/dist/**",
    "**/drizzle/**",
    "pnpm-lock.yaml",
    "**/node_modules/**",
    "apps/web/src/ui/primitives/**",
    "apps/web/wasm/**",
    "**/.cloudflare/**",
    "apps/apple/**/*.json",
    "apps/apple/**/*.ts",
    "apps/apple/**/*.tsx",
    "apps/apple/**/*.js",
    "apps/apple/**/*.jsx",
    "!apps/apple/tooling/**",
  ],
};
