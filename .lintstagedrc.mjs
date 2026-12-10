// Staged-file checks for .husky/pre-commit, run in key order. A function task
// runs once instead of receiving the staged file list.
export default {
  "*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}":
    "oxlint --fix --no-error-on-unmatched-pattern",
  "*": "oxfmt --no-error-on-unmatched-pattern",
  // Any package.json (basename match) or the workspace file.
  "{package.json,pnpm-workspace.yaml}": () =>
    "pnpm install --lockfile-only --frozen-lockfile --ignore-scripts",
  // Whole-repo unused-code check; --cache keeps a warm run near a second.
  "*.{js,jsx,ts,tsx,mjs,cjs,mts,cts,css,json}": () => [
    "knip --no-gitignore --treat-config-hints-as-errors --cache",
    "pnpm knip:production",
  ],
};
