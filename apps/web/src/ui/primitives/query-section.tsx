import { QueryErrorResetBoundary } from "@tanstack/react-query";
import {
  CatchBoundary,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import {
  createContext,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from "react";

import { ErrorDisplay } from "./error-display";

const SectionErrorContext = createContext<{
  title: string;
  resetQueries: () => void;
  errorFallback?: (display: ReactNode) => ReactNode;
}>({
  title: "section",
  resetQueries: () => {},
});

function SectionError({ error, reset }: ErrorComponentProps) {
  const { title, resetQueries, errorFallback } =
    useContext(SectionErrorContext);
  const display = (
    <ErrorDisplay
      error={error}
      title={title}
      onRetry={() => {
        resetQueries();
        reset?.();
      }}
    />
  );
  return errorFallback ? errorFallback(display) : display;
}

/** Independent reads stream without suspending their page or sibling sections. */
export function QuerySection({
  children,
  fallback,
  title,
  resetKey = title,
  errorFallback,
}: {
  children: ReactNode;
  fallback: ReactNode;
  title: string;
  resetKey?: string;
  /** Places the error display inside controls that must survive a failed read. */
  errorFallback?: (display: ReactNode) => ReactNode;
}) {
  return (
    <QueryErrorResetBoundary>
      {({ reset }) => (
        <SectionErrorProvider
          title={title}
          resetQueries={reset}
          errorFallback={errorFallback}
        >
          <CatchBoundary
            getResetKey={() => resetKey}
            errorComponent={SectionError}
          >
            <SlowArrival fallback={fallback}>{children}</SlowArrival>
          </CatchBoundary>
        </SectionErrorProvider>
      )}
    </QueryErrorResetBoundary>
  );
}

function SectionErrorProvider({
  title,
  resetQueries,
  errorFallback,
  children,
}: {
  title: string;
  resetQueries: () => void;
  errorFallback?: (display: ReactNode) => ReactNode;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ title, resetQueries, errorFallback }),
    [title, resetQueries, errorFallback],
  );
  return <SectionErrorContext value={value}>{children}</SectionErrorContext>;
}

/** Where a fallback showed, and what already sat beside it. */
type FallbackSite = { parent: Element; siblings: ReadonlySet<Element> };

/**
 * Content that replaced a visible fallback fades in; a section that was ready at
 * first paint does not. Adds no wrapper, because callers and their CSS (`:empty`
 * cells, flex children) depend on the section's exact DOM.
 */
function SlowArrival({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback: ReactNode;
}) {
  const site = useRef<FallbackSite | null>(null);
  const recordSite = useCallback((next: FallbackSite) => {
    site.current = next;
  }, []);
  const takeSite = useCallback(() => {
    const arrived = site.current;
    site.current = null;
    return arrived;
  }, []);
  return (
    <Suspense
      fallback={<FallbackMark onMark={recordSite}>{fallback}</FallbackMark>}
    >
      <ArrivalFade takeSite={takeSite} />
      {children}
    </Suspense>
  );
}

function FallbackMark({
  children,
  onMark,
}: {
  children: ReactNode;
  onMark: (site: FallbackSite) => void;
}) {
  const marker = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const parent = marker.current?.parentElement;
    if (!parent) return;
    onMark({ parent, siblings: new Set(parent.children) });
  }, [onMark]);
  return (
    <>
      <span ref={marker} hidden />
      {children}
    </>
  );
}

function ArrivalFade({ takeSite }: { takeSite: () => FallbackSite | null }) {
  useEffect(() => {
    const arrived = takeSite();
    if (
      !arrived ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
    )
      return;
    for (const child of arrived.parent.children)
      if (!arrived.siblings.has(child))
        child.animate?.([{ opacity: 0 }, { opacity: 1 }], {
          duration: 120,
          easing: "cubic-bezier(0.2, 0, 0, 1)",
        });
  }, [takeSite]);
  return null;
}
