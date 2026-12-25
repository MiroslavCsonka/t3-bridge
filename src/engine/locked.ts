const setting = (name: string): string | null => process.env[name]?.trim() || null;

export const locked = (): boolean => process.env.T3_BRIDGE_LOCKED_TEAM !== undefined;
export const lockedTeam = (): string | null => (locked() ? (setting("T3_BRIDGE_LOCKED_TEAM") ?? "") : null);
export const lockedBotUser = (): string | null => setting("T3_BRIDGE_LOCKED_BOT_USER");
export const lockedDirect = (): boolean => locked() && setting("T3_BRIDGE_LOCKED_DIRECT") === "1";
export const lockedReplies = (): boolean => locked() && setting("T3_BRIDGE_LOCKED_REPLIES") === "1";
const channels = (name: string): string[] =>
  locked()
    ? (setting(name) ?? "")
        .split(",")
        .map((channel) => channel.trim())
        .filter((channel) => /^[CG][A-Z0-9]+$/.test(channel))
    : [];
export const lockedWatch = (): string[] => channels("T3_BRIDGE_LOCKED_WATCH");
export const lockedWatchPeople = (): string[] => channels("T3_BRIDGE_LOCKED_WATCH_PEOPLE");
export const lockedWatchReply = (): string | null => (locked() ? setting("T3_BRIDGE_LOCKED_WATCH_REPLY") : null);
export const lockedMentions = (): boolean => locked() && setting("T3_BRIDGE_LOCKED_MENTIONS") === "1";
export const lockedRuntimeMode = (): "approval-required" | "full-access" =>
  setting("T3_BRIDGE_LOCKED_FULL_ACCESS") === "1" ? "full-access" : "approval-required";
export const exportTool = (): string | null => setting("T3_BRIDGE_EXPORT_TOOL");

export function lockedRefusal(bot: { readonly platform: string; readonly conversationMode?: string }): string | null {
  if (!locked()) return null;
  if (!/^T[A-Z0-9]{4,}$/.test(lockedTeam() ?? "")) return "T3_BRIDGE_LOCKED_TEAM is not a Slack team ID";
  if (bot.platform !== "slack") return "locked mode serves Slack bots only";
  if (bot.conversationMode !== "per-thread") return "locked mode needs one T3 thread per conversation";
  return null;
}
