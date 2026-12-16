/** The native Runs list and the web System list name the same destination. */
export const canonicalCommandPage = (path: string) =>
  path === "/runs" ? "/system/runs" : path;

export function uniqueCommandPages<T extends { to: string }>(
  leaves: readonly T[],
): T[] {
  const seen = new Set<string>();
  return leaves.filter((leaf) => {
    const canonical = canonicalCommandPage(leaf.to);
    if (canonical !== leaf.to || seen.has(canonical)) return false;
    seen.add(canonical);
    return true;
  });
}

export function recentCommandPages<T extends { to: string }>(
  leaves: readonly T[],
  paths: readonly string[],
): T[] {
  const seen = new Set<string>();
  return paths.flatMap((path) => {
    const canonical = canonicalCommandPage(path);
    const leaf = leaves.find((item) => item.to === canonical);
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
