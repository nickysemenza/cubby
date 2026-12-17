import { render, screen, fireEvent } from "@testing-library/react";
import { it, expect } from "vite-plus/test";

import { AgentTranscript } from "./agent-transcript";

it("keeps nested Code Mode reads visible after a script error", async () => {
  render(
    <AgentTranscript
      live={false}
      settlements={[]}
      messages={[
        {
          id: "one",
          role: "assistant",
          purpose: "coordinator",
          display: "Today",
          createdAt: "2026-09-01T00:00:00Z",
          parts: [
            {
              type: "tool",
              toolName: "codemode",
              toolCallId: "script",
              input: { code: "text(1)" },
              state: "output-error",
              errorText: "Script stopped",
              output: {
                details: {
                  calls: [
                    {
                      id: 1,
                      name: "mcp__cubby__run_read",
                      args: JSON.stringify({ action: "repair_products" }),
                      status: "ok",
                      durationMs: 35,
                    },
                    {
                      id: 2,
                      name: "mcp__cubby__run_read",
                      args: '{"action":"repair_con…',
                      status: "error",
                      error: "Scope changed",
                    },
                  ],
                },
              },
            },
          ],
        },
      ]}
    />,
  );
  expect(screen.getByText("2 nested calls")).toBeTruthy();
  fireEvent.click(await screen.findByText("run_read.repair_products"));
  expect(screen.getAllByText("Argument preview")).toHaveLength(2);
  expect(screen.getByText("Call error")).toBeTruthy();
  expect(screen.getByText("Recorded details")).toBeTruthy();
});
