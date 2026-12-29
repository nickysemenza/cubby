import { z } from "zod";

import workflow from "./private-product-capture-workflow.md?raw";

type HistoryView = Readonly<Record<string, string>>;

export type PrivateCaptureContext = {
  reason: "order_not_on_page";
  orderDate: string | null;
  currentView: HistoryView | null;
  visitedViews: HistoryView[];
  steps: { action: "browser_follow"; ref: number; view: HistoryView }[];
};

export const privateCaptureDecision = z.strictObject({
  action: z.enum(["browser_follow", "stop"]),
  ref: z.int().nonnegative().nullable(),
});
export type PrivateCaptureDecision = z.infer<typeof privateCaptureDecision>;

export function privateCaptureRequest(context: PrivateCaptureContext) {
  return {
    systemPrompts: [workflow],
    messages: [{ role: "user" as const, content: JSON.stringify(context) }],
  };
}
