import type { SourcesOverview } from "@cubby/schemas/observability";
import type { ReactNode } from "react";

import { useMemberScope } from "~/domains/ledger-party/ui/member-scope";
import { Picker } from "~/ui/forms/picker";
import { Stack } from "~/ui/surfaces/stack";

import { CoverageCalendar } from "./coverage-calendar";
import { GoogleCalendarSyncPanel } from "./google-calendar-sync";
import { AttachmentSearch } from "./intake-ledgers";
import { MessageIntakePanel } from "./message-intake";
import { ParcelSyncPanel } from "./parcel-sync";
import { ShopSyncTimeline } from "./shop-sync";
import { type HistorySource, historySourceSchema } from "./sources-search";

const LABEL = {
  shop: "Shop",
  parcel: "Parcel",
  google_calendar: "Calendar",
  messages: "Messages",
  attachments: "Attachments",
} as const satisfies Record<HistorySource, string>;

const OPTIONS = historySourceSchema.options.map((value) => ({
  value,
  label: LABEL[value],
}));

/** One source's recent work at a time, then which months were ever searched. */
export function HistoryView({
  data,
  source,
  onSourceChange,
}: {
  data: NonNullable<SourcesOverview["data"]>;
  source: HistorySource;
  onSourceChange?: (next: HistorySource) => void;
}) {
  const scope = useMemberScope();
  const days = data.sourceDaysByMember;
  const panels = {
    shop: () => (
      <ShopSyncTimeline
        timeline={data.shopTimeline}
        scope={scope}
        days={days}
      />
    ),
    parcel: () => (
      <ParcelSyncPanel
        timeline={data.parcelTimeline}
        scope={scope}
        days={days}
      />
    ),
    google_calendar: () => (
      <GoogleCalendarSyncPanel
        timeline={data.googleCalendarTimeline}
        scope={scope}
        days={days}
      />
    ),
    messages: () => (
      <MessageIntakePanel
        timeline={data.messageIntakeTimeline}
        scope={scope}
        days={days}
      />
    ),
    attachments: () => <AttachmentSearch attachments={data.attachmentSearch} />,
  } satisfies Record<HistorySource, () => ReactNode>;
  return (
    <Stack gap="lg">
      <Picker
        mode="segmented"
        label="History source"
        compact
        options={OPTIONS}
        value={source}
        onValueChange={(value) => {
          const next = historySourceSchema.safeParse(value);
          if (next.success) onSourceChange?.(next.data);
        }}
      />
      {panels[source]()}
      <CoverageCalendar months={data.coverageCalendar} />
    </Stack>
  );
}
