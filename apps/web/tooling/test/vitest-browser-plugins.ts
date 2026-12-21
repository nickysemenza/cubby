/**
 * Plugins and provider for the Chromium projects. Vite bundles
 * `vitest.config.ts` and hoists every package import it reaches, so these load
 * through `import()` only when a run defines a browser project.
 */
export async function browserPlugins() {
  const [{ default: react }, { default: tailwindcss }, { playwright }] =
    await Promise.all([
      import("@vitejs/plugin-react"),
      import("@tailwindcss/vite"),
      import("vite-plus/test/browser-playwright"),
    ]);
  return {
    // Each project gets its own plugin and provider instances.
    plugins: () => [react(), tailwindcss()],
    provider: playwright,
  };
}
