import { describe, expect, it } from "vitest";

import { alertExcerpt, alertTopic } from "./alerts.ts";

describe("alertTopic", () => {
  it("gives a failure and its recovery the same topic, and another check a different one", () => {
    const failed = alertTopic("Check failed: SHOP API uptime (Heroku) [2026-07-07 13:12:59 BST] https://example.com/checks/123");
    const recovered = alertTopic("Check recovered: SHOP API uptime (Heroku) [2026-07-07 13:40:29 BST]");
    expect(failed).toBe("shop api uptime heroku bst");
    expect(recovered).toBe(failed);
    expect(alertTopic("Check failed: SHOP SITE uptime (Netlify)")).not.toBe(failed);
    expect(alertTopic("12345 <https://example.com|link>")).toBe("");
    expect(alertTopic("Check Passing: Unfulfilled orders (https://example.com/queries/12)")).toBe(
      alertTopic("Check Timed Out: Unfulfilled orders (https://example.com/queries/12)"),
    );
  });
});

describe("alertExcerpt", () => {
  it("flattens whitespace and cuts long text", () => {
    expect(alertExcerpt("a\n\n b   c")).toBe("a b c");
    expect(alertExcerpt("x".repeat(400), 10)).toBe(`${"x".repeat(9)}…`);
  });
});
