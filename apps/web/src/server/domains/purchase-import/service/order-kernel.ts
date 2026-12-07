import {
  emailState,
  emailPredictionEvidence,
  emailLinkEventEvidence,
} from "~/server/domains/email/repo/email-state";
import {
  emailEvidence,
  mailOriginalEvidence,
  orderEvidence,
  retainedPaymentEvidence,
} from "~/server/domains/purchase-import/repo/order-evidence";
import { defineModule } from "~/server/kernel/declare";

import { uncertainMailAsk } from "./gmail/uncertain-mail";

export const orderKernelModule = defineModule({
  name: "orders",
  entities: ["email"],
  reconcilers: [emailState],
  asks: [uncertainMailAsk],
  evidence: [
    emailEvidence,
    emailPredictionEvidence,
    emailLinkEventEvidence,
    mailOriginalEvidence,
    orderEvidence,
    retainedPaymentEvidence,
  ],
});
