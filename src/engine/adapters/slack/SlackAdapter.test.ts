import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { exportDirectory } from "./exports.ts";
import { describe, expect, it, vi } from "vitest";

import type { InboundMessage, InboundReaction } from "../../core/types.ts";
import { makeLogger } from "../../log.ts";
import { SlackAdapter, statusStep } from "./SlackAdapter.ts";

interface Call {
  readonly method: string;
  readonly args: Record<string, unknown>;
}

function setup(
  options: {
    threaded?: boolean;
    omitExportIds?: boolean;
    rejectPlans?: boolean;
    rejectMarkdownOnce?: boolean;
    rejectTaskCards?: boolean;
    unsupportedMethods?: string[];
    dataDir?: string;
  } = {},
) {
  const calls: Call[] = [];
  let ts = 0;
  let rejected = false;
  const record = (method: string) => async (args: Record<string, unknown>) => {
    calls.push({ method, args });
    const blocks = (args.blocks ?? []) as Array<{ type: string }>;
    if (options.rejectPlans && blocks.some((block) => block.type === "plan")) {
      throw Object.assign(new Error("invalid_blocks"), { data: { error: "invalid_blocks" } });
    }
    if (options.rejectTaskCards && blocks.some((block) => block.type === "task_card")) {
      throw Object.assign(new Error("invalid_blocks"), { data: { error: "invalid_blocks" } });
    }
    if (
      options.rejectMarkdownOnce &&
      !rejected &&
      blocks.some((block) => block.type === "markdown")
    ) {
      rejected = true;
      throw Object.assign(new Error("invalid_blocks"), { data: { error: "invalid_blocks" } });
    }
    return { ok: true, channel: args.channel, ts: `${++ts}.000` };
  };
  const adapter = new SlackAdapter(
    { botToken: "xoxb-test", appToken: "xapp-test" },
    makeLogger(() => {}),
    "Test",
    options.threaded ?? false,
    options.dataDir ?? null,
  );
  const inbound: InboundMessage[] = [];
  Object.assign(adapter as unknown as Record<string, unknown>, {
    web: {
      filesUploadV2: async (args: Record<string, unknown>) => {
        calls.push({ method: "upload", args });
        return { ok: true, files: options.omitExportIds ? [] : [{ files: [{ id: "F1" }, { id: "F2" }] }] };
      },
      chat: {
        getPermalink: async () => ({ permalink: "https://x.slack.com/archives/C1/p1" }),
        postMessage: record("postMessage"),
        update: record("update"),
        delete: record("delete"),
      },
      users: {
        info: async ({ user }: { user: string }) => ({
          user: { profile: { display_name: user === "U3" ? "Tyler" : "Riza" } },
        }),
        list: async () => ({
          members: [
            { id: "U1", name: "riza", real_name: "Riza", profile: { display_name: "Riza" } },
            { id: "U3", name: "tyler", real_name: "Tyler Channell", profile: { display_name: "" } },
            { id: "U4", name: "sam.a", real_name: "Sam Adams", profile: { display_name: "" } },
            { id: "U5", name: "sam.b", real_name: "Sam Brown", profile: { display_name: "" } },
          ],
        }),
      },
      reactions: { add: record("reactions.add"), remove: record("reactions.remove") },
      apiCall: async (method: string, args: Record<string, unknown>) => {
        calls.push({ method, args });
        if (options.unsupportedMethods?.includes(method)) {
          throw Object.assign(new Error(method), { data: { error: "feature_disabled" } });
        }
        if (method === "canvases.create") return { ok: true, canvas_id: "F123" };
        if (method === "chat.startStream")
          return { ok: true, channel: args.channel, ts: `${++ts}.000` };
        return { ok: true };
      },
      files: {
        info: async ({ file }: { file: string }) =>
          file === "F123"
            ? { file: { permalink: "https://x.slack.com/docs/T1/F123" } }
            : { file: { id: file, name: "Screenshot.png", mimetype: "image/png", size: 42, url_private_download: `https://files.slack.com/${file}` } },
      },
      conversations: {
        open: async () => ({ channel: { id: "D9" } }),
        info: async () => ({ channel: { user: "U1" } }),
        replies: async ({ ts }: { ts: string }) => ts === "123.45" ? {
          messages: [{ thread_ts: ts, files: [{ id: "F1" }, { id: "F2" }] }],
        } : ({
          messages: [
            {
              ts: "100.000",
              bot_profile: { name: "WPKeeper" },
              text: "",
              attachments: [
                {
                  title: "example.com: backup failed",
                  title_link: "https://example.com",
                  text: "The panel stopped 4 times during this backup.",
                  fallback: "backup failed",
                },
              ],
            },
            { ts: "100.500", user: "U2", text: "Seen this before?" },
            { ts: "101.000", user: "U1", text: "<@UBOT> Is this on our end?" },
          ],
        }),
      },
      views: { open: record("views.open") },
    },
    botUserId: "UBOT",
    handlers: {
      onMessage: async (message: InboundMessage) => void inbound.push(message),
      onAction: async () => {},
      onStatus: () => {},
    },
  });
  const onInteractive = (body: Record<string, unknown>) =>
    (
      adapter as unknown as {
        onInteractive: (body: unknown, ack: () => Promise<void>) => Promise<void>;
      }
    ).onInteractive(body, async () => {});
  const onMessage = (event: Record<string, unknown>) =>
    (adapter as unknown as { onMessage: (event: unknown) => Promise<void> }).onMessage(event);
  return { adapter, calls, inbound, onMessage, onInteractive };
}

const dm = { id: "D1", label: "Direct message" };

describe("SlackAdapter.upsert", () => {
  it("splits a long reply into follow-up messages once it is complete", async () => {
    // Without canvases (e.g. a free workspace) a long reply is split across messages.
    const { adapter, calls } = setup({ unsupportedMethods: ["canvases.create"] });
    const markdown = Array.from(
      { length: 30 },
      (_, index) => `Paragraph ${index} ${"x".repeat(900)}`,
    ).join("\n\n");
    const ref = await adapter.upsert(
      dm,
      { kind: "assistant", markdown, streaming: false, images: [] },
      null,
    );
    const posts = calls.filter((call) => call.method === "postMessage");
    expect(posts.length).toBe(3);
    expect(ref.more?.split(",")).toHaveLength(2);
  });

  it("only shows the first chunk while streaming, then edits in place", async () => {
    const { adapter, calls } = setup();
    const ref = await adapter.upsert(
      dm,
      { kind: "assistant", markdown: "Hel", streaming: true, images: [] },
      null,
    );
    await adapter.upsert(
      dm,
      { kind: "assistant", markdown: "Hello there", streaming: false, images: [] },
      ref,
    );
    expect(calls.map((call) => call.method)).toEqual(["postMessage", "update"]);
    expect(calls[1]!.args.ts).toBe(ref.ts);
  });

  it("falls back to mrkdwn sections when Slack rejects markdown blocks", async () => {
    const { adapter, calls } = setup({ rejectMarkdownOnce: true });
    await adapter.upsert(
      dm,
      { kind: "assistant", markdown: "**Done**", streaming: false, images: [] },
      null,
    );
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args.blocks).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "*Done*" } },
    ]);
  });

  const running = {
    kind: "subagent" as const,
    id: "node-1",
    title: "Fix login",
    model: "opus",
    status: "running" as const,
    progress: null,
    result: null,
  };

  it("shows subagents as native task cards with a short result on the card", async () => {
    const { adapter, calls } = setup();
    const ref = await adapter.upsert(dm, running, null);
    await adapter.upsert(dm, { ...running, status: "completed", result: "Fixed it." }, ref);
    const [posted, updated] = calls;
    expect((posted!.args.blocks as Array<Record<string, unknown>>)[0]).toMatchObject({
      type: "task_card",
      task_id: "node-1",
      status: "in_progress",
    });
    expect((updated!.args.blocks as Array<Record<string, unknown>>)[0]).toMatchObject({
      status: "complete",
    });
    expect(calls.filter((call) => call.args.thread_ts === ref.ts)).toHaveLength(0);
  });

  it("never repeats a long result under its card; the orchestrator summarizes it", async () => {
    const { adapter, calls } = setup();
    const ref = await adapter.upsert(dm, running, null);
    const done = { ...running, status: "completed" as const, result: "x".repeat(2000) };
    const after = await adapter.upsert(dm, done, ref);
    await adapter.upsert(dm, done, after);
    expect(
      calls.filter((call) => call.method === "postMessage" && call.args.thread_ts === ref.ts),
    ).toHaveLength(0);
  });

  it("falls back to plain cards when the workspace rejects task cards", async () => {
    const { adapter, calls } = setup({ rejectTaskCards: true });
    const ref = await adapter.upsert(dm, running, null);
    await adapter.upsert(dm, { ...running, status: "completed", result: "Fixed it." }, ref);
    const accepted = calls.filter(
      (call) =>
        !(call.args.blocks as Array<{ type: string }> | undefined)?.some(
          (block) => block.type === "task_card",
        ),
    );
    expect(accepted.map((call) => call.method)).toEqual(["postMessage", "update"]);
  });
});

describe("SlackAdapter run status", () => {
  it("marks a run with eyes and Slack's working indicator, then a check mark", async () => {
    const { adapter, calls } = setup();
    const message = { channel: "D1", ts: "7.1" };
    await adapter.setRunStatus(message, "running", null);
    await adapter.setRunStatus(message, "completed", "running");
    expect(calls.map((call) => `${call.method}:${call.args.name ?? call.args.status}`)).toEqual([
      "reactions.add:eyes",
      "agents.sessions.setStatus:processing",
      "reactions.remove:eyes",
      "reactions.add:white_check_mark",
      "agents.sessions.setStatus:active",
    ]);
  });

  it("leaves the thread idle when a slow running update lands after the run completed", async () => {
    const { adapter, calls } = setup();
    const web = (adapter as unknown as { web: { reactions: { add: (args: Record<string, unknown>) => Promise<unknown> } } }).web;
    const add = web.reactions.add;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    web.reactions.add = async (args) => {
      if (args.name === "eyes") await gate;
      return add(args);
    };
    const message = { channel: "C1", ts: "7.2" };
    const slow = adapter.setRunStatus(message, "running", null, "7.1");
    await adapter.setRunStatus(message, "completed", "running", "7.1");
    release();
    await slow;
    const statuses = calls.filter((call) => call.method === "agents.sessions.setStatus").map((call) => call.args.status);
    expect(statuses.at(-1)).toBe("active");
    expect(statuses).not.toContain("processing");
  });

  it("keeps the thread working while another request in it is still running", async () => {
    const { adapter, calls } = setup();
    await adapter.setRunStatus({ channel: "C1", ts: "8.1" }, "running", null, "8.1");
    await adapter.setRunStatus({ channel: "C1", ts: "8.2" }, "running", null, "8.1");
    await adapter.setRunStatus({ channel: "C1", ts: "8.1" }, "completed", "running", "8.1");
    const last = () => calls.filter((call) => call.method === "agents.sessions.setStatus").at(-1)?.args.status;
    expect(last()).toBe("processing");
    await adapter.setRunStatus({ channel: "C1", ts: "8.2" }, "completed", "running", "8.1");
    expect(last()).toBe("active");
  });

  it("stops refreshing the older working status once the run is over, even after two simultaneous updates", async () => {
    vi.useFakeTimers();
    try {
      const { adapter, calls } = setup({ unsupportedMethods: ["agents.sessions.setStatus"] });
      const message = { channel: "C1", ts: "9.2" };
      await Promise.all([
        adapter.setRunStatus(message, "running", null, "9.1"),
        adapter.setRunStatus(message, "running", null, "9.1"),
      ]);
      await vi.advanceTimersByTimeAsync(200_000);
      const working = () => calls.filter((call) => call.method === "assistant.threads.setStatus" && call.args.status !== "");
      expect(working().length).toBeGreaterThan(2);
      await adapter.setRunStatus(message, "completed", "running", "9.1");
      const before = working().length;
      expect(calls.filter((call) => call.method === "assistant.threads.setStatus").at(-1)?.args.status).toBe("");
      await vi.advanceTimersByTimeAsync(600_000);
      expect(working().length).toBe(before);
      await adapter.setRunStatus(message, "running", "completed", "9.1");
      await vi.advanceTimersByTimeAsync(59 * 60_000);
      const late = working().length;
      expect(late).toBeGreaterThan(before + 30);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(working().length).toBeLessThanOrEqual(late + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the current step in the status line and forgets it when the run ends", async () => {
    const { adapter, calls } = setup({ unsupportedMethods: ["agents.sessions.setStatus"] });
    const message = { channel: "C1", ts: "9.2" };
    const shown = () =>
      calls.filter((call) => call.method === "assistant.threads.setStatus").map((call) => call.args.status);
    await adapter.setRunStatus(message, "running", null, "9.1");
    await adapter.setStep(message, "Running the full tests. Then I push.", "9.1");
    expect(calls.at(-1)?.args.loading_messages).toEqual(["is running the full tests…"]);
    await adapter.setStep(message, "The tests pass.", "9.1");
    await adapter.setRunStatus(message, "completed", "running", "9.1");
    await adapter.setRunStatus({ channel: "C1", ts: "9.3" }, "running", null, "9.1");
    expect(shown()).toEqual(["is working…", "is running the full tests…", "is working…", "", "is working…"]);
    await adapter.stop();
  });

  it("keeps the steps of two threads apart, starts the next request clean and clears both lines on a stop", async () => {
    const { adapter, calls } = setup({ unsupportedMethods: ["agents.sessions.setStatus"] });
    const lines = () => {
      const now: Record<string, unknown> = {};
      for (const { method, args } of calls)
        if (method === "assistant.threads.setStatus") now[String(args.thread_ts)] = args.status;
      return now;
    };
    const first = { channel: "C1", ts: "1.2" };
    const second = { channel: "C1", ts: "2.2" };
    await adapter.setRunStatus(first, "running", null, "1.1");
    await adapter.setRunStatus(second, "running", null, "2.1");
    await adapter.setStep(first, "Reading the PR.", "1.1");
    await adapter.setStep(second, "Counting the orders.", "2.1");
    await adapter.setStep({ channel: "C1", ts: "3.2" }, "Cleaning up.", "3.1");
    expect(lines()).toEqual({ "1.1": "is reading the PR…", "2.1": "is counting the orders…" });
    await adapter.setRunStatus(first, "failed", "running", "1.1");
    expect(lines()).toEqual({ "1.1": "", "2.1": "is counting the orders…" });
    await adapter.setRunStatus({ channel: "C1", ts: "2.3" }, "running", null, "2.1");
    await adapter.setRunStatus(second, "completed", "running", "2.1");
    expect(lines()).toEqual({ "1.1": "", "2.1": "is working…" });
    await adapter.stop();
    expect(lines()).toEqual({ "1.1": "", "2.1": "" });
  });

  it("turns a note into a status line of at most 50 characters", () => {
    expect(statusStep("I'm fixing **the Sentry hook**:")).toBe("is fixing the Sentry hook…");
    expect(statusStep("Reading [PR 3744](https://x.test/1), then the logs")).toBe("is reading PR 3744, then the logs…");
    expect(statusStep("I've read both specs; now waiting for the pause.")).toBe("is waiting for the pause…");
    expect(statusStep("The specs are read, and now I'm counting ids.")).toBe("is counting ids…");
    for (const note of ["The tests pass.", "Nothing is missing.", "According to the spec, all is fine."])
      expect(statusStep(note)).toBeNull();
    const long = statusStep("Checking every order of the last three weeks against the warehouse")!;
    expect(long.length).toBeLessThanOrEqual(50);
    expect(long).toBe("is checking every order of the last three weeks…");
  });

  it("shows the status line on an untagged reply once the agent has spent a while on it, never on an alert", async () => {
    vi.useFakeTimers();
    try {
      const { adapter, calls } = setup();
      const quiet = (adapter as unknown as { quietRequests: Map<string, string> }).quietRequests;
      const run = async (ts: string, kind: string, ms: number) => {
        quiet.set(`C1:${ts}`, kind);
        calls.length = 0;
        await adapter.setRunStatus({ channel: "C1", ts }, "running", null, "9.1");
        await vi.advanceTimersByTimeAsync(ms);
        await adapter.setRunStatus({ channel: "C1", ts }, "completed", "running", "9.1");
        await vi.advanceTimersByTimeAsync(60_000);
        return calls.map((call) => call.args.status);
      };
      expect(await run("9.2", "reply", 5_000)).toEqual([]);
      expect(await run("9.3", "reply", 20_000)).toEqual(["processing", "active"]);
      expect(await run("9.4", "alert", 20_000)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the assistant thread status, then gives up quietly", async () => {
    const legacy = setup({ unsupportedMethods: ["agents.sessions.setStatus"] });
    await legacy.adapter.setRunStatus({ channel: "D1", ts: "1" }, "running", null);
    expect(legacy.calls.at(-1)).toMatchObject({
      method: "assistant.threads.setStatus",
      args: { status: "is working…" },
    });
    await legacy.adapter.stop();

    const none = setup({
      unsupportedMethods: ["agents.sessions.setStatus", "assistant.threads.setStatus"],
    });
    await none.adapter.setRunStatus({ channel: "D1", ts: "1" }, "running", null);
    await none.adapter.setRunStatus({ channel: "D1", ts: "1" }, "completed", "running");
    expect(none.calls.filter((call) => call.method.includes("setStatus"))).toHaveLength(2);
  });
});

describe("SlackAdapter inbound messages", () => {
  it("strips the bot mention, decodes Slack escapes and ignores redeliveries", async () => {
    const { inbound, onMessage } = setup();
    const event = {
      type: "message",
      channel: "C1",
      channel_type: "channel",
      user: "U1",
      ts: "5.1",
      text: "<@UBOT> fix a &lt; b",
    };
    await onMessage(event);
    await onMessage(event);
    expect(inbound).toHaveLength(1);
    expect(inbound[0]).toMatchObject({
      text: "fix a < b",
      mentionsBot: true,
      isDirect: false,
      userName: "Riza",
    });
  });

  it("ignores bots, edits and its own messages", async () => {
    const { inbound, onMessage } = setup();
    await onMessage({ type: "message", channel: "D1", user: "UBOT", ts: "1" });
    await onMessage({ type: "message", channel: "D1", user: "U1", bot_id: "B1", ts: "2" });
    await onMessage({
      type: "message",
      channel: "D1",
      user: "U1",
      subtype: "message_changed",
      ts: "3",
    });
    expect(inbound).toHaveLength(0);
  });

  it("marks thread replies so they can answer a question", async () => {
    const { inbound, onMessage } = setup();
    await onMessage({
      type: "message",
      channel: "D1",
      channel_type: "im",
      user: "U1",
      ts: "9.2",
      thread_ts: "9.1",
      text: "blue",
    });
    expect(inbound[0]?.replyTo).toEqual({ channel: "D1", ts: "9.1" });
  });
});

describe("SlackAdapter canvases", () => {
  const longReport = `# GitHub check\n\nShort answer: 36 open PRs.\n\n${"| a | b |\n|---|---|\n".repeat(400)}`;

  it("moves a long finished reply into a canvas and posts a preview with its link", async () => {
    const { adapter, calls } = setup();
    const ref = await adapter.upsert(
      dm,
      { kind: "assistant", markdown: longReport, streaming: false, images: [] },
      null,
    );
    expect(ref.canvas).toBe("F123");
    const created = calls.find((call) => call.method === "canvases.create");
    expect(created?.args.title).toBe("GitHub check");
    const posts = calls.filter((call) => call.method === "postMessage");
    expect(posts).toHaveLength(1);
    const text = JSON.stringify(posts[0]!.args.blocks);
    expect(text).toContain("Short answer: 36 open PRs.");
    expect(text).toContain("https://x.slack.com/docs/T1/F123");
    expect(text).not.toContain("| a | b |");
  });

  it("keeps long replies in chat when the workspace has no canvases", async () => {
    const { adapter, calls } = setup({ unsupportedMethods: ["canvases.create"] });
    await adapter.upsert(
      dm,
      { kind: "assistant", markdown: longReport, streaming: false, images: [] },
      null,
    );
    expect(calls.filter((call) => call.method === "postMessage").length).toBeGreaterThan(0);
  });
});

describe("SlackAdapter Send to shortcut", () => {
  it("confirms in a modal, then sends the quoted message with a note from a new DM message", async () => {
    const { calls, inbound, onInteractive } = setup();
    await onInteractive({
      type: "message_action",
      callback_id: "t3_forward",
      trigger_id: "trig",
      user: { id: "U1" },
      channel: { id: "C1" },
      message: { ts: "3.3", user: "U7", text: "The checkout page is broken &amp; slow" },
    });
    const modal = calls.find((call) => call.method === "views.open");
    const id = (modal?.args.view as { private_metadata: string }).private_metadata;
    await onInteractive({
      type: "view_submission",
      user: { id: "U1" },
      view: {
        callback_id: "t3:forward_view",
        private_metadata: id,
        state: { values: { note: { text: { value: "Find the bug" } } } },
      },
    });
    expect(inbound).toHaveLength(1);
    expect(inbound[0]).toMatchObject({ isDirect: true, userId: "U1", conversation: { id: "D9" } });
    expect(inbound[0]!.text).toContain("Find the bug");
    expect(inbound[0]!.text).toContain("> The checkout page is broken & slow");
    expect(inbound[0]!.text).toContain("https://x.slack.com/archives/C1/p1");
  });
});

describe("SlackAdapter agent layout", () => {
  const thread = { id: "D1", label: "Direct message", threadTs: "100.1" };

  it("streams a reply into the request's thread, appending only new text", async () => {
    const { adapter, calls } = setup({ threaded: true });
    const ref = await adapter.upsert(
      thread,
      { kind: "assistant", markdown: "Hel", streaming: true, images: [] },
      null,
    );
    await adapter.upsert(
      thread,
      { kind: "assistant", markdown: "Hello wor", streaming: true, images: [] },
      ref,
    );
    const done = await adapter.upsert(
      thread,
      { kind: "assistant", markdown: "Hello world.", streaming: false, images: [] },
      ref,
    );
    expect(calls.map((call) => call.method)).toEqual([
      "chat.startStream",
      "chat.appendStream",
      "chat.appendStream",
      "chat.stopStream",
    ]);
    expect(calls[0]!.args).toMatchObject({ thread_ts: "100.1", markdown_text: "Hel" });
    expect(calls[1]!.args.markdown_text).toBe("lo wor");
    expect(calls[2]!.args.markdown_text).toBe("ld.");
    expect(done.stream).toBe("done");
  });

  it("posts cards and other replies inside the thread", async () => {
    const { adapter, calls } = setup({ threaded: true });
    await adapter.upsert(
      thread,
      {
        kind: "subagent",
        id: "n1",
        title: "Fix",
        model: null,
        status: "running",
        progress: null,
        result: null,
      },
      null,
    );
    expect(calls[0]).toMatchObject({ method: "postMessage", args: { thread_ts: "100.1" } });
  });

  it("falls back to a normal message when streaming is refused", async () => {
    const { adapter, calls } = setup({ threaded: true, unsupportedMethods: ["chat.startStream"] });
    await adapter.upsert(
      thread,
      { kind: "assistant", markdown: "Hi", streaming: true, images: [] },
      null,
    );
    expect(calls.map((call) => call.method)).toEqual(["chat.startStream", "postMessage"]);
    expect(calls[1]!.args.thread_ts).toBe("100.1");
  });

  it("sets the working status on the request's thread, not the follow-up message", async () => {
    const { adapter, calls } = setup({ threaded: true });
    await adapter.setRunStatus({ channel: "D1", ts: "100.5" }, "running", null, "100.1");
    expect(calls.find((call) => call.method === "agents.sessions.setStatus")?.args.thread_ts).toBe(
      "100.1",
    );
  });
});

describe("SlackAdapter subagent plans", () => {
  const task = (id: string, status: "running" | "completed") => ({
    id,
    title: `Task ${id}`,
    model: "opus",
    status,
    progress: null,
    result: null,
  });

  it("shows a request's subagents together as one plan", async () => {
    const { adapter, calls } = setup({ threaded: true });
    await adapter.upsert(
      { id: "D1", label: "", threadTs: "1.1" },
      { kind: "subagents", tasks: [task("a", "completed"), task("b", "running")] },
      null,
    );
    const plan = (calls[0]!.args.blocks as Array<Record<string, unknown>>)[0]!;
    expect(plan).toMatchObject({ type: "plan", title: "Subagents · 1/2 done" });
    expect((plan.tasks as unknown[]).length).toBe(2);
  });

  it("falls back to task cards, and remembers it, when plans are refused", async () => {
    const { adapter, calls } = setup({ threaded: true, rejectPlans: true });
    const post = {
      kind: "subagents" as const,
      tasks: [task("a", "running"), task("b", "running")],
    };
    const ref = await adapter.upsert({ id: "D1", label: "", threadTs: "1.1" }, post, null);
    await adapter.upsert(
      { id: "D1", label: "", threadTs: "1.1" },
      { ...post, tasks: [task("a", "completed"), task("b", "running")] },
      ref,
    );
    const types = calls.map((call) => (call.args.blocks as Array<{ type: string }>)[0]!.type);
    expect(types).toEqual(["plan", "task_card", "task_card"]);
  });
});

describe("SlackAdapter forwarded messages", () => {
  it("passes on a forwarded message's text and its files, looking up missing download links", async () => {
    const { inbound, onMessage } = setup();
    await onMessage({
      type: "message",
      channel: "C1",
      channel_type: "channel",
      user: "U1",
      ts: "9.9",
      text: "<@UBOT> can you repro this?",
      attachments: [
        {
          is_share: true,
          author_name: "Tyler",
          from_url: "https://x.slack.com/archives/D1/p1",
          text: "Incremental backups are no longer working &amp; it runs full ones",
          files: [{ id: "F777", name: "Screenshot.png" }],
        },
      ],
    });
    const message = inbound[0]!;
    expect(message.text).toContain("can you repro this?");
    expect(message.text).toContain("Forwarded message from Tyler (https://x.slack.com/archives/D1/p1), with 1 file attached:");
    expect(message.text).toContain("> Incremental backups are no longer working & it runs full ones");
    expect(message.files).toHaveLength(1);
    expect(message.files[0]).toMatchObject({ name: "Screenshot.png", mimeType: "image/png" });
  });
});

describe("SlackAdapter voice and video clips", () => {
  const clip = (transcription?: object, more: object = {}) => ({
    id: "F900",
    name: "Audio Clip.m4a",
    mimetype: "audio/mp4",
    size: 1200,
    subtype: "slack_audio",
    url_private_download: "https://files.slack.com/F900",
    ...(transcription ? { transcription } : {}),
    ...more,
  });
  const voiceMessage = (file: object) => ({
    type: "message",
    subtype: "file_share",
    channel: "D1",
    channel_type: "im",
    user: "U1",
    ts: "12.1",
    text: "",
    files: [file],
  });
  const answers = (adapter: SlackAdapter, replies: object[]) => {
    let asked = 0;
    Object.assign(adapter as unknown as Record<string, unknown>, { transcriptPollMs: 1, transcriptWaitMs: 40 });
    (adapter as unknown as { web: { files: { info: unknown } } }).web.files.info = async () => ({
      file: replies[Math.min(asked++, replies.length - 1)],
    });
    return () => asked;
  };

  it("passes on what Slack heard in a voice clip", async () => {
    const { adapter, inbound, onMessage } = setup();
    answers(adapter, []);
    await onMessage(
      voiceMessage(clip({ status: "complete", preview: { content: "Cancel the second order. ", has_more: false } })),
    );
    expect(inbound[0]!.files).toHaveLength(1);
    expect(inbound[0]!.files[0]).toMatchObject({ name: "Audio Clip.m4a", transcript: "Cancel the second order." });
  });

  it("waits for a transcript Slack is still writing", async () => {
    const { adapter, inbound, onMessage } = setup();
    const asked = answers(adapter, [
      clip({ status: "processing" }),
      clip({ status: "complete", preview: { content: "Ship it on Monday", has_more: false } }),
    ]);
    await onMessage(voiceMessage(clip()));
    expect(asked()).toBe(2);
    expect(inbound[0]!.files[0]!.transcript).toBe("Ship it on Monday");
  });

  it("reads the whole transcript when the preview is cut short", async () => {
    const { adapter, inbound, onMessage } = setup();
    answers(adapter, []);
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(url);
      return new Response("\ufeffWEBVTT \n\n00:00:01.000 --> 00:00:04.000\n- First part of it and\n\n00:00:04.000 --> 00:00:06.000\nthe rest.\n\n");
    });
    try {
      await onMessage(
        voiceMessage(
          clip(
            { status: "complete", preview: { content: "First part of", has_more: true } },
            { vtt: "https://files.slack.com/files-tmb/F900/file.vtt" },
          ),
        ),
      );
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetched).toEqual(["https://files.slack.com/files-tmb/F900/file.vtt"]);
    expect(inbound[0]!.files[0]!.transcript).toBe("First part of it and the rest.");
  });

  it("passes the clip on without a transcript when Slack never writes one", async () => {
    const { adapter, inbound, onMessage } = setup();
    answers(adapter, [clip({ status: "processing" })]);
    await onMessage(voiceMessage(clip()));
    expect(inbound[0]!.files).toHaveLength(1);
    expect(inbound[0]!.files[0]!.transcript).toBeUndefined();
  });

  it("does not wait for a file that is not a clip", async () => {
    const { adapter, inbound, onMessage } = setup();
    const asked = answers(adapter, []);
    await onMessage(
      voiceMessage({ id: "F901", name: "notes.pdf", mimetype: "application/pdf", size: 9, url_private_download: "https://files.slack.com/F901" }),
    );
    expect(asked()).toBe(0);
    expect(inbound[0]!.files[0]!.transcript).toBeUndefined();
  });
});

describe("SlackAdapter thread context", () => {
  it("offers the thread before a mention, alerts in attachments included", async () => {
    const { inbound, onMessage } = setup();
    await onMessage({
      type: "message",
      channel: "C1",
      channel_type: "channel",
      user: "U1",
      text: "<@UBOT> Is this on our end?",
      ts: "101.000",
      thread_ts: "100.000",
    });
    expect(inbound[0]!.replyTo).toEqual({ channel: "C1", ts: "100.000" });
    const earlier = await inbound[0]!.earlier!();
    expect(earlier.map((message) => [message.author, message.text])).toEqual([
      [
        "WPKeeper",
        "example.com: backup failed (https://example.com)\nThe panel stopped 4 times during this backup.",
      ],
      ["Riza", "Seen this before?"],
    ]);
  });

  it("offers nothing for a message that is not in a thread", async () => {
    const { inbound, onMessage } = setup();
    await onMessage({ type: "message", channel: "C1", channel_type: "channel", user: "U1", text: "hi", ts: "5.000" });
    expect(inbound[0]!.earlier).toBeUndefined();
  });

  it("names the people a message mentions, keeping their ids", async () => {
    const { inbound, onMessage } = setup();
    await onMessage({
      type: "message",
      channel: "C1",
      channel_type: "channel",
      user: "U1",
      ts: "6.1",
      text: "<@UBOT> tag <@U3> and see if he likes it",
    });
    expect(inbound[0]!.text).toBe("tag @Tyler (<@U3>) and see if he likes it");
  });

  it("turns the agent's @Name into a Slack mention, leaving shared names and code alone", async () => {
    const { adapter, calls } = setup();
    await adapter.upsert(
      dm,
      {
        kind: "assistant",
        markdown: "@tyler channell, @Riza and @Sam: see `@Tyler` and mail me@Tyler.dev",
        streaming: false,
        images: [],
      },
      null,
    );
    const blocks = calls[0]!.args.blocks as Array<{ text: string }>;
    expect(blocks[0]!.text).toBe("<@U3>, <@U1> and @Sam: see `@Tyler` and mail me@Tyler.dev");
  });

  it("streams a name only once it is complete", async () => {
    const { adapter, calls } = setup({ threaded: true });
    const thread = { id: "D1", label: "Direct message", threadTs: "100.1" };
    const ref = await adapter.upsert(
      thread,
      { kind: "assistant", markdown: "Hi @", streaming: true, images: [] },
      null,
    );
    await adapter.upsert(
      thread,
      { kind: "assistant", markdown: "Hi @Ty", streaming: true, images: [] },
      ref,
    );
    await adapter.upsert(
      thread,
      { kind: "assistant", markdown: "Hi @Tyler Channell, the three page designs are ready", streaming: true, images: [] },
      ref,
    );
    await adapter.upsert(
      thread,
      { kind: "assistant", markdown: "Hi @Tyler Channell, the three page designs are ready.", streaming: false, images: [] },
      ref,
    );
    const streamed = calls
      .filter((call) => call.method === "chat.startStream" || call.method === "chat.appendStream")
      .map((call) => call.args.markdown_text);
    expect(streamed).toEqual(["Hi ", "<@U3>, the three page designs are ready", "."]);
    expect(calls.map((call) => call.method)).not.toContain("update");
  });

  it("writes mentions in a canvas the way canvases take them", async () => {
    const { adapter, calls } = setup();
    await adapter.upsert(
      dm,
      { kind: "assistant", markdown: `@Tyler ${"x".repeat(5000)}`, streaming: false, images: [] },
      null,
    );
    const created = calls.find((call) => call.method === "canvases.create")!;
    expect(
      (created.args.document_content as { markdown: string }).markdown.startsWith("![](@U3) x"),
    ).toBe(true);
  });
});

describe("SlackAdapter.announceTarget", () => {
  const withChannels = (adapter: SlackAdapter, channels: Record<string, { is_member: boolean } | null>) => {
    const web = (adapter as unknown as { web: Record<string, unknown> }).web;
    web.conversations = {
      info: async ({ channel }: { channel: string }) => {
        const found = channels[channel];
        if (found === null || found === undefined)
          throw Object.assign(new Error("channel_not_found"), { data: { error: "channel_not_found" } });
        return { channel: found };
      },
    };
    web.auth = { test: async () => ({ team_id: "T1" }) };
  };

  it("returns the channel as a conversation for the bot's owner when the bot is a member", async () => {
    const { adapter } = setup({ threaded: true });
    withChannels(adapter, { C9: { is_member: true } });
    expect(await adapter.announceTarget("C9", "U1")).toEqual({
      id: "C9",
      label: "<#C9>",
      meta: { user: "U1", team: "T1" },
    });
  });

  it("asks for an invite when the bot is not in the channel or cannot see it", async () => {
    const { adapter } = setup();
    withChannels(adapter, { C9: { is_member: false }, C10: null });
    await expect(adapter.announceTarget("C9", "U1")).rejects.toThrow(/not a member of channel C9.*\/invite @Test/);
    await expect(adapter.announceTarget("C10", "U1")).rejects.toThrow(/not a member of channel C10/);
  });

  it("links to a posted message", async () => {
    const { adapter } = setup();
    expect(await adapter.permalink({ channel: "C1", ts: "1.000" })).toBe("https://x.slack.com/archives/C1/p1");
  });
});

describe("SlackAdapter feedback reactions", () => {
  function withReactions() {
    const harness = setup();
    const reactions: InboundReaction[] = [];
    const lookups: Array<{ method: string; args: Record<string, unknown> }> = [];
    const internals = harness.adapter as unknown as {
      handlers: Record<string, unknown>;
      web: Record<string, unknown>;
      onReaction: (event: unknown, change: "added" | "removed") => void;
    };
    internals.handlers = {
      ...internals.handlers,
      onReaction: async (reaction: InboundReaction) => void reactions.push(reaction),
    };
    internals.web = {
      ...internals.web,
      chat: {
        getPermalink: async ({ message_ts }: { message_ts: string }) => ({
          permalink:
            message_ts === "300.1"
              ? "https://x.slack.com/archives/C9/p3001"
              : `https://x.slack.com/archives/C9/p${message_ts.replace(".", "")}?thread_ts=300.1&cid=C9`,
        }),
      },
      conversations: {
        history: async (args: Record<string, unknown>) => {
          lookups.push({ method: "history", args });
          return { messages: [{ ts: args.latest, text: "Deploy finished" }] };
        },
        replies: async (args: Record<string, unknown>) => {
          lookups.push({ method: "replies", args });
          return { messages: [{ ts: args.latest, text: "Disk is 91% full" }] };
        },
      },
    };
    const react = (event: Record<string, unknown>, change: "added" | "removed" = "added") =>
      internals.onReaction(
        {
          user: "U1",
          reaction: "+1",
          item_user: "UBOT",
          event_ts: "400.1",
          item: { type: "message", channel: "C9", ts: "300.2" },
          ...event,
        },
        change,
      );
    return { reactions, lookups, react };
  }

  it("passes on thumbs added to and removed from the bot's messages, with the reply's thread", async () => {
    const { reactions, lookups, react } = withReactions();
    react({ reaction: "thumbsup::skin-tone-4" });
    react({ reaction: "thumbsup::skin-tone-4", event_ts: "400.2" }, "removed");
    await new Promise((resolve) => setImmediate(resolve));

    expect(reactions.map(({ details: _, at: __, ...rest }) => rest)).toEqual([
      { channel: "C9", messageTs: "300.2", reaction: "thumbsup::skin-tone-4", userId: "U1", change: "added" },
      { channel: "C9", messageTs: "300.2", reaction: "thumbsup::skin-tone-4", userId: "U1", change: "removed" },
    ]);
    expect(await reactions[0]!.details()).toEqual({
      threadTs: "300.1",
      permalink: "https://x.slack.com/archives/C9/p3002?thread_ts=300.1&cid=C9",
      text: "Disk is 91% full",
      userName: "Riza",
    });
    expect(lookups[0]).toEqual({
      method: "replies",
      args: { channel: "C9", ts: "300.1", oldest: "300.2", latest: "300.2", inclusive: true, limit: 1 },
    });
  });

  it("reads a top-level message from the channel history", async () => {
    const { reactions, react } = withReactions();
    react({ reaction: "-1", item: { type: "message", channel: "C9", ts: "300.1" } });
    await new Promise((resolve) => setImmediate(resolve));

    expect(await reactions[0]!.details()).toEqual({
      threadTs: null,
      permalink: "https://x.slack.com/archives/C9/p3001",
      text: "Deploy finished",
      userName: "Riza",
    });
  });

  it("passes on any emoji but ignores the bot's own reactions, other authors' messages, files and stop signs", async () => {
    const { reactions, react } = withReactions();
    react({ user: "UBOT" });
    react({ item_user: "U2" });
    react({ item: { type: "file", channel: "C9", ts: "300.2" } });
    react({ reaction: "octagonal_sign" });
    react({ reaction: "eyes" });
    react({ reaction: "party_parrot", event_ts: "400.3" });
    await new Promise((resolve) => setImmediate(resolve));

    expect(reactions.map((reaction) => reaction.reaction)).toEqual(["eyes", "party_parrot"]);
  });

  it("passes on a redelivered event only once", async () => {
    const { reactions, react } = withReactions();
    react({});
    react({});
    await new Promise((resolve) => setImmediate(resolve));

    expect(reactions).toHaveLength(1);
  });
});

describe("Slack thread exports", () => {
  const thread = { id: "C1", label: "demo", threadTs: "123.45" };
  const post = (markdown: string, streaming = false) =>
    ({ kind: "assistant", markdown, streaming, images: [] } as const);

  async function fixture() {
    const root = await mkdtemp((await realpath(tmpdir())) + "/bridge-");
    vi.stubEnv("T3_SLACK_EXPORT_DIR", root);
    const dir = exportDirectory(thread)!;
    await mkdir(dir, { recursive: true });
    return { dir, root, cleanup: async () => {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }};
  }

  it("uploads a PNG the agent saved in the thread folder and no image from anywhere else", async ({ onTestFinished }) => {
    const { root, dir, cleanup } = await fixture();
    onTestFinished(cleanup);
    vi.stubEnv("T3_BRIDGE_LOCKED_TEAM", "T1");
    const { adapter, calls } = setup({ threaded: true });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    await writeFile(`${dir}/chart.png`, png);
    await writeFile(`${root}/elsewhere.png`, png);
    const image = (path: string) => ({
      name: path.split("/").pop()!,
      path,
      load: async () => ({ bytes: png, mimeType: "image/png" }),
    });
    const reply = {
      kind: "assistant" as const,
      markdown: "Weekly totals Chart",
      streaming: false,
      images: [image(`${dir}/chart.png`), image(`${root}/elsewhere.png`)],
    };
    await adapter.upsert(thread, reply, null);
    expect(calls.filter(c => c.method === "upload").map(c => c.args)).toEqual([{
      channel_id: "C1", thread_ts: "123.45", initial_comment: "Requested files",
      file_uploads: [{ filename: "chart.png", file: png }],
    }]);
  });

  it("uploads two files once on completion, leaving external links intact", async ({ onTestFinished }) => {
    const { dir, cleanup } = await fixture();
    onTestFinished(cleanup);
    const { adapter, calls } = setup({ threaded: true });
    expect(adapter.exportHint(thread)[0]).toContain(dir);
    await writeFile(`${dir}/my file.csv`, "a,b");
    await writeFile(`${dir}/notes.md`, "Notes");
    const csv = `[Download CSV](${dir}/my%20file.csv)`;
    const md = `${csv} ${csv} [Notes](file://${dir}/notes.md) [site](https://example.org/test.csv)`;
    const draft = await adapter.upsert(thread, post(md, true), null);
    expect(calls.some(c => c.method === "upload")).toBe(false);
    const result = await adapter.upsert(thread, post(md), draft);
    await adapter.upsert(thread, post(md), result);
    expect(JSON.stringify(calls)).not.toContain(dir);
    expect(JSON.stringify(calls)).toContain("https://example.org/test.csv");
    expect(calls.filter(c => c.method === "upload").map(c => c.args)).toEqual([{
      channel_id: "C1", thread_ts: "123.45", initial_comment: "Requested files", file_uploads: [
        { filename: "my file.csv", file: Buffer.from("a,b") },
        { filename: "notes.md", file: Buffer.from("Notes") },
      ],
    }]);
  });

  it("does not claim success or retry an unconfirmed upload on edit", async ({ onTestFinished }) => {
    const { dir, cleanup } = await fixture();
    onTestFinished(cleanup);
    const { adapter, calls } = setup({ omitExportIds: true });
    await writeFile(`${dir}/ok.csv`, "ok");
    const reply = post(`[CSV](${dir}/ok.csv)`);
    const ref = await adapter.upsert(thread, reply, null);
    expect(ref.exports).toBe("unconfirmed");
    await adapter.upsert(thread, reply, ref);
    expect(calls.filter(c => c.method === "upload")).toHaveLength(1);
  });

  it("reports unsafe or missing exports without sharing any part of the batch", async ({ onTestFinished }) => {
    const { root, dir, cleanup } = await fixture();
    onTestFinished(cleanup);
    await writeFile(`${root}/other.csv`, "other");
    await symlink(`${root}/other.csv`, `${dir}/link.csv`);
    await writeFile(`${dir}/ok.csv`, "ok");
    for (const path of [`${root}/other.csv`, `${dir}/link.csv`, `${dir}/missing.md`, `${dir}/../../other.csv`]) {
      const { adapter, calls } = setup();
      const ref = await adapter.upsert(thread, post(`[ok](${dir}/ok.csv) [bad](${path})`), null);
      expect(ref.exports).toBe("unconfirmed");
      expect(calls.some(c => c.method === "upload")).toBe(false);
      expect(calls.at(-1)?.args.text).toContain("couldn’t confirm");
      expect(JSON.stringify(calls)).not.toContain(root);
    }
  });
});

describe("SlackAdapter locked mode", () => {
  it("admits only mentions from full members in internal channels, records them and ignores a repeat after a restart", async () => {
    vi.stubEnv("T3_BRIDGE_LOCKED_TEAM", "T0LOCKED");
    const dir = await mkdtemp(`${tmpdir()}/t3-bridge-locked-`);
    try {
      const profile = { display_name: "Riza", title: " Head of\nfinance " };
      const people: Record<string, unknown> = {
        U1: { id: "U1", team_id: "T0LOCKED", profile },
        UGUEST: { id: "UGUEST", team_id: "T0LOCKED", is_restricted: true, profile },
        UOTHER: { id: "UOTHER", team_id: "T2", profile },
      };
      const channels: Record<string, unknown> = {
        C1: {
          id: "C1",
          is_member: true,
          is_shared: false,
          name: "finance",
          purpose: { value: "Invoices and [payments] here" },
        },
        CSHARED: { id: "CSHARED", is_member: true, is_shared: true },
      };
      const boot = () => {
        const made = setup({ dataDir: dir });
        const internals = made.adapter as unknown as {
          botUserId: string;
          teamId: string;
          web: { users: { info: unknown }; conversations: { info: unknown } };
        };
        internals.botUserId = "UBOT";
        internals.teamId = "T0LOCKED";
        internals.web.users.info = async ({ user }: { user: string }) => ({ user: people[user] });
        internals.web.conversations.info = async ({ channel }: { channel: string }) => ({ channel: channels[channel] });
        return made;
      };
      const mention = (extra: Record<string, unknown>) => ({
        type: "app_mention",
        channel: "C1",
        user: "U1",
        ts: "10.1",
        text: "<@UBOT> hello there",
        team: "T0LOCKED",
        ...extra,
      });

      const first = boot();
      await first.onMessage(mention({}));
      await first.onMessage(mention({ ts: "10.2", user: "UGUEST" }));
      await first.onMessage(mention({ ts: "10.3", user: "UOTHER" }));
      await first.onMessage(mention({ ts: "10.4", channel: "CSHARED" }));
      await first.onMessage(mention({ ts: "10.5", channel_type: "im" }));
      await first.onMessage(mention({ ts: "10.6", type: "message" }));
      await first.onMessage(mention({ ts: "10.7", text: "no mention" }));
      await first.onMessage(mention({ ts: "10.8", team: "T2" }));
      await first.onMessage(mention({ ts: "10.9", type: "message", channel: "D1", channel_type: "im", text: "hello" }));
      expect(first.inbound.map((message) => message.ref.ts)).toEqual(["10.1"]);
      expect(first.inbound[0]!.userTitle).toBe("Head of finance");
      expect(first.inbound[0]!.channel).toEqual({ name: "finance", about: "Invoices and payments here" });

      const text = await readFile(`${dir}/state/requests.jsonl`, "utf8");
      const lines = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.map((line) => [line.kind, line.event, line.reason ?? null])).toEqual([
        ["received", "C1:10.1", null],
        ["denied", "C1:10.2", "member"],
        ["denied", "C1:10.3", "member"],
        ["denied", "CSHARED:10.4", "channel"],
        ["denied", "C1:10.5", "scope"],
        ["denied", "C1:10.6", "scope"],
        ["denied", "C1:10.7", "scope"],
        ["denied", "C1:10.8", "scope"],
        ["denied", "D1:10.9", "scope"],
      ]);
      expect(text).not.toContain("hello");

      const second = boot();
      await second.onMessage(mention({}));
      await second.onMessage(mention({ ts: "11.1" }));
      expect(second.inbound.map((message) => message.ref.ts)).toEqual(["11.1"]);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("admits a reply without a mention only in a thread it was addressed in, keeps other chatter out of the record and shows no reaction on it", async () => {
    vi.stubEnv("T3_BRIDGE_LOCKED_TEAM", "T0LOCKED");
    vi.stubEnv("T3_BRIDGE_LOCKED_REPLIES", "1");
    const dir = await mkdtemp(`${tmpdir()}/t3-bridge-locked-`);
    try {
      const profile = { display_name: "Riza" };
      const people: Record<string, unknown> = {
        U1: { id: "U1", team_id: "T0LOCKED", profile },
        UGUEST: { id: "UGUEST", team_id: "T0LOCKED", is_restricted: true, profile },
      };
      const boot = () => {
        const made = setup({ dataDir: dir });
        const internals = made.adapter as unknown as {
          botUserId: string;
          teamId: string;
          web: { users: { info: unknown }; conversations: { info: unknown } };
        };
        internals.botUserId = "UBOT";
        internals.teamId = "T0LOCKED";
        internals.web.users.info = async ({ user }: { user: string }) => ({ user: people[user] });
        internals.web.conversations.info = async () => ({ channel: { id: "C1", is_member: true, is_shared: false } });
        return made;
      };
      const said = (extra: Record<string, unknown>) => ({
        type: "message",
        channel: "C1",
        channel_type: "channel",
        user: "U1",
        ts: "30.1",
        text: "send me the csv",
        team: "T0LOCKED",
        ...extra,
      });

      const first = boot();
      await first.onMessage(said({ text: "<@UBOT> where is my order" }));
      await first.onMessage(said({ type: "app_mention", text: "<@UBOT> where is my order" }));
      await first.onMessage(said({ ts: "30.2", thread_ts: "30.1" }));
      await first.onMessage(said({ ts: "30.3", thread_ts: "30.1", text: "<@U2> can you help" }));
      await first.onMessage(said({ ts: "30.4", thread_ts: "30.1", user: "UGUEST" }));
      await first.onMessage(said({ ts: "40.2", thread_ts: "40.1" }));
      await first.onMessage(said({ ts: "50.1" }));
      await first.onMessage(said({ ts: "60.2", thread_ts: "60.1", parent_user_id: "U1" }));
      expect(first.inbound.map((message) => [message.ref.ts, message.mentionsBot])).toEqual([
        ["30.1", true],
        ["30.2", false],
      ]);
      await first.onMessage(said({ ts: "70.2", thread_ts: "70.1", parent_user_id: "UBOT", text: "that is fixed now" }));
      await first.onMessage(said({ ts: "70.3", thread_ts: "70.1", parent_user_id: "UBOT", text: "<@U2> can you look" }));
      expect(first.inbound.map((message) => message.ref.ts)).toEqual(["30.1", "30.2", "70.2"]);
      expect(first.inbound[2]!.replyTo).toEqual({ channel: "C1", ts: "70.1" });
      await first.adapter.setRunStatus({ channel: "C1", ts: "30.1" }, "running", null);
      await first.adapter.setRunStatus({ channel: "C1", ts: "30.2" }, "running", null, "30.1");
      expect(first.calls.filter((call) => call.method === "reactions.add").map((call) => call.args.timestamp)).toEqual(["30.1"]);

      const second = boot();
      await second.onMessage(said({ ts: "30.5", thread_ts: "30.1" }));
      expect(second.inbound.map((message) => message.ref.ts)).toEqual(["30.5"]);

      const text = await readFile(`${dir}/state/requests.jsonl`, "utf8");
      const lines = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.filter((line) => line.kind !== "status").map((line) => [line.kind, line.event, line.reason ?? null])).toEqual([
        ["received", "C1:30.1", null],
        ["received", "C1:30.2", null],
        ["denied", "C1:30.4", "member"],
        ["received", "C1:70.2", null],
        ["received", "C1:30.5", null],
      ]);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("starts a run for an alert in a watched channel, keeps a check and its recovery in one thread, and can answer in another channel", async () => {
    vi.stubEnv("T3_BRIDGE_LOCKED_TEAM", "T0LOCKED");
    const dir = await mkdtemp(`${tmpdir()}/t3-bridge-locked-`);
    try {
      const profile = { display_name: "Riza" };
      const people: Record<string, unknown> = {
        U1: { id: "U1", team_id: "T0LOCKED", profile },
        UGUEST: { id: "UGUEST", team_id: "T0LOCKED", is_restricted: true, profile },
      };
      const boot = () => {
        const made = setup({ dataDir: dir });
        const internals = made.adapter as unknown as {
          botUserId: string;
          botId: string;
          teamId: string;
          web: { users: { info: unknown }; conversations: { info: unknown } };
        };
        internals.botUserId = "UBOT";
        internals.botId = "BSELF";
        internals.teamId = "T0LOCKED";
        internals.web.users.info = async ({ user }: { user: string }) => ({ user: people[user] });
        internals.web.conversations.info = async ({ channel }: { channel: string }) => ({
          channel: { id: channel, is_member: true, is_shared: channel === "CSHARED" },
        });
        return made;
      };
      const alert = (extra: Record<string, unknown>) => ({
        type: "message",
        subtype: "bot_message",
        channel: "CALERT",
        channel_type: "channel",
        bot_id: "B1",
        username: "Uptime",
        ts: "40.1",
        text: "Check failed: SHOP API uptime [2026-07-07 13:12:59]",
        ...extra,
      });

      const off = boot();
      await off.onMessage(alert({}));
      expect(off.inbound).toEqual([]);

      vi.stubEnv("T3_BRIDGE_LOCKED_WATCH", "CALERT, CSHARED");
      const apps = boot();
      await apps.onMessage(alert({ ts: "39.1", subtype: undefined, bot_id: undefined, user: "U1", text: "is checkout down?" }));
      await apps.onMessage(alert({ ts: "39.2", subtype: undefined, user: "UAPP" }));
      expect(apps.inbound.map((message) => [message.ref.ts, message.watched, message.userName])).toEqual([["39.2", true, "Uptime"]]);

      vi.stubEnv("T3_BRIDGE_LOCKED_WATCH_PEOPLE", "CALERT");
      const here = boot();
      await here.onMessage(alert({}));
      await here.onMessage(alert({}));
      await here.onMessage(alert({ ts: "40.2", text: "Check recovered: SHOP API uptime [2026-07-07 13:40:29]" }));
      await here.onMessage(alert({ ts: "40.3", text: "", attachments: [{ fallback: "Check failed: SHOP SITE uptime" }] }));
      await here.onMessage(alert({ ts: "40.4", thread_ts: "40.1", text: "a reply under the alert" }));
      await here.onMessage(alert({ ts: "40.5", user: "UBOT", text: "the bot's own post" }));
      await here.onMessage(alert({ ts: "40.55", bot_id: "BSELF", username: "The bot's app", text: "Some messages sent by this application are not displayed" }));
      await here.onMessage(alert({ ts: "40.6", channel: "C1" }));
      await here.onMessage(alert({ ts: "40.7", channel: "CSHARED" }));
      await here.onMessage(alert({ ts: "40.8", subtype: undefined, bot_id: undefined, user: "UGUEST", text: "is checkout down?" }));
      await here.onMessage(alert({ ts: "40.9", subtype: undefined, bot_id: undefined, user: "U1", text: "is checkout down?" }));
      expect(
        here.inbound.map((message) => [message.ref.ts, message.watched, message.replyTo?.ts ?? null, message.userName, message.text]),
      ).toEqual([
        ["40.1", true, null, "Uptime", "Check failed: SHOP API uptime [2026-07-07 13:12:59]"],
        ["40.2", true, "40.1", "Uptime", "Check recovered: SHOP API uptime [2026-07-07 13:40:29]"],
        ["40.3", true, null, "Uptime", "Check failed: SHOP SITE uptime"],
        ["40.9", true, null, "Riza", "is checkout down?"],
      ]);
      expect(here.inbound.every((message) => message.conversation.id === "CALERT" && !message.mentionsBot)).toBe(true);
      expect(here.calls.filter((call) => call.method === "postMessage")).toEqual([]);
      await here.adapter.setRunStatus({ channel: "CALERT", ts: "40.1" }, "running", null);
      expect(here.calls.filter((call) => call.method === "reactions.add")).toEqual([]);

      for (let index = 0; index < 8; index += 1) await here.onMessage(alert({ ts: `41.${index}`, text: `Check failed: job ${"abcdefgh"[index]} uptime` }));
      expect(here.inbound).toHaveLength(10);

      const cards = boot();
      const card = (ts: string, title: string, text?: string) =>
        alert({ ts, text: "", attachments: [{ title, title_link: "https://example.com/queries/12", text }] });
      await cards.onMessage(card("42.1", "Check Failing: Unfulfilled orders", "3 rows"));
      await cards.onMessage(card("42.2", "Check Failing: Missing stock levels", "3 rows"));
      await cards.onMessage(card("42.3", "Check Passing: Unfulfilled orders"));
      expect(cards.inbound.map((message) => [message.ref.ts, message.replyTo?.ts ?? null, message.text])).toEqual([
        ["42.1", null, "Check Failing: Unfulfilled orders (https://example.com/queries/12)\n3 rows"],
        ["42.2", null, "Check Failing: Missing stock levels (https://example.com/queries/12)\n3 rows"],
        ["42.3", "42.1", "Check Passing: Unfulfilled orders (https://example.com/queries/12)"],
      ]);

      vi.stubEnv("T3_BRIDGE_LOCKED_WATCH_REPLY", "CQUIET");
      const there = boot();
      await there.onMessage(alert({ ts: "50.1" }));
      await there.onMessage(alert({ ts: "50.2", text: "Check recovered: SHOP API uptime [2026-07-07 13:40:29]" }));
      const posts = there.calls.filter((call) => call.method === "postMessage").map((call) => call.args);
      expect(posts).toEqual([
        {
          channel: "CQUIET",
          text: "Alert in <#CALERT> from Uptime: Check failed: SHOP API uptime [2026-07-07 13:12:59]\n<https://x.slack.com/archives/C1/p1|Open the alert>",
        },
        { channel: "CQUIET", thread_ts: "1.000", text: "Follow-up alert: Check recovered: SHOP API uptime [2026-07-07 13:40:29]" },
      ]);
      expect(there.inbound.map((message) => [message.conversation.id, message.ref.channel, message.ref.ts, message.replyTo?.ts ?? null])).toEqual([
        ["CQUIET", "CQUIET", "1.000", null],
        ["CQUIET", "CQUIET", "2.000", "1.000"],
      ]);

      const text = await readFile(`${dir}/state/requests.jsonl`, "utf8");
      const lines = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.filter((line) => line.kind === "denied").map((line) => [line.event, line.reason])).toEqual([
        ["CALERT:39.1", "scope"],
        ["CSHARED:40.7", "channel"],
        ["CALERT:40.8", "member"],
        ["CALERT:41.6", "watch-limit"],
        ["CALERT:41.7", "watch-limit"],
      ]);
      expect(lines.filter((line) => line.kind === "received").slice(-2).map((line) => [line.event, line.thread])).toEqual([
        ["CQUIET:1.000", "1.000"],
        ["CQUIET:2.000", "1.000"],
      ]);

      vi.stubEnv("T3_BRIDGE_LOCKED_WATCH", "CALERT, CTEST");
      const both = boot();
      await both.onMessage(alert({ ts: "60.1", text: "1 Check Failing" }));
      await both.onMessage(alert({ ts: "60.1", channel: "CTEST", text: "1 Check Failing" }));
      expect(both.inbound.map((message) => [message.ref.ts, message.replyTo])).toEqual([["1.000", null], ["2.000", null]]);
      for (let index = 0; index < 9; index += 1) await both.onMessage(alert({ ts: `61.${index}`, channel: "CTEST", text: `Check failed: job ${"abcdefghi"[index]} uptime` }));
      await both.onMessage(alert({ ts: "62.1", channel: "CTEST", text: "Check failed: one too many" }));
      await both.onMessage(alert({ ts: "62.2", text: "Check failed: checkout" }));
      expect(both.inbound).toHaveLength(12);
      expect(both.inbound.at(-1)!.text).toBe("Check failed: checkout");
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("lets the agent tag full members only when mentions are switched on, never a group or a channel", async () => {
    const profile = { display_name: "Riza" };
    const people: Record<string, unknown> = {
      U1: { id: "U1", team_id: "T0LOCKED", profile },
      UGUEST: { id: "UGUEST", team_id: "T0LOCKED", is_restricted: true, profile },
    };
    const said = async () => {
      const { adapter, calls } = setup();
      const internals = adapter as unknown as { web: { users: { info: unknown } } };
      internals.web.users.info = async ({ user }: { user: string }) => {
        if (people[user] === undefined) throw new Error("user_not_found");
        return { user: people[user] };
      };
      await adapter.upsert(
        dm,
        {
          kind: "assistant",
          markdown: "<@U1> <@U1|Riza> <@UGUEST> <@UGONE> <!channel> <!subteam^S1> @Riza",
          streaming: false,
          images: [],
        },
        null,
      );
      return (calls[0]!.args.blocks as Array<{ text: string }>)[0]!.text;
    };
    try {
      vi.stubEnv("T3_BRIDGE_LOCKED_TEAM", "T0LOCKED");
      expect(await said()).toBe("&lt;@U1> &lt;@U1|Riza> &lt;@UGUEST> &lt;@UGONE> &lt;!channel> &lt;!subteam^S1> @Riza");
      vi.stubEnv("T3_BRIDGE_LOCKED_MENTIONS", "1");
      expect(await said()).toBe("<@U1> <@U1> &lt;@UGUEST> &lt;@UGONE> &lt;!channel> &lt;!subteam^S1> @Riza");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("answers a direct message from a full member only when direct messages are switched on", async () => {
    vi.stubEnv("T3_BRIDGE_LOCKED_TEAM", "T0LOCKED");
    vi.stubEnv("T3_BRIDGE_LOCKED_DIRECT", "1");
    const dir = await mkdtemp(`${tmpdir()}/t3-bridge-locked-`);
    try {
      const profile = { display_name: "Riza" };
      const people: Record<string, unknown> = {
        U1: { id: "U1", team_id: "T0LOCKED", profile },
        UGUEST: { id: "UGUEST", team_id: "T0LOCKED", is_restricted: true, profile },
        USTRANGER: { id: "USTRANGER", team_id: "T2", is_stranger: true, profile },
      };
      const made = setup({ dataDir: dir });
      const internals = made.adapter as unknown as {
        botUserId: string;
        teamId: string;
        web: { users: { info: unknown }; conversations: { info: unknown } };
      };
      internals.botUserId = "UBOT";
      internals.teamId = "T0LOCKED";
      internals.web.users.info = async ({ user }: { user: string }) => ({ user: people[user] });
      internals.web.conversations.info = async () => ({ channel: { id: "C1", is_member: true, is_shared: false } });
      const direct = (extra: Record<string, unknown>) => ({
        type: "message",
        channel: "D1",
        channel_type: "im",
        user: "U1",
        ts: "20.1",
        text: "where is my order",
        team: "T0LOCKED",
        ...extra,
      });

      await made.onMessage(direct({}));
      await made.onMessage(direct({ ts: "20.2", user: "UGUEST" }));
      await made.onMessage(direct({ ts: "20.3", user: "USTRANGER" }));
      await made.onMessage(direct({ ts: "20.4", channel: "C1", channel_type: "channel" }));
      await made.onMessage(direct({ ts: "20.5", channel: "G1", channel_type: "mpim" }));
      await made.onMessage(direct({ ts: "20.6", channel: "C1" }));
      await made.onMessage(direct({ ts: "20.7", team: "T2" }));
      await made.onMessage(direct({ ts: "20.8", bot_id: "B1" }));
      await made.onMessage(direct({ ts: "20.9", type: "app_mention", channel: "C1", channel_type: "channel", text: "<@UBOT> hi" }));
      expect(made.inbound.map((message) => [message.ref.ts, message.isDirect])).toEqual([
        ["20.1", true],
        ["20.9", false],
      ]);
      const text = await readFile(`${dir}/state/requests.jsonl`, "utf8");
      const lines = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.map((line) => [line.kind, line.event, line.reason ?? null])).toEqual([
        ["received", "D1:20.1", null],
        ["denied", "D1:20.2", "member"],
        ["denied", "D1:20.3", "member"],
        ["denied", "C1:20.4", "scope"],
        ["denied", "G1:20.5", "scope"],
        ["denied", "C1:20.6", "scope"],
        ["denied", "D1:20.7", "scope"],
        ["received", "C1:20.9", null],
      ]);
      expect(text).not.toContain("order");
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
