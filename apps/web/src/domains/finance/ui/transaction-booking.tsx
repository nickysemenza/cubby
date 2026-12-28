import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { expectsBookingReview } from "./booking-review-state";
import { FinancialBookingCorrectionReview } from "./financial-booking-correction-review";
import { FinancialBookingReview } from "./financial-booking-review";

/** Records a transaction's spending as an Expense, or corrects one already recorded. */
export const TransactionBooking: DetailSlotComponent<
  "financialTransaction"
> = ({ record }) =>
  expectsBookingReview(record) ? (
    <FinancialBookingReview transaction={record} />
  ) : (
    <Disclosure summary="Correct this booking">
      <FinancialBookingCorrectionReview transaction={record} />
    </Disclosure>
  );
