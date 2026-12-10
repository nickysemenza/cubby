import { useMemberToneLookup } from "~/entity/components/member-full-name";
import { QuickActionsMenu } from "~/entity/navigation/quick-actions-menu";
import { Row } from "~/ui/surfaces/row";
import { UserAvatarDropdown } from "~/ui/surfaces/user-avatar-dropdown";

type AuthenticatedShellControlsProps = {
  includeAccount?: boolean;
};

export function AuthenticatedShellAccount() {
  const resolveAvatarId = useMemberToneLookup();
  return <UserAvatarDropdown resolveAvatarId={resolveAvatarId} />;
}

export function AuthenticatedShellControls({
  includeAccount,
}: AuthenticatedShellControlsProps) {
  return (
    <Row align="center" gap="sm" className="ml-auto lg:ml-2">
      <QuickActionsMenu />
      {includeAccount && <AuthenticatedShellAccount />}
    </Row>
  );
}
