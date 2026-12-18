// Test and dev-tooling globals. A `.ts` module with `declare global` is a
// global-scope file, and TypeScript re-checks the whole program whenever one
// falls in an edit's importer closure; `integration-teardown.ts` is reached
// from most server modules through `test-setup.ts`
// (`git show 18f8bd430:docs/reports/local-check-performance.md`).

interface Window {
  // Set by the HMR probe module `tests/e2e/dev-runtime.hmr.ts` writes into the dev server.
  __cubbyHmrProbe?: string;
}
