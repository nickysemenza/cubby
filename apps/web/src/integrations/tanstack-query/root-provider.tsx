import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SkulletProvider } from "skullet/react";

import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";

export { getContext, type RootMutationSuccessRuntime } from "./query-context";

const EMPTY_REFS = [] as const;
const SKULLET_THEME = {
  animation: "none",
  light: {
    base: "var(--brand-inset)",
    highlight: "var(--brand-inset)",
  },
} as const;

export function Provider({
  children,
  queryClient,
}: {
  children: React.ReactNode;
  queryClient: QueryClient;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <SkulletProvider mode="light" theme={SKULLET_THEME}>
        <EntityDisplayImagesProvider refs={EMPTY_REFS} collectMountedRefs>
          {children}
        </EntityDisplayImagesProvider>
      </SkulletProvider>
    </QueryClientProvider>
  );
}
