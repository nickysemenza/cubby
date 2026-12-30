import { roundTo } from "./round-to";

export function formatFileSize(bytes: number, compact = false): string {
  if (bytes < 1024) return `${bytes} ${compact ? "B" : "bytes"}`;
  const places = compact ? 1 : 2;
  if (bytes < 1024 ** 2) return `${roundTo(bytes / 1024, places)} KB`;
  return `${roundTo(bytes / 1024 ** 2, places)} MB`;
}
