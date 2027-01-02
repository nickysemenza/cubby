import { ClientOnly, Link } from "@tanstack/react-router";

import { authClient } from "~/lib/auth-client";
import { PersonAvatar } from "~/ui/domain/person-avatar";
import { PersonIcon } from "~/ui/icons/person.gen";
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

/** The account trigger's footprint until the session and menu load. */
export function AccountPlaceholder() {
  return (
    <span
      aria-hidden="true"
      className="flex size-11 items-center justify-center rounded-control border-border md:size-7 md:border md:bg-sheet"
    >
      <span className="flex size-6 items-center justify-center rounded-full bg-well text-muted-foreground">
        <PersonIcon className="size-3.5" aria-hidden="true" />
      </span>
    </span>
  );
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
          id={avatarId}
          name={displayName}
          image={user.image}
          size="sm"
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="font-normal">
            <div className="flex min-w-0 flex-col space-y-1">
              <p
                title={user.name ?? undefined}
                className="truncate text-sm leading-none font-medium"
              >
                {user.name}
              </p>
              <Description
                size="xs"
                title={user.email ?? undefined}
                className="truncate leading-none"
              >
                {user.email}
              </Description>
            </div>
          </DropdownMenuLabel>
          <DropdownMenuItem
            {...(onSettings
              ? { onClick: onSettings }
              : { render: <Link to="/settings/account" /> })}
          >
            <SettingsIcon />
            <span>Settings</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            render={
              <Link to="/system/background" search={{ view: "providers" }} />
            }
          >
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
