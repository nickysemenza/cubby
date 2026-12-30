type CommandPage = {
  to: string;
  search?: Readonly<Record<string, string | boolean | undefined>>;
};

/** The native Runs list and the web System list name the same destination. */
export const canonicalCommandPage = (path: string) =>
  path === "/runs" ? "/system/runs" : path;

/** A page's identity: its path, and its search when it opens with one. */
export function commandPagePath({ to, search }: CommandPage): string {
  const path = canonicalCommandPage(to);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search ?? {})) {
    if (value !== undefined) params.set(key, String(value));
  }
  params.sort();
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

export function rememberCommandPage(
  recent: readonly string[],
  page: CommandPage,
  limit: number,
): string[] {
  const key = commandPagePath(page);
  return [
    key,
    ...recent.filter((entry) => canonicalCommandPage(entry) !== key),
  ].slice(0, limit);
}

export function uniqueCommandPages<T extends CommandPage>(
  leaves: readonly T[],
): T[] {
  const seen = new Set<string>();
  return leaves.filter((leaf) => {
    const path = commandPagePath(leaf);
    if (canonicalCommandPage(leaf.to) !== leaf.to || seen.has(path))
      return false;
    seen.add(path);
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
