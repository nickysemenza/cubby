import { vendorFrequentProductsSummary } from "~/domains/vendor/server/repo/report-summary";
import { vendorMailSearchReport } from "~/domains/vendor/server/repo/report-vendor";
import { vendorOperatorReport } from "~/domains/vendor/server/repo/report-vendor-operator";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  "vendor.frequent-products": reportBuilder(vendorFrequentProductsSummary),
  "vendor.mail-search": reportBuilder(vendorMailSearchReport),
  "vendor.operator": reportBuilder(vendorOperatorReport),
};
