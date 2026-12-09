import { shopOrderOperatorReport } from "~/server/domains/shop/repo/report-shop-order-operator";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  "shopOrder.operator": reportBuilder(shopOrderOperatorReport),
};
