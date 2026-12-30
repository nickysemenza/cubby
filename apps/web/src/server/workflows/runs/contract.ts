/** Domain checkpoint context. Universal Pass token and generation own writes. */
export type WorkflowRunParams = Readonly<{
  runId: string;
  /** Historical progress label; never an execution capability. */
  attempt: number;
}>;
