/** Source-relative paths and ~/ imports share the same server boundary. */
export const isServerModule = (path: string) =>
  /^(?:~\/)?(?:domains\/[^/]+\/)?server(?:\/|$)/u.test(path);

// Colocated tests may import route code but must never become routes.
export const routeFileIgnorePattern = "\\.(test|spec)\\.[jt]sx?$";
