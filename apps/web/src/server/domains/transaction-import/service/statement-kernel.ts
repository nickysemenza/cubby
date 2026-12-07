import {
  occurrenceEvidence,
  statementEvidence,
} from "~/server/domains/transaction-import/repo/statement-evidence";
import { defineModule } from "~/server/kernel/declare";

import { historyPasses } from "./statement-history";

export const statementKernelModule = defineModule({
  name: "statement",
  entities: ["sourceOccurrence", "sourceTransactionRecord"],
  evidence: [occurrenceEvidence, statementEvidence],
  passes: historyPasses,
  machinery: [
    {
      entity: "sourceOccurrence",
      owning: null,
      scopes: ["bankEvent"],
      fields: false,
      quality: false,
    },
  ],
});
