import { expect, test } from "vitest";
import { fullMember, internalChannel } from "./access.ts";

test("admits only full, active members of the locked workspace", () => {
  const user = { id: "U1", team_id: "T0LOCKED" };
  expect(fullMember(user, "T0LOCKED")).toBe(true);
  for (const change of [
    { id: "USLACKBOT" },
    { team_id: "T2" },
    { deleted: true },
    { is_restricted: true },
    { is_ultra_restricted: true },
    { is_bot: true },
    { is_app_user: true },
    { is_stranger: true },
  ])
    expect(fullMember({ ...user, ...change }, "T0LOCKED")).toBe(false);
  expect(fullMember(undefined, "T0LOCKED")).toBe(false);
  expect(fullMember(user, null)).toBe(false);
  expect(fullMember({ ...user, team_id: "" }, "")).toBe(false);
});

test("admits only internal channels the bot is a member of", () => {
  const channel = { id: "C1", is_member: true, is_shared: false };
  expect(internalChannel(channel)).toBe(true);
  for (const change of [
    { is_member: false },
    { is_shared: true },
    { is_ext_shared: true },
    { is_pending_ext_shared: true },
    { is_im: true },
    { is_mpim: true },
  ])
    expect(internalChannel({ ...channel, ...change })).toBe(false);
  expect(internalChannel(undefined)).toBe(false);
});
