import { useMediaQuery } from "./use-media-query";

const MOBILE_QUERY = "(max-width: 767px)";

/** Read and subscribe to the mobile breakpoint, sharing one native listener across components. */
export function useIsMobile(): boolean {
  return useMediaQuery(MOBILE_QUERY, false);
}
