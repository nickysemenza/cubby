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
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { InlineLoadFailure } from "./error-display";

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
    <InlineLoadFailure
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

/**
 * Scope the arrival to the section itself. The hidden boundary markers are
 * only mounted during a reveal and removed before paint, keeping the ready
 * section's DOM transparent to layouts and selectors such as :empty.
 */
function SlowArrival({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback: ReactNode;
}) {
  const [waiting, setWaiting] = useState(false);
  const onFallback = useCallback(() => setWaiting(true), []);
  const onArrival = useCallback(() => setWaiting(false), []);
  const start = useRef<HTMLSpanElement>(null);
  const end = useRef<HTMLSpanElement>(null);
  return (
    <Suspense fallback={<FallbackMark onMark={onFallback}>{fallback}</FallbackMark>}>
      {waiting && <span ref={start} hidden />}
      {children}
      {waiting && <span ref={end} hidden />}
      {waiting && <ArrivalFade start={start} end={end} onArrival={onArrival} />}
    </Suspense>
  );
}

function FallbackMark({
  children,
  onMark,
}: {
  children: ReactNode;
  onMark: () => void;
}) {
  useLayoutEffect(onMark, [onMark]);
  return children;
}

function ArrivalFade({
  start,
  end,
  onArrival,
}: {
  start: { current: HTMLSpanElement | null };
  end: { current: HTMLSpanElement | null };
  onArrival: () => void;
}) {
  useLayoutEffect(() => {
    const last = end.current;
    if (last && !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      const styles = getComputedStyle(document.documentElement);
      const duration =
        Number.parseFloat(styles.getPropertyValue("--brand-motion-fast")) ||
        120;
      const easing =
        styles.getPropertyValue("--brand-ease-cozy").trim() ||
        "cubic-bezier(0.22, 1, 0.36, 1)";
      for (
        let node = start.current?.nextElementSibling;
        node && node !== last;
        node = node.nextElementSibling
      ) {
        node.animate?.([{ opacity: 0 }, { opacity: 1 }], {
          duration,
          easing,
        });
      }
    }
    onArrival();
  }, [start, end, onArrival]);
  return null;
}
