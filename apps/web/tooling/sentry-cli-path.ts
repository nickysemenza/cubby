import { createRequire } from "node:module";
import path from "node:path";
import { z } from "zod";

const sentryModuleSchema = z.object({
  getPath: z.function({ input: [], output: z.string() }),
});

/**
 * Resolve the pure-JS `sentry` CLI binary already shipped inside
 * `@sentry/tanstackstart-react` -> `@sentry/bundler-plugins`.
 */
export function resolveSentryCliPath(webRoot: string): string {
  const webRequire = createRequire(path.join(webRoot, "package.json"));
  const tanstackSentry = webRequire.resolve(
    "@sentry/tanstackstart-react/package.json",
  );
  const bundlerPlugins = createRequire(tanstackSentry).resolve(
    "@sentry/bundler-plugins/package.json",
  );
  const sentryModule = sentryModuleSchema.parse(
    createRequire(bundlerPlugins)("sentry"),
  );
  return sentryModule.getPath();
}
