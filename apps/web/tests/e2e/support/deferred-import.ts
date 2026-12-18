/**
 * Playwright imports every spec to list or select tests, so specs reach heavy
 * server, database and workerd modules through `load` and pay for them only
 * when a test runs. `--only-changed` selects specs by what their import
 * reached, so under it the boundary imports `load` up front and keeps those
 * modules in each spec's dependency graph.
 */
const tracksDependencies = process.argv.some((argument) =>
  argument.startsWith("--only-changed"),
);

export async function deferredImport<Module>(
  load: () => Promise<Module>,
): Promise<() => Promise<Module>> {
  if (tracksDependencies) await load();
  return load;
}
