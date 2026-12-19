import type { AiFundingStatus } from "@cubby/schemas/mail-import-settings";
import { CREDIT_SOURCE_IDS } from "@cubby/schemas/values/ai/funding";
import { mapRecord } from "@cubby/schemas/values/record";

import type { Database } from "~/server/db";

import { readAiBudget } from "./budget";
import { fundingResumeAt } from "./budget-window";
import {
  readAiFundingSources,
  type FundingStatusPorts,
} from "./funding-sources";
import { readFundingWaits } from "./funding-wait";

export {
  readOpenAiCreditRefusal,
  resetFundingRefusal,
  type FundingStatusPorts,
} from "./funding-sources";

export async function readAiFundingStatus(
  db: Database,
  ports: FundingStatusPorts = {},
): Promise<AiFundingStatus> {
  const [budget, sources, waits] = await Promise.all([
    readAiBudget(db, ports.now),
    readAiFundingSources(ports),
    readFundingWaits(db, ports.now),
  ]);
  return {
    ...budget,
    waiting: {
      ...waits,
      resumeAt:
        waits.runs || waits.work
          ? fundingResumeAt(budget.windowEnd).toISOString()
          : null,
    },
    ...mapRecord(CREDIT_SOURCE_IDS, (id) => ({
      ...budget[id],
      ...sources[id],
    })),
    plan: { ...budget.plan, ...sources.plan },
    paid: { ...budget.paid, ...sources.paid },
  };
}
