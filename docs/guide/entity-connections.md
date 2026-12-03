# Entity connections

The graph and related-records tables share declared relationships. Connections
shows their evidence paths and scoped Suggestions.

## Email and Purchase links

The Email owns the Email → Purchase link. Its order event, original checksum,
accepted Purchase evidence and purchaser establish the match. A unique keyed
match applies automatically under the owning proof. Amount and date supply
candidates. [Settlement proof](../import-evidence-convergence.md#settling-existing-purchases-and-refunds)
owns automatic charge pairing by payment chronology.

Use **Review and import** on the Email or **Emails** on the Purchase to inspect
the evidence and choose a link or dismissal. Work offers executable choices
for identity ambiguities. Those choices and mail import use the same Email
decision rules. Applying a choice rechecks the event, original, current evidence
and actor authority. A member dismissal or distinct answer also blocks the Agent
from linking the Email to another Purchase. A distinct answer keeps the Email
open for research and blocks completing it as unrelated.

### Standing answers

Answer once per cause. Source-account descriptors and statement sellers save
source or Vendor aliases. Standing purchasers belong to their Vendor Account
or household cash Account. Follow-ups use stored Answers without sending new
Asks. [Accepted history](../adr/0032-accepted-history-stands.md) stands.

## Record proposals

Relationships marks pending Product pairs as **Possible match**. Import matching
and `product_enrichment.propose_product_match` supply candidates. The identity
writer applies merge proof and recorded suppression.
