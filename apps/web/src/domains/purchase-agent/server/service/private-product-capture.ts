import { z } from "zod";

import workflow from "./private-product-capture-workflow.md?raw";

const action = z.enum(["browser_read", "browser_follow"]);

type HistoryView = Readonly<Record<string, string>>;

export type PrivateCaptureContext = {
  reason: "direct_order_unavailable" | "order_not_on_page";
  orderDate: string | null;
  currentView: HistoryView | null;
  visitedViews: HistoryView[];
  steps: { action: z.infer<typeof action>; ref: number; view: HistoryView }[];
};

export const privateCaptureDecision = z.strictObject({
  action: z.enum(["browser_read", "browser_follow", "stop"]),
  ref: z.int().nonnegative().nullable(),
});
export type PrivateCaptureDecision = z.infer<typeof privateCaptureDecision>;

export function privateCaptureRequest(context: PrivateCaptureContext) {
  return {
    systemPrompts: [workflow],
    messages: [{ role: "user" as const, content: JSON.stringify(context) }],
  };
}
