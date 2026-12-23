import type { WorkerStep } from "./messages.ts";
import { byId, element } from "./ui.ts";

/** What the popup waits on, in the member's words. */
const LABELS = {
  connect: "Connecting to Cubby",
  load: "Waiting for the page to load",
  lookup: "Looking it up in Cubby",
  similar: "Looking for similar items",
  read: "Reading the page",
  photos: "Saving photos",
  save: "Saving to Cubby",
};
type Step = WorkerStep | "connect" | "lookup" | "similar";

/** The steps begun, the last one still under way; null while nothing runs. */
let steps: Step[] | null = null;
let showAt = 0;

/** A check quicker than `quietMs` never shows its list, only its room. */
export function beginSteps(quietMs = 300) {
  steps = [];
  showAt = Date.now() + quietMs;
  if (quietMs) setTimeout(draw, quietMs);
}

/** Begins a step, which ends the one before it. */
export function beginStep(step: Step, page = 1) {
  if (step === "read")
    LABELS.read = page > 1 ? `Reading page ${page}` : "Reading the page";
  steps = steps && [...steps.filter((begun) => begun !== step), step];
  draw();
}

/**
 * Clears the list and names the step that was still under way. `keepRoom`
 * leaves its space, so nothing below an answer already shown moves.
 */
export function endSteps(keepRoom = false): string | null {
  const stopped = steps?.at(-1);
  if (keepRoom) showAt = Infinity;
  else steps = null;
  draw();
  return stopped ? LABELS[stopped] : null;
}

function draw() {
  const list = byId("progress");
  const quiet = Date.now() < showAt;
  const now = steps?.at(-1);
  list.hidden = !now;
  list.style.visibility = quiet ? "hidden" : "visible";
  list.replaceChildren(
    ...(steps ?? []).map((step) => {
      const row = element("li", { text: LABELS[step] });
      if (step !== now) {
        row.className = "done";
        row.append(element("span", { className: "sr-only", text: ", done" }));
      }
      return row;
    }),
  );
  // Only the step under way is announced, never the whole list again.
  byId("progress-status").textContent = now && !quiet ? LABELS[now] : "";
}
