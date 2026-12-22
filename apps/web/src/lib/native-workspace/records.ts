/** Whether this document is a hosted Products list or record. Native owns its
 * navigation, title and photo picker; the attribute comes from the root route. */
export function isHostedRecords() {
  return (
    typeof document !== "undefined" &&
    document.documentElement.hasAttribute("data-hosted-records")
  );
}
