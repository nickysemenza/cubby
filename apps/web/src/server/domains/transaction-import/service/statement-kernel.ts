import { statementEvidence } from "~/server/domains/transaction-import/repo/statement-evidence";
import { defineModule } from "~/server/kernel/declare";

import { historyPasses } from "./statement-history";

export const statementKernelModule = defineModule({
  name: "statement",
  entities: ["sourceTransactionRecord"],
  evidence: [statementEvidence],
  passes: historyPasses,
  machinery: [
    {
      entity: "sourceTransactionRecord",
      owning: null,
      scopes: ["bankEvent"],
      fields: false,
      quality: false,
    },
  ],
});
