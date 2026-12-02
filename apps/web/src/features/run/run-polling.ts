/** Visible Run details refresh only while work is active. */
export function runPollInterval(
  run: { status: string } | undefined,
  interval: number,
): number | false {
  return run?.status === "running" ? interval : false;
}
