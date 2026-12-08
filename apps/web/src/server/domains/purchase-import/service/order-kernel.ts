import {
  emailState,
  emailPredictionEvidence,
  emailLinkEventEvidence,
} from "~/server/domains/email/repo/email-state";
import { commitAcceptedSourceOrderReconciliation } from "~/server/domains/purchase-import/repo/reconciliation";
import { retainedOrderIdentityOffers } from "~/server/domains/purchase-import/repo/reconciliation-publication";
import { registerRetainedProductReconsiderationCommit } from "~/server/domains/purchase-import/repo/retained-product-reconsideration-runner";
import {
  emailEvidence,
  mailOriginalEvidence,
  orderEvidence,
  retainedPaymentEvidence,
} from "~/server/domains/purchase-money/repo/order-evidence";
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
  needsYouOffers: [
    { entities: ["purchase"], load: retainedOrderIdentityOffers },
  ],
  // The Email's own `emailState` scope, keyed by its id, offers its
  // mail-import recovery and classification work.
  machinery: [
    {
      entity: "email",
      owning: null,
      scopes: [emailState.scope],
      fields: false,
      quality: false,
    },
  ],
});

registerRetainedProductReconsiderationCommit(
  commitAcceptedSourceOrderReconciliation,
);
