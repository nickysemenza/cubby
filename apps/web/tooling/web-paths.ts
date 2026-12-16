/** Source-relative paths and ~/ imports share the same server boundary. */
export const isServerModule = (path: string) =>
  /^(?:~\/)?(?:domains\/[^/]+\/)?server(?:\/|$)/u.test(path);
