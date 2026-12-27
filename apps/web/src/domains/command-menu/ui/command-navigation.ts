type CommandPage = {
  to: string;
  search?: Readonly<Record<string, string>>;
};

/** The native Runs list and the web System list name the same destination. */
export const canonicalCommandPage = (path: string) =>
  path === "/runs" ? "/system/runs" : path;

/** A page's identity: its path, and its search when it opens with one. */
export const commandPagePath = ({ to, search }: CommandPage) =>
  search ? `${to}?${new URLSearchParams({ ...search }).toString()}` : to;

export function uniqueCommandPages<T extends CommandPage>(
  leaves: readonly T[],
): T[] {
  const seen = new Set<string>();
  return leaves.filter((leaf) => {
    const path = commandPagePath(leaf);
    const canonical = canonicalCommandPage(path);
    if (canonical !== path || seen.has(canonical)) return false;
    seen.add(canonical);
    return true;
  });
}

export function recentCommandPages<T extends CommandPage>(
  leaves: readonly T[],
  paths: readonly string[],
): T[] {
  const seen = new Set<string>();
  return paths.flatMap((path) => {
    const canonical = canonicalCommandPage(path);
    const leaf = leaves.find((item) => commandPagePath(item) === canonical);
    if (!leaf || seen.has(canonical)) return [];
    seen.add(canonical);
    return [leaf];
  });
}

export function commandPageLabel<T extends { to: string; label: string }>(
  leaf: T,
  leaves: readonly T[],
): string {
  return leaves.some(
    (other) => other.to !== leaf.to && other.label === leaf.label,
  )
    ? `${leaf.label} · ${leaf.to}`
    : leaf.label;
}
