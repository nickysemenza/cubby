import {
  getCronGateStub,
  readCronGateStatus,
} from "~/server/machinery/cron-gate/client";
import type { CronGateStatus } from "~/server/machinery/cron-gate/rpc";
import { createLogger } from "~/server/observability/log";

const log = createLogger("work-status");
const DO_TIMEOUT_MS = 2_500;

export async function readCronGate(): Promise<CronGateStatus | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stub = getCronGateStub();
    if (!stub) return null;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), DO_TIMEOUT_MS);
    });
    const status = await Promise.race([readCronGateStatus(stub), timeout]);
    if (!status) log.warn("cron gate status read timed out");
    return status;
  } catch (error) {
    log.warn("cron gate status read failed", { error });
    return null;
  } finally {
    clearTimeout(timer);
  }
}
