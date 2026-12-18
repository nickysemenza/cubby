import { useMemberToneLookup } from "~/entity/components/member-full-name";
import { useMemberParties } from "~/entity/components/use-member-parties";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { authClient } from "~/lib/auth-client";
import { Stack } from "~/ui/surfaces/stack";

import { OutingAttendance } from "./outing-attendance";
import { OutingExpenses } from "./outing-expenses";
import { OutingLineup } from "./outing-lineup";

export const OutingSetsAttendanceSlot: DetailSlotComponent<"outing"> = ({
  record,
}) => {
  const session = authClient.useSession();
  const members = useMemberParties();
  const lookupParty = useMemberToneLookup();
  const signedInParty = session.data
    ? lookupParty(session.data.user)
    : undefined;
  const props = {
    outingRecord: record,
    memberOptions: members.map(({ id, name }) => ({ value: id, label: name })),
    defaultMemberId:
      members.find(({ id }) => id === signedInParty)?.id ??
      members[0]?.id ??
      null,
  };
  return (
    <Stack gap="md" key={record.id}>
      <OutingLineup {...props} />
      <OutingAttendance {...props} />
      <OutingExpenses outingRecord={record} />
    </Stack>
  );
};
