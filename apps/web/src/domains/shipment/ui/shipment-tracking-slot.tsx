import { ReceiveArrival } from "~/domains/home/ui/arriving";
import { useHouseholdPulse } from "~/domains/home/ui/household-pulse";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

/**
 * A delivered box's "Receive into Inventory", read from the same Pulse arrival the Today card
 * shows: the stock-tracked lines in this Shipment not yet on a shelf, received one at a time.
 */
function ShipmentReceive({ shipment }: { shipment: string }) {
  const pulse = useHouseholdPulse();
  const arrival = pulse.data?.data?.arriving.find(
    (entry) => entry.shipmentShortcode === shipment,
  );
  if (!arrival?.convergence.delivered || arrival.receivable.length === 0)
    return null;
  return (
    <Row gap="sm" className="items-center">
      <span className="text-sm text-muted-foreground">
        Delivered — put it away:
      </span>
      <ReceiveArrival receivable={arrival.receivable} />
    </Row>
  );
}

/** The Shipment's tracking evidence, led by its Receive action once the box is delivered. */
export function ShipmentTrackingSlot({
  record,
}: {
  record: DetailRecordOf<"shipment">;
}) {
  return (
    <Stack gap="sm">
      <ShipmentReceive shipment={record.id} />
      <EntityReportSlot
        slot="shipment.tracking"
        id={record.id}
        record={record}
      />
    </Stack>
  );
}
