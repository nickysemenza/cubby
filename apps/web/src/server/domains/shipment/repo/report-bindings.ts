import { withMessageIntakeProvenance } from "~/server/domains/message-intake/repo/operator-provenance";
import { shipmentTrackingReport } from "~/server/domains/shipment/repo/report-shipment";
import { shipmentOperatorReport } from "~/server/domains/shipment/repo/report-shipment-operator";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  "shipment.tracking": reportBuilder(shipmentTrackingReport),
  "shipment.operator": reportBuilder(async (db, code) =>
    withMessageIntakeProvenance(
      db,
      { entity: "shipment", id: code },
      await shipmentOperatorReport(db, code),
    ),
  ),
};
