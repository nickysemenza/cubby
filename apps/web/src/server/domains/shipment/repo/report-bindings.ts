import { shipmentTrackingReport } from "~/server/domains/shipment/repo/report-shipment";
import { shipmentOperatorReport } from "~/server/domains/shipment/repo/report-shipment-operator";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  "shipment.tracking": reportBuilder(shipmentTrackingReport),
  "shipment.operator": reportBuilder((db, code) =>
    shipmentOperatorReport(db, code),
  ),
};
