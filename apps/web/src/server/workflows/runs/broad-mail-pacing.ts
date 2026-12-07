/**
 * Dynamic backlog-aware pacing between broad-mail pages: slows down when
 * pending `ScopeDirty` work grows so mail ingestion never outruns async
 * `emailState` and downstream kernel reconciliation.
 */
export function computeBroadMailDelayMs(dirtyScopes: number): number {
  if (dirtyScopes >= 512) return 60_000;
  if (dirtyScopes >= 128) return 15_000;
  if (dirtyScopes >= 32) return 5_000;
  return 1_000;
}
