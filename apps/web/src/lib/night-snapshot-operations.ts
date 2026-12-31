/**
 * Read operations that serve retained Durable Object snapshots during quiet
 * hours without touching Postgres. Shared by the browser transport (to keep
 * them unbatched) and operation dispatch (to route them through cache-only
 * quiet-hours authentication).
 */
export const NIGHT_SNAPSHOT_READ_OPERATIONS = [
  "observability.householdPulse",
  "observability.backgroundOverview",
  "observability.sourcesOverview",
  "observability.qualityOverview",
  "machinery.scheduledJobs",
  "machinery.backgroundWork",
  "machinery.healthDigest",
  "workQueue.diagnostics",
  "workQueue.status",
] as const;
