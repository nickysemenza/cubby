import type { ReactNode } from "react";

interface ProseProps {
  children: ReactNode;
}

export function Prose({ children }: ProseProps) {
  return (
    <div className="max-w-none min-w-0 break-words [&_a]:text-link [&_a]:underline [&_a]:underline-offset-4 hover:[&_a]:text-link/80 [&_code]:rounded-chip [&_code]:bg-well [&_code]:px-2 [&_code]:py-1 [&_code]:font-mono [&_code]:text-sm [&_h1]:mb-4 [&_h1]:font-heading [&_h1]:text-xl [&_h1]:font-semibold [&_h1]:tracking-tight [&_h2]:mt-6 [&_h2]:mb-2 [&_h2]:border-b [&_h2]:border-border [&_h2]:pb-2 [&_h2]:font-heading [&_h2]:text-lg [&_h2]:font-semibold [&_h3]:mt-6 [&_h3]:mb-2 [&_h3]:font-heading [&_h3]:text-base [&_h3]:font-semibold [&_li]:text-muted-foreground [&_ol]:mb-4 [&_ol]:ml-6 [&_ol]:list-decimal [&_ol]:space-y-1 [&_p]:mb-4 [&_p]:leading-7 [&_p]:text-muted-foreground [&_pre]:my-4 [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:rounded-well [&_pre]:bg-well [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_strong]:font-medium [&_strong]:text-foreground [&_ul]:mb-4 [&_ul]:ml-6 [&_ul]:list-disc [&_ul]:space-y-1">
      {children}
    </div>
  );
}
