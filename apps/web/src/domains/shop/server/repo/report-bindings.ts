import { shopOrderOperatorReport } from "~/domains/shop/server/repo/report-shop-order-operator";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  "shopOrder.operator": reportBuilder(shopOrderOperatorReport),
};
