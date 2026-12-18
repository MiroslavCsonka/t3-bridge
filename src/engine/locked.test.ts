import { afterEach, expect, test } from "vitest";
import { locked, lockedRefusal, lockedTeam } from "./locked.ts";

const slackPerThread = { platform: "slack", conversationMode: "per-thread" };
afterEach(() => {
  delete process.env.T3_BRIDGE_LOCKED_TEAM;
});

test("is off only when the team setting is absent", () => {
  expect([locked(), lockedTeam(), lockedRefusal(slackPerThread)]).toEqual([false, null, null]);
  expect(lockedRefusal({ platform: "telegram" })).toBeNull();
});

test("an empty or malformed team keeps locked mode on and refuses every bot", () => {
  for (const value of ["", "   ", "my-team", "t0123abcd"]) {
    process.env.T3_BRIDGE_LOCKED_TEAM = value;
    expect(locked()).toBe(true);
    expect(lockedRefusal(slackPerThread)).toMatch(/not a Slack team ID/);
  }
  process.env.T3_BRIDGE_LOCKED_TEAM = "";
  expect(lockedTeam()).toBe("");
});

test("serves only Slack bots with one T3 thread per conversation", () => {
  process.env.T3_BRIDGE_LOCKED_TEAM = " T0LOCKED ";
  expect(lockedTeam()).toBe("T0LOCKED");
  expect(lockedRefusal(slackPerThread)).toBeNull();
  expect(lockedRefusal({ platform: "slack" })).toMatch(/one T3 thread per conversation/);
  expect(lockedRefusal({ platform: "slack", conversationMode: "single" })).toMatch(/one T3 thread/);
  expect(lockedRefusal({ platform: "discord", conversationMode: "per-thread" })).toMatch(/Slack bots only/);
  expect(lockedRefusal({ platform: "telegram", conversationMode: "per-thread" })).toMatch(/Slack bots only/);
});
