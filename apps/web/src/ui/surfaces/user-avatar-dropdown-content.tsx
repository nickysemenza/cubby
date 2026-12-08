import { GearIcon } from "@phosphor-icons/react/dist/csr/Gear";
import { SignOutIcon } from "@phosphor-icons/react/dist/csr/SignOut";
import { Link } from "@tanstack/react-router";

import { authClient } from "~/lib/auth-client";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { personInitials } from "~/ui/domain/person-avatar";
import { Avatar, AvatarFallback, AvatarImage } from "~/ui/primitives/avatar";
import { Description } from "~/ui/primitives/description";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { AccountPlaceholder } from "~/ui/surfaces/user-avatar-dropdown";

export function UserAvatarMenu({
  user,
  onSignOut,
  onSettings,
}: {
  user: { name?: string | null; email?: string | null; image?: string | null };
  onSignOut: () => void;
  /** Optional click handler for preview sandboxes that shouldn't navigate to `/settings`. */
  onSettings?: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="flex size-10 items-center justify-center rounded-control border border-border bg-sheet transition-colors outline-none hover:bg-well focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background md:size-7"
        aria-label="Account menu"
      >
        <Avatar size="sm">
          {user.image && <AvatarImage src={user.image} alt={user.name ?? ""} />}
          <AvatarFallback>{personInitials(user.name ?? "")}</AvatarFallback>
        </Avatar>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="font-normal">
            <div className="flex flex-col space-y-1">
              <p className="text-sm leading-none font-medium">{user.name}</p>
              <Description size="xs" className="leading-none">
                {user.email}
              </Description>
            </div>
          </DropdownMenuLabel>
          {onSettings ? (
            <DropdownMenuItem onClick={onSettings}>
              <GearIcon />
              <span>Settings</span>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem render={<Link to="/settings" />}>
              <GearIcon />
              <span>Settings</span>
            </DropdownMenuItem>
          )}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onSignOut} variant="destructive">
          <SignOutIcon />
          <span>Sign out</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export const UserAvatarMenuContent = () => {
  const hydrated = useHydrated();
  const session = authClient.useSession();
  const user = session.data?.user;

  // The better-auth session store can resolve *before* React hydrates, so the
  // real avatar trigger would render on the first client pass while SSR emitted
  // the placeholder → hydration mismatch (CUBBY-2). Gate on useHydrated() so the
  // first client render is byte-identical to SSR (always the placeholder).
  if (!hydrated || !user) return <AccountPlaceholder />;

  return (
    <UserAvatarMenu user={user} onSignOut={() => void authClient.signOut()} />
  );
};
