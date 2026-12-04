import { DotsThreeIcon } from "@phosphor-icons/react/dist/csr/DotsThree";
import {
  type ComponentProps,
  type ReactNode,
  type SyntheticEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";

type Props = Omit<ComponentProps<typeof Button>, "children" | "variant">;

export function MoreMenuTrigger({
  "aria-label": label = "More actions",
  size = "icon-sm",
  ...props
}: Props) {
  return (
    <DropdownMenuTrigger
      render={
        <Button
          type="button"
          variant="ghost"
          size={size}
          aria-label={label}
          {...props}
        />
      }
    >
      <DotsThreeIcon aria-hidden />
    </DropdownMenuTrigger>
  );
}

/**
 * Overflow "…" menu for repeated rows and cards: renders a plain button at
 * rest and mounts the Base UI DropdownMenu and its items only on first press
 * or ArrowDown, preserving keyboard focus across the mount.
 */
export function LazyMoreMenu({
  items,
  align = "end",
  contentClassName,
  stopPropagation = false,
  "aria-label": label = "More actions",
  size = "icon-sm",
  disabled,
  className,
  ...rest
}: Omit<Props, "onClick" | "onKeyDown"> & {
  items: () => ReactNode;
  align?: ComponentProps<typeof DropdownMenuContent>["align"];
  contentClassName?: string;
  stopPropagation?: boolean;
}) {
  const [activated, setActivated] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (!activated || !refocus.current) return;
    refocus.current = false;
    triggerRef.current?.focus({ preventScroll: true });
  }, [activated]);

  if (!activated) {
    const activate = (event: SyntheticEvent<HTMLButtonElement>) => {
      if (stopPropagation) event.stopPropagation();
      if (disabled) return;
      refocus.current = event.currentTarget === document.activeElement;
      setActivated(true);
    };
    return (
      <Button
        type="button"
        variant="ghost"
        size={size}
        disabled={disabled}
        className={className}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={false}
        onClick={activate}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown") return;
          event.preventDefault();
          activate(event);
        }}
        {...rest}
      >
        <DotsThreeIcon aria-hidden />
      </Button>
    );
  }

  return (
    <DropdownMenu defaultOpen>
      <MoreMenuTrigger
        ref={triggerRef}
        aria-label={label}
        size={size}
        disabled={disabled}
        className={className}
        onClick={
          stopPropagation ? (event) => event.stopPropagation() : undefined
        }
        {...rest}
      />
      <DropdownMenuContent
        align={align}
        className={contentClassName}
        onClick={
          stopPropagation ? (event) => event.stopPropagation() : undefined
        }
      >
        {items()}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
