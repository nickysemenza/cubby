# Entity connections

The graph and tables share relationships. Connections shows evidence and scoped Suggestions.

## Email and Purchase links

The Email owns the Email → Purchase link. Its order event, original checksum,
accepted Purchase evidence and purchaser establish the match. A unique keyed
match applies automatically under the owning proof. Amount and date supply
candidates. Settlement proof owns automatic charge pairing by payment chronology.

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
Asks. Accepted history stands.

With member approval and parcel-specific proof, use `shipments.associate`
on an empty parcel. Give `parcelItem` the Expense, Product and full quantity
(default one). Undo with the same values and action `remove`.

To undo a Shop parcel import, request `entryKey` and `changes` from
`activity_read.list` for the shipment. A direct member can send the
`shopParcelItems` entry’s key as `undoShopItems` with `shipmentId` and
the unchanged `purchaseId` to `shipments.associate`. This removes the
whole batch only while the parcel and contents still match. Shop respects
the correction on replay, including after a shipment merge.
