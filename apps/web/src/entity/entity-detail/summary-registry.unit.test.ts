import { expect, it } from "vite-plus/test";

import { installFeatures } from "~/domains/registry";

import {
  entitySummaryIsAppended,
  resolveEntitySummaryComponent,
} from "./summary-registry";

installFeatures();

it("adds the sizes table to a Product's Summary without replacing it", () => {
  expect(resolveEntitySummaryComponent("product")).not.toBeNull();
  expect(entitySummaryIsAppended("product")).toBe(true);
});
