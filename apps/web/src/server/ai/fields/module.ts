import { modelAsks } from "~/server/ai/model-asks";
/**
 * The `fields` scope's kernel module: the field Ask, the one `fields`
 * reconciler, and the machinery capability of every authored entity that
 * declares AI fill-in.
 */
import { defineModule } from "~/server/kernel/declare";

import { fieldAsk, fieldBaselineAsk } from "./ask";
import { fieldsCapabilities, fieldsReconciler } from "./reconciler";
import { photoInventoryObservation } from "./repo/photo-evidence-kind";
import { fieldResearchAsk } from "./research";

export const fieldsKernelModule = defineModule({
  name: "fields",
  asks: [fieldAsk, fieldBaselineAsk, fieldResearchAsk, ...modelAsks],
  evidence: [photoInventoryObservation],
  reconcilers: [fieldsReconciler()],
  machinery: fieldsCapabilities(),
});
