import { Toaster as Sonner, type ToasterProps } from "sonner";
import { CheckCircleIcon } from "@phosphor-icons/react/dist/csr/CheckCircle";
import { InfoIcon } from "@phosphor-icons/react/dist/csr/Info";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { WarningOctagonIcon } from "@phosphor-icons/react/dist/csr/WarningOctagon";
import { CircleNotchIcon } from "@phosphor-icons/react/dist/csr/CircleNotch";

import { useColorScheme } from "~/lib/hooks/use-appearance";

const Toaster = ({
  duration = 5000,
  closeButton = true,
  toastOptions,
  ...props
}: ToasterProps) => {
  const colorScheme = useColorScheme();
  return (
    <Sonner
      theme={colorScheme}
      duration={duration}
      closeButton={closeButton}
      className="toaster group"
      // Toasts (an Undo among them) clear an open floating inspector: left of
      // its card on desktop, above its sheet on phones.
      offset={{
        right: "calc(24px + var(--floating-inspector-toast-inset, 0px))",
      }}
      mobileOffset={{
        bottom: "calc(16px + var(--floating-inspector-sheet-inset, 0px))",
      }}
      icons={{
        success: <CheckCircleIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <WarningIcon className="size-4" />,
        error: <WarningOctagonIcon className="size-4" />,
        loading: <CircleNotchIcon className="size-4 animate-spin" />,
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      toastOptions={{
        ...toastOptions,
        classNames: {
          toast: "cn-toast",
          ...toastOptions?.classNames,
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
