import { shipmentTrackingReport } from "~/domains/shipment/server/repo/report-shipment";
import { shipmentOperatorReport } from "~/domains/shipment/server/repo/report-shipment-operator";
import { withMessageIntakeProvenance } from "~/server/domains/message-intake/repo/operator-provenance";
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
