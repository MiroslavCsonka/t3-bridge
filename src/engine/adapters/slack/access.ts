interface SlackUser {
  id?: string;
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  is_app_user?: boolean;
  is_stranger?: boolean;
}

interface SlackChannel {
  id?: string;
  is_member?: boolean;
  is_shared?: boolean;
  is_ext_shared?: boolean;
  is_pending_ext_shared?: boolean;
  is_im?: boolean;
  is_mpim?: boolean;
}

export function fullMember(user: SlackUser | undefined, team: string | null): boolean {
  return (
    !!team &&
    !!user?.id &&
    user.id !== "USLACKBOT" &&
    user.team_id === team &&
    !user.deleted &&
    !user.is_bot &&
    !user.is_restricted &&
    !user.is_ultra_restricted &&
    !user.is_app_user &&
    !user.is_stranger
  );
}

export function internalChannel(channel: SlackChannel | undefined): boolean {
  return (
    !!channel?.id &&
    channel.is_member === true &&
    channel.is_shared === false &&
    !channel.is_im &&
    !channel.is_mpim &&
    !channel.is_ext_shared &&
    !channel.is_pending_ext_shared
  );
}
