import { PersonAvatar, type PersonAvatarSize } from "~/ui/domain/person-avatar";

import { useMemberIdentity } from "./member-full-name";

/**
 * Shared member avatar across calendar cells, record pills, activity feeds,
 * the account menu, and settings. Always hashes the member's `ledgerParty`
 * shortcode when linked so the same person keeps one color everywhere.
 */
export function MemberAvatar({
  ledgerPartyId,
  userId,
  email,
  name,
  image,
  size = "default",
  title,
  className,
}: {
  ledgerPartyId?: string | null;
  userId?: string | null;
  email?: string | null;
  name?: string | null;
  image?: string | null;
  size?: PersonAvatarSize;
  title?: string;
  className?: string;
}) {
  const resolved = useMemberIdentity({ ledgerPartyId, userId, email, name });
  return (
    <PersonAvatar
      id={resolved.toneKey}
      name={resolved.name}
      image={image ?? resolved.image}
      size={size}
      title={title}
      className={className}
    />
  );
}
