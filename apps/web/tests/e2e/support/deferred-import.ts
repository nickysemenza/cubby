/**
 * Playwright imports every spec to list or select tests, so specs reach heavy
 * server, database and workerd modules through `load`. Only a plain
 * `playwright test` run, with or without `--list`, selects by title and
 * location alone, so only there `load` waits until a test calls it.
 * `--only-changed`, UI and watch mode select by what each spec's imports
 * reached, and their loader runs in its own process; there, in workers and in
 * any other process, the boundary imports `load` up front so those modules
 * stay in the spec's dependency graph.
 */
const [, entry = "", command, ...flags] = process.argv;
const tracksDependencies = !(
  /[\\/](?:playwright|@playwright[\\/]test)[\\/]cli\.js$/.test(entry) &&
  command === "test" &&
  process.env.PWTEST_WATCH === undefined &&
  !flags.some(
    (flag) => flag.startsWith("--only-changed") || flag.startsWith("--ui"),
  )
);

export async function deferredImport<Module>(
  load: () => Promise<Module>,
): Promise<() => Promise<Module>> {
  if (tracksDependencies) await load();
  return load;
}
