/** Component previews run without Start's server compiler. Server request
 * storage cannot exist in Chromium; reaching it is a missing read seam, not
 * an invitation to emulate a server context. Real HTTP journeys own that path. */
function unavailableContext(): never {
  throw new Error(
    "Server request context is unavailable in a component preview",
  );
}

export function getStartContext(): never {
  return unavailableContext();
}

export function runWithStartContext(): never {
  return unavailableContext();
}
