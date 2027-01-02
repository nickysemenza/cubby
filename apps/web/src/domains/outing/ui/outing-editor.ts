import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useId } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { formatCurrency } from "~/lib/number-format";
import type { PickerOption } from "~/ui/forms/picker-option";

export interface OutingEditorProps {
  outingRecord: DetailRecordOf<"outing">;
}
export interface MemberEditorProps extends OutingEditorProps {
  memberOptions: PickerOption[];
  defaultMemberId: LedgerPartyShortcode | null;
}

export function formatCents(cents: number): string {
  return formatCurrency(cents / 100);
}

export function useOutingFieldId() {
  const prefix = useId();
  return (name: string) => `${prefix}-${name}`;
}
