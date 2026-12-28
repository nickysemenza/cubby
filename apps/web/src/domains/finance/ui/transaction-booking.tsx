import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { Description } from "~/ui/primitives/description";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { bookingNotNeeded, expectsBookingReview } from "./booking-review-state";
import { FinancialBookingCorrectionReview } from "./financial-booking-correction-review";
import { FinancialBookingReview } from "./financial-booking-review";

/** Records a transaction's spending as an Expense, or corrects one already recorded. */
export const TransactionBooking: DetailSlotComponent<
  "financialTransaction"
> = ({ record }) => {
  if (expectsBookingReview(record))
    return <FinancialBookingReview transaction={record} />;
  if (bookingNotNeeded(record))
    return (
      <Stack gap="xs">
        <Description>Nothing to record as an Expense.</Description>
        {record.ledgerTransferId ? (
          <Row align="center" gap="xs">
            <Description>Evidence for</Description>
            <EntityRefLink
              entity="ledgerTransfer"
              id={record.ledgerTransferId}
            />
          </Row>
        ) : null}
      </Stack>
    );
  return (
    <Disclosure summary="Correct this booking">
      <FinancialBookingCorrectionReview transaction={record} />
    </Disclosure>
  );
};
