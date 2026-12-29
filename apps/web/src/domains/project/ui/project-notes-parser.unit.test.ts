import { describe, expect, it } from "vite-plus/test";

import { parseProjectNotes } from "./project-notes-parser";

describe("parseProjectNotes", () => {
  it("lifts labelled, priced decisions out and keeps ordinary quotes as prose", () => {
    const notes = [
      "Footings went in first.",
      "",
      "> Decision (Framing · Oct 3): Switched to cedar posts",
      "> after the pine quote, +$1,340.",
      "",
      "> A neighbour said the slab would crack.",
      "",
      "> **Decision:** Dropped the second light, -$200.50",
      "",
      "> Decision: Kept the original paver colour.",
      "",
      "Finish coat on Dec 22.",
    ].join("\n");

    const { body, decisions } = parseProjectNotes(notes);

    expect(decisions).toEqual([
      {
        id: "decision-0",
        text: "Switched to cedar posts after the pine quote, +$1,340.",
        label: "Framing · Oct 3",
        costDelta: 1340,
      },
      {
        id: "decision-1",
        text: "Dropped the second light, -$200.50",
        label: null,
        costDelta: -200.5,
      },
      {
        id: "decision-2",
        text: "Kept the original paver colour.",
        label: null,
        costDelta: null,
      },
    ]);
    expect(body).toBe(
      [
        "Footings went in first.",
        "",
        "> A neighbour said the slab would crack.",
        "",
        "Finish coat on Dec 22.",
      ].join("\n"),
    );
  });

  it("leaves a decision-shaped quote inside a code fence alone", () => {
    const notes = "```\n> Decision: not parsed\n```";
    expect(parseProjectNotes(notes)).toEqual({ body: notes, decisions: [] });
  });

  it("keeps mismatched and shorter closing fences and code whitespace", () => {
    const code = [
      "    indented example",
      "",
      "````markdown",
      "~~~",
      "> Decision: still inside the fence",
      "```",
      "",
      "",
      "> Decision: still inside the longer fence",
      "````",
    ].join("\r\n");
    const { body, decisions } = parseProjectNotes(
      `${code}\r\n\r\n> Decision: Add the gate, +$75.\r\n\r\nDone.`,
    );
    expect(body).toBe(`${code}\r\n\r\nDone.`);
    expect(decisions).toEqual([
      {
        id: "decision-0",
        text: "Add the gate, +$75.",
        label: null,
        costDelta: 75,
      },
    ]);
  });
});
