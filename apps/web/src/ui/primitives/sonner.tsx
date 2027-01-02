import { Toaster as Sonner, type ToasterProps } from "sonner";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { LoadingIcon } from "~/ui/icons/loading.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";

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
      // its card on desktop, above its sheet on phones. They also clear the
      // phone tab bar, which stays up to `md`, past sonner's own phone width.
      offset={{
        right: "calc(24px + var(--floating-inspector-toast-inset, 0px))",
        bottom: "calc(24px + var(--app-chrome-bottom, 0px))",
      }}
      mobileOffset={{
        bottom:
          "calc(16px + max(var(--app-chrome-bottom, 0px), var(--floating-inspector-sheet-inset, 0px)))",
      }}
      icons={{
        success: <SuccessIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <WarningIcon className="size-4" />,
        error: <ErrorIcon className="size-4" />,
        loading: <LoadingIcon className="size-4 animate-spin" />,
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
          closeButton: "cn-toast-close",
          ...toastOptions?.classNames,
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
