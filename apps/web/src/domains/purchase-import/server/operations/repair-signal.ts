// Pi addresses a signal by task and key. Browser visits can have several
// waiters, even though the extension reports a single command result.
// Keep existing approval and intervention keys stable across upgrades.
export function repairSignalKey(
  signalKind: string,
  key: string,
  taskId: string,
) {
  return signalKind === "browser_command"
    ? `browser_command:${key}:${taskId}`
    : `${signalKind}:${key}`;
}
