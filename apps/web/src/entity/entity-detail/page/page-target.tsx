import { type ComponentProps, createContext, useContext } from "react";

interface PageTargets {
  /** The link others can open: a fragment here, the full page from an inspector. */
  hrefOf: (target: string) => string;
  open: (target: string) => void;
}

const PageTargetContext = createContext<PageTargets | null>(null);

export const PageTargetProvider = PageTargetContext.Provider;

/**
 * A link to one of the record's sections or tabs. On the record's page it is a
 * fragment. An inspector shares its URL with the page behind it, so there the
 * link names the record's full page, and a plain click still opens the section
 * in place when the inspector draws it.
 */
export function PageTargetLink({
  target,
  onOpen,
  children,
  ...anchor
}: Omit<ComponentProps<"a">, "href" | "onClick" | "target" | "ref"> & {
  target: string;
  /** Replaces opening the target on a plain click. */
  onOpen?: () => void;
}) {
  const targets = useContext(PageTargetContext);
  const follow = onOpen ?? (targets ? () => targets.open(target) : undefined);
  return (
    <a
      {...anchor}
      href={targets?.hrefOf(target) ?? `#${target}`}
      onClick={(event) => {
        if (
          !follow ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        follow();
      }}
    >
      {children}
    </a>
  );
}
