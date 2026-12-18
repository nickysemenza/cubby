import type { IconSpec } from "@cubby/schemas/values/icons";

/**
 * Plugins, provider and prebundled glyphs for the Chromium projects. Vite
 * bundles `vitest.config.ts` and hoists every package import it reaches, so
 * these load through `import()` only when a run defines a browser project.
 */
export async function browserPlugins() {
  const [{ default: react }, { default: tailwindcss }, { playwright }, icons] =
    await Promise.all([
      import("@vitejs/plugin-react"),
      import("@tailwindcss/vite"),
      import("vite-plus/test/browser-playwright"),
      import("@cubby/schemas/values/icons"),
    ]);
  return {
    // Each project gets its own plugin and provider instances.
    plugins: () => [react(), tailwindcss()],
    provider: playwright,
    // Prebundle the same glyphs as the generator without rereading its output.
    iconDependencies: [
      ...new Set(
        Object.values(icons.ICONS).flatMap((spec: IconSpec) =>
          spec.phosphor
            ? [`@phosphor-icons/react/dist/csr/${spec.phosphor}`]
            : [],
        ),
      ),
    ],
  };
}
