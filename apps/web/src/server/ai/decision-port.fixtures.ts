import { vi } from "vite-plus/test";

import type { DecisionPort } from "./decision-model";

export function decisionPortFor(
  choice: string,
  probabilities: Record<string, number>,
) {
  const port: DecisionPort = vi.fn(async () => ({
    answers: {
      selection: {
        type: "choice" as const,
        choice,
        confidence: 0.9,
        probabilities,
      },
    },
  }));
  return port;
}
