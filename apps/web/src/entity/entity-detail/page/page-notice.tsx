import { createContext, type ReactNode, useContext } from "react";
import { createPortal } from "react-dom";

const PageNoticeHost = createContext<HTMLElement | null | undefined>(undefined);

/** Gives every section of a page the one place its notices show. */
export const PageNoticeProvider = PageNoticeHost.Provider;

/**
 * What needs the member now, drawn above the page's content instead of inside
 * the section that knows about it: under the title on a phone, over the main
 * column on a wide page. The section keeps its state, drafts and reads.
 * Outside a record page it draws in place.
 */
export function PageNotice({ children }: { children: ReactNode }) {
  const host = useContext(PageNoticeHost);
  if (host === undefined) return children;
  return host === null ? null : createPortal(children, host);
}
