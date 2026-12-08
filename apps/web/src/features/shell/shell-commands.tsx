import { createContext, type ReactNode, useContext } from "react";

type ShellCommands = {
  /** Opens the global ⌘K command menu. */
  openSearch: () => void;
};

const ShellCommandsContext = createContext<ShellCommands | null>(null);

/** The authenticated shell's commands, for page surfaces that dispatch into them. */
export function ShellCommandsProvider({
  openSearch,
  children,
}: ShellCommands & { children: ReactNode }) {
  return (
    <ShellCommandsContext value={{ openSearch }}>
      {children}
    </ShellCommandsContext>
  );
}

/** The shell's ⌘K opener; undefined outside the authenticated shell. */
export function useOpenSearch(): (() => void) | undefined {
  return useContext(ShellCommandsContext)?.openSearch;
}
