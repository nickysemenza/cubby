import {
  mailImportGapLabel,
  type EmailImportOutcomeDetail,
} from "@cubby/schemas/email-fields";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { minorToMoney } from "@cubby/schemas/values/money";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { fieldEnumOptions } from "~/entity/display/enum-field-display";
import { renderOptionCell } from "~/entity/display/enum-field-display";
import { NoneValue } from "~/ui/primitives/none-value";

import type { EntityDetailFieldRenderers } from "./index";

const AtVendor = ({ vendorId }: { vendorId: string | null }) =>
  vendorId ? (
    <>
      {" "}
      at <EntityRefLink entity="vendor" id={vendorId} />
    </>
  ) : null;

/** The evidence an open import waits on. */
function WaitingOn({
  waiting,
}: {
  waiting: NonNullable<EmailImportOutcomeDetail["waitingOn"]>;
}) {
  switch (waiting.kind) {
    case "email":
      return <EntityRefLink entity="email" id={waiting.emailId} />;
    case "order":
      return (
        <>
          order {waiting.orderId}
          <AtVendor vendorId={waiting.vendorId} />
        </>
      );
    case "payment":
      return (
        <>
          a {minorToMoney(BigInt(waiting.amountMinor))} {waiting.currency} bank
          charge near {waiting.on}
          <AtVendor vendorId={waiting.vendorId} />
        </>
      );
    case "purchase":
      return waiting.purchaseId ? (
        <>
          evidence for{" "}
          <EntityRefLink entity="purchase" id={waiting.purchaseId} />
        </>
      ) : (
        <>evidence for a removed Purchase</>
      );
    case "receipt":
      return (
        <>
          a {minorToMoney(BigInt(waiting.totalMinor))} receipt on {waiting.on}
          <AtVendor vendorId={waiting.vendorId} />
        </>
      );
  }
}

/** Import outcome, ownership and the evidence that can settle it. */
export const emailDetailFields = {
  "email-import-outcome": (email, queryClient) => {
    const detail = fieldValueOf(email.fields.importOutcomeDetail);
    const outcome = detail?.outcome ?? fieldValueOf(email.fields.importOutcome);
    if (!outcome) return { value: <NoneValue /> };
    return {
      value: (
        <div className="flex w-full min-w-0 flex-col items-start gap-1 text-sm">
          {renderOptionCell(
            outcome,
            fieldEnumOptions(queryClient, "email", "importOutcome"),
          )}
          {detail?.executor ? (
            <p>
              Who settles it:{" "}
              {detail.executor === "human"
                ? "A member"
                : detail.executor === "agent"
                  ? "An agent"
                  : "Cubby"}
            </p>
          ) : null}
          {detail?.category && mailImportGapLabel(detail.category) ? (
            <p>{mailImportGapLabel(detail.category)}</p>
          ) : null}
          {detail?.waitingOn ? (
            <p>
              Waiting on <WaitingOn waiting={detail.waitingOn} />
            </p>
          ) : null}
          {detail?.runId ? (
            <EntityRefLink entity="run" id={detail.runId} />
          ) : null}
          {detail?.reason ? (
            <p className="min-w-0 break-words">{detail.reason}</p>
          ) : null}
        </div>
      ),
    };
  },
} satisfies EntityDetailFieldRenderers<"email">;
