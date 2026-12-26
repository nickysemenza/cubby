import { Link } from "@tanstack/react-router";

import { useMemberToneLookup } from "~/entity/components/member-full-name";
import { QuickActionsMenu } from "~/entity/navigation/quick-actions-menu";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";
import { UserAvatarDropdown } from "~/ui/surfaces/user-avatar-dropdown";

export function AuthenticatedShellAccount() {
  const resolveAvatarId = useMemberToneLookup();
  return <UserAvatarDropdown resolveAvatarId={resolveAvatarId} />;
}

/** Search, Create and account, in the phone bar on every route. */
export function MobileShellControls() {
  return (
    <Row align="center" className="ml-auto shrink-0">
      <Button
        variant="ghost"
        size="icon"
        className="size-11"
        aria-label="Search"
        nativeButton={false}
        render={<Link to="/search" />}
      >
        <SearchIcon className="size-5" />
      </Button>
      <QuickActionsMenu />
      <AuthenticatedShellAccount />
    </Row>
  );
}
