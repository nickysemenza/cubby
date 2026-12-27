import { ClientOnly, Link } from "@tanstack/react-router";

import { authClient } from "~/lib/auth-client";
import { PersonAvatar } from "~/ui/domain/person-avatar";
import { SettingsIcon } from "~/ui/icons/settings.gen";
import { SignOutIcon } from "~/ui/icons/sign-out.gen";
import { SystemIcon } from "~/ui/icons/system.gen";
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
import { Skeleton } from "~/ui/primitives/skeleton";

/** The account trigger's footprint until the session and menu load. */
export function AccountPlaceholder() {
  return <Skeleton className="size-11 rounded-full md:size-7" />;
}

type AvatarToneResolver = (user: {
  id?: string | null;
  email?: string | null;
}) => string | undefined;

export function UserAvatarDropdown({
  resolveAvatarId,
}: {
  resolveAvatarId?: AvatarToneResolver;
} = {}) {
  return (
    <ClientOnly fallback={<AccountPlaceholder />}>
      <SessionMenu resolveAvatarId={resolveAvatarId} />
    </ClientOnly>
  );
}

export function UserAvatarMenu({
  user,
  avatarId,
  onSignOut,
  onSettings,
}: {
  user: {
    id?: string | null;
    name?: string | null;
    email?: string | null;
    image?: string | null;
  };
  avatarId?: string;
  onSignOut: () => void;
  /** Optional click handler for preview sandboxes that shouldn't navigate to `/settings`. */
  onSettings?: () => void;
}) {
  const displayName = user.name ?? user.email ?? "";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="flex size-11 items-center justify-center rounded-control border-border transition-colors outline-none hover:bg-well focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background md:size-7 md:border md:bg-sheet"
        aria-label="Account menu"
      >
        <PersonAvatar
          id={avatarId ?? user.id ?? user.email ?? displayName}
          name={displayName}
          image={user.image}
          size="sm"
        />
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
              <SettingsIcon />
              <span>Settings</span>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem render={<Link to="/settings/account" />}>
              <SettingsIcon />
              <span>Settings</span>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem render={<Link to="/system/pipelines" />}>
            <SystemIcon />
            <span>System tools</span>
          </DropdownMenuItem>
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

const SessionMenu = ({
  resolveAvatarId,
}: {
  resolveAvatarId?: AvatarToneResolver;
} = {}) => {
  const session = authClient.useSession();
  const user = session.data?.user;

  if (!user) return <AccountPlaceholder />;

  return (
    <UserAvatarMenu
      user={user}
      avatarId={resolveAvatarId?.(user)}
      onSignOut={() => void authClient.signOut()}
    />
  );
};
