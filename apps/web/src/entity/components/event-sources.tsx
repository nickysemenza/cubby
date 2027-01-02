import type { EventSource, EventSourceIcon } from "@cubby/schemas/event-source";

import { ReportRefLink } from "~/entity/components/report-ref-link";
import type { Icon } from "~/ui/icon";
import { AgentIcon } from "~/ui/icons/agent.gen";
import { AutomationIcon } from "~/ui/icons/automation.gen";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { CameraIcon } from "~/ui/icons/camera.gen";
import { DeviceIcon } from "~/ui/icons/device.gen";
import { EmailIcon } from "~/ui/icons/email.gen";
import { ExpenseIcon } from "~/ui/icons/expense.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { FinancialAccountIcon } from "~/ui/icons/financial-account.gen";
import { IntegrationIcon } from "~/ui/icons/integration.gen";
import { PurchaseIcon } from "~/ui/icons/purchase.gen";
import { ShipmentIcon } from "~/ui/icons/shipment.gen";
import { ShopOrderIcon } from "~/ui/icons/shop-order.gen";
import { TextMessageIcon } from "~/ui/icons/text-message.gen";
import { UndoIcon } from "~/ui/icons/undo.gen";
import { WebIcon } from "~/ui/icons/web.gen";

const SOURCE_ICON = {
  agent: AgentIcon,
  automation: AutomationIcon,
  calendar: CalendarIcon,
  camera: CameraIcon,
  device: DeviceIcon,
  email: EmailIcon,
  expense: ExpenseIcon,
  financialAccount: FinancialAccountIcon,
  integration: IntegrationIcon,
  purchase: PurchaseIcon,
  shipment: ShipmentIcon,
  shopOrder: ShopOrderIcon,
  textMessage: TextMessageIcon,
  undo: UndoIcon,
  web: WebIcon,
} as const satisfies Record<EventSourceIcon, Icon>;

function SourceMark({ source }: { source: EventSource }) {
  // A record's own pill already draws its icon.
  if (source.ref)
    return <ReportRefLink reference={source.ref} text={source.label} />;
  const Glyph = SOURCE_ICON[source.icon];
  const content = (
    <>
      <Glyph aria-hidden className="size-3.5 shrink-0" />
      <span className="max-w-48 min-w-0 truncate" title={source.label}>
        {source.label}
      </span>
    </>
  );
  const className = "inline-flex min-w-0 items-center gap-1";
  return source.url ? (
    <a
      href={source.url}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
    >
      {content}
      <ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0" />
      <span className="sr-only"> (opens in new tab)</span>
    </a>
  ) : (
    <span className={className}>{content}</span>
  );
}

/** Who told Cubby about an event: each source's icon and name, on one quiet line. */
export function EventSources({ sources }: { sources: readonly EventSource[] }) {
  if (sources.length === 0) return null;
  return (
    <span
      data-slot="event-sources"
      className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
    >
      <span className="sr-only">Source:</span>
      {sources.map((source) => (
        <SourceMark
          key={source.ref?.id ?? source.url ?? source.label}
          source={source}
        />
      ))}
    </span>
  );
}
