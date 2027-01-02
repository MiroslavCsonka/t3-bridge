import { describe, expect, it } from "vitest";

import { toMrkdwn, vttText } from "./format.ts";

describe("toMrkdwn", () => {
  it("converts bold, headings, links and bullets", () => {
    expect(toMrkdwn("# Title\n**bold** and [docs](https://x.dev)\n- item")).toBe(
      "*Title*\n*bold* and <https://x.dev|docs>\n• item",
    );
  });

  it("leaves code blocks alone and escapes angle brackets outside them", () => {
    expect(toMrkdwn("a < b\n```js\nif (a < b) {}\n```")).toBe("a &lt; b\n```\nif (a < b) {}\n```");
  });
});

describe("vttText", () => {
  it("keeps what was said and drops the header, cue numbers, times and speaker dashes", () => {
    const vtt = "\ufeffWEBVTT \n\n1\n00:00:01.028 --> 00:00:06.158\n- Create a ticket for this and\n\n2\n00:00:06.158 --> 00:00:11.880\nthen cancel the orders\r\n\n00:00:11.880 --> 00:00:12.560\none by one.\n\n";
    expect(vttText(vtt)).toBe("Create a ticket for this and then cancel the orders one by one.");
  });

  it("keeps a cue that holds only a number and drops cue names and notes", () => {
    const vtt =
      "WEBVTT\n\nNOTE made by a recogniser\n\n1\n00:00:01.000 --> 00:00:02.000\nThe order number is\n\n2\n00:00:02.000 --> 00:00:03.000\n12345\n\nlast\n00:00:03.000 --> 00:00:04.000 align:start\nPlease cancel it.\n";
    expect(vttText(vtt)).toBe("The order number is 12345 Please cancel it.");
  });

  it("is empty for a transcript without speech", () => {
    expect(vttText("WEBVTT\n\n")).toBe("");
  });
});
