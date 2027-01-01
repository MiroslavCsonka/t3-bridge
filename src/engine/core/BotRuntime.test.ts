import * as FS from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { makeLogger } from "../log.ts";
import type { BotConfig } from "../store.ts";
import type { T3Client } from "../t3/T3Client.ts";
import { BotRuntime, earlierText } from "./BotRuntime.ts";
import type { ChatAdapter, EarlierMessage, InboundMessage, OutboundPost } from "./types.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await FS.rm(dir, { recursive: true, force: true });
});

async function setup(
  options: { readonly dispatchError?: Error; readonly refuseSteering?: boolean; readonly duringDispatch?: (messageId: string) => Promise<void> } = {},
) {
  const dataDir = await FS.mkdtemp(Path.join(OS.tmpdir(), "t3-bridge-runtime-"));
  dirs.push(dataDir);
  const memoryDir = Path.join(dataDir, "memory");
  const dispatched: Array<{ messageId: string; text: string; attachments: unknown[] }> = [];
  const modes: unknown[] = [];
  const commands: string[] = [];
  const uploaded: string[] = [];
  const replies: string[] = [];
  const statuses: string[] = [];
  const steps: string[] = [];
  const posts: OutboundPost[] = [];
  const upserts: Array<{ post: OutboundPost; edit: boolean; threadTs: string | undefined }> = [];
  let postCount = 0;
  let feed: ((item: unknown) => Promise<void>) | null = null;
  let stream: { onError: (error: unknown) => void; onOpen: () => void } | null = null;
  const lines: string[] = [];
  const t3 = {
    subscribeThread: (input: {
      onItem: (item: unknown) => Promise<void>;
      onError: (error: unknown) => void;
      onOpen: () => void;
    }) => {
      feed = input.onItem;
      stream = input;
      return () => {};
    },
    dispatch: async (command: {
      type: string;
      messageId?: string;
      text?: string;
      attachments?: unknown[];
      dispatchMode?: { type: string };
    }) => {
      commands.push(command.type);
      if (command.type === "message.dispatch") modes.push(command.dispatchMode);
      if (options.refuseSteering && command.dispatchMode?.type === "steer_active") throw new Error("run is over");
      if (options.dispatchError !== undefined) throw options.dispatchError;
      if (command.type === "message.dispatch") await options.duringDispatch?.(command.messageId ?? "");
      if (command.type === "message.dispatch")
        dispatched.push({
          messageId: command.messageId ?? "",
          text: command.text ?? "",
          attachments: command.attachments ?? [],
        });
      return { sequence: 1 };
    },
    uploadAttachment: async (input: { name: string }) => {
      uploaded.push(input.name);
      return { type: "image", attachmentId: `att-${input.name}` };
    },
  } as unknown as T3Client;
  const adapter: ChatAdapter = {
    mentionHint: "write @Name to notify someone",
    start: async () => {},
    stop: async () => {},
    upsert: async (conversation, post, existing) => {
      posts.push(post);
      upserts.push({ post, edit: existing !== null, threadTs: conversation.threadTs });
      postCount += 1;
      return existing ?? { ts: `posted-${postCount}` };
    },
    setRunStatus: async (message, status) => {
      statuses.push(`${message.ts}:${status}`);
    },
    setStep: async (message, note, threadTs) => {
      steps.push(`${threadTs ?? message.ts}:${note}`);
    },
    reply: async (_message, text) => {
      replies.push(text);
    },
  };
  const bot: BotConfig = {
    id: "bot-1",
    name: "Developer",
    platform: "slack",
    enabled: true,
    threadId: "thread-1",
    allowedUserIds: ["U1"],
    instructions: "",
    reminder: false,
    createdAt: new Date().toISOString(),
  };
  const runtime = new BotRuntime({
    bot,
    adapter,
    t3,
    dataDir,
    log: makeLogger((line) => lines.push(line)),
    platformLabel: "Slack",
    claimOwner: async () => {},
    isBridgeMessage: () => false,
    threaded: true,
    createFreshThread: async () => ({ threadId: "x", title: "x" }),
    switchThread: async () => {},
    memoryDir: async () => memoryDir,
  });
  await runtime.start();
  return { runtime, modes, commands, dispatched, uploaded, replies, statuses, steps, posts, upserts, memoryDir, lines, feed: (item: unknown) => feed!(item), stream: () => stream! };
}

const alert: EarlierMessage = {
  author: "WPKeeper",
  text: "example.com: backup failed\nThe panel stopped 4 times during this backup.",
  files: [
    {
      name: "chart.png",
      mimeType: "image/png",
      sizeBytes: 3,
      download: async () => Buffer.from("png"),
    },
  ],
};

function mention(text: string, ts: string, earlier: () => Promise<EarlierMessage[]>): InboundMessage {
  return {
    conversation: { id: "C1", label: "#alerts" },
    ref: { channel: "C1", ts },
    userId: "U1",
    userName: "Riza",
    isDirect: false,
    mentionsBot: true,
    text,
    files: [],
    replyTo: { channel: "C1", ts: "100.000" },
    earlier,
  };
}

describe("BotRuntime brought into a conversation", () => {
  it("sends the alert it was mentioned under, with its files, once per thread", async () => {
    const { runtime, dispatched, uploaded } = await setup();
    let loads = 0;
    const earlier = async () => {
      loads += 1;
      return [alert];
    };
    await runtime.handleMessage(mention("Is this issue on our end? Please repro", "101.000", earlier));
    expect(dispatched[0]!.text).toMatch(/^\[Slack · Riza · .* · write @Name to notify someone\]\n/);
    expect(dispatched[0]!.text).toContain('thread "example.com: backup failed');
    expect(dispatched[0]!.text).toContain("WPKeeper [1 file attached]:\n> example.com: backup failed");
    expect(dispatched[0]!.text).toMatch(/The request:\n\nIs this issue on our end\? Please repro$/);
    expect(uploaded).toEqual(["chart.png"]);

    // A follow-up in the same thread builds on what T3 already has.
    await runtime.handleMessage(mention("Any news?", "102.000", earlier));
    expect(loads).toBe(1);
    expect(dispatched[1]!.text).not.toContain("WPKeeper");
    expect(dispatched[1]!.text).toContain('thread "example.com: backup failed');
    await runtime.stop();
  });

  it("sends what a mention without a reply missed, each time", async () => {
    const { runtime, dispatched } = await setup();
    const missed = (text: string) => async () => [{ author: "Dana", text, files: [] }];
    await runtime.handleMessage({ ...mention("Thoughts?", "101.000", missed("first")), replyTo: null });
    await runtime.handleMessage({ ...mention("And now?", "102.000", missed("second")), replyTo: null });
    expect(dispatched[0]!.text).toContain("Dana:\n> first");
    expect(dispatched[1]!.text).toContain("Dana:\n> second");
    await runtime.stop();
  });

  it("still sends the request when the earlier messages cannot be read", async () => {
    const { runtime, dispatched } = await setup();
    await runtime.handleMessage(
      mention("Look at this", "101.000", async () => {
        throw new Error("not_in_channel");
      }),
    );
    expect(dispatched[0]!.text).toMatch(/\]\nLook at this$/);
    await runtime.stop();
  });

  it("keeps a run's final status when the run ends before the dispatch call returns", async () => {
    let feedNow: (item: unknown) => Promise<void> = async () => {};
    const { runtime, statuses, feed } = await setup({
      duringDispatch: (messageId) =>
        feedNow({
          kind: "event",
          sequence: 50,
          event: { type: "run.updated", payload: { id: "run-9", userMessageId: messageId, status: "completed" } },
        }),
    });
    feedNow = feed;
    await runtime.handleMessage(mention("Quick one", "101.000", async () => []));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(statuses).toEqual(["101.000:completed"]);
    await runtime.stop();
  });

  it("logs a greppable error and gives a plain reply when T3 cannot take the message", async () => {
    const { runtime, replies, lines, statuses } = await setup({
      dispatchError: new Error("The bot's current thread is gone\nsomewhere"),
    });
    await runtime.handleMessage(mention("Look at this", "101.000", async () => []));
    expect(lines.filter((line) => line.includes("T3_UNREACHABLE"))).toEqual([
      expect.stringMatching(/ ERROR T3_UNREACHABLE bot=bot-1 reason=The bot's current thread is gone somewhere$/),
    ]);
    expect(replies).toHaveLength(1);
    expect(replies[0]).not.toMatch(/T3|thread|pick one/i);
    expect(statuses).toEqual(["101.000:failed"]);
    await runtime.stop();
  });
});

describe("BotRuntime voice clips", () => {
  const voice = (transcript?: string) => ({
    name: "Audio Clip.m4a",
    mimeType: "audio/mp4",
    sizeBytes: 3,
    download: async () => Buffer.from("m4a"),
    ...(transcript === undefined ? {} : { transcript }),
  });

  it("sends what a voice clip says as the request and names the thread after it", async () => {
    const { runtime, dispatched, uploaded } = await setup();
    await runtime.handleMessage({ ...direct(""), files: [voice("Create a ticket and cancel the orders")] });
    expect(dispatched[0]!.text).toContain('new thread "Create a ticket and cancel the orders"');
    expect(dispatched[0]!.text).toMatch(
      /\]\n\[Transcript of "Audio Clip\.m4a"\. Speech recognition can mishear names and numbers\.\]\nCreate a ticket and cancel the orders$/,
    );
    expect(dispatched[0]!.text).not.toContain("(see attachments)");
    expect(uploaded).toEqual(["Audio Clip.m4a"]);
    await runtime.stop();
  });

  it("puts the transcript after what was typed", async () => {
    const { runtime, dispatched } = await setup();
    await runtime.handleMessage({ ...direct("See my note"), files: [voice("Use the first of January")] });
    expect(dispatched[0]!.text).toMatch(/\]\nSee my note\n\n\[Transcript of "Audio Clip\.m4a"\./);
    expect(dispatched[0]!.text).toMatch(/Use the first of January$/);
    await runtime.stop();
  });

  it("still points at the attachments for a clip nobody transcribed", async () => {
    const { runtime, dispatched } = await setup();
    await runtime.handleMessage({ ...direct(""), files: [voice()] });
    expect(dispatched[0]!.text).toMatch(/\]\n\(see attachments\)$/);
    await runtime.stop();
  });
});

describe("earlierText", () => {
  it("keeps the opening message and the newest replies of a long thread", () => {
    const replies = Array.from({ length: 40 }, (_, index) => ({
      author: "Ann",
      text: `reply ${index} ${"x".repeat(300)}`,
      files: [],
    }));
    const text = earlierText([alert, ...replies]);
    expect(text).toContain("> example.com: backup failed");
    expect(text).toContain("reply 39");
    expect(text).not.toContain("reply 0 ");
    expect(text).toMatch(/\(\d+ more messages not shown\)/);
    expect(text.length).toBeLessThan(7500);
  });

  it("quotes what an earlier voice clip says", () => {
    const text = earlierText([
      {
        author: "Ann",
        text: "",
        files: [{ name: "Audio Clip.m4a", mimeType: "audio/mp4", sizeBytes: 3, download: async () => Buffer.from("m4a"), transcript: "Stock is short again" }],
      },
    ]);
    expect(text).toContain('Ann [1 file attached]:\n> [Transcript of "Audio Clip.m4a". Speech recognition can mishear names and numbers.]\n> Stock is short again');
    expect(text).not.toContain("(files only)");
  });
});

function direct(text: string, ts = "200.000"): InboundMessage {
  return {
    conversation: { id: "D1", label: "DM" },
    ref: { channel: "D1", ts },
    userId: "U1",
    userName: "Tyler",
    isDirect: true,
    mentionsBot: false,
    text,
    files: [],
    replyTo: null,
  };
}

describe("BotRuntime project memory", () => {
  it("saves and forgets facts from chat without sending them to T3", async () => {
    const { runtime, dispatched, replies, memoryDir } = await setup();
    await runtime.handleMessage(direct("!remember The marketing site is reached over SSH"));
    await runtime.handleMessage(direct("!remember the marketing site is reached over SSH", "201.000"));
    const index = await FS.readFile(Path.join(memoryDir, "MEMORY.md"), "utf8");
    expect(index).toMatch(/^- The marketing site is reached over SSH _\(Tyler, \d{4}-\d{2}-\d{2}\)_\n$/);
    expect(replies).toEqual([
      "🧠 Saved to project memory: The marketing site is reached over SSH",
      "🧠 Project memory already has that.",
    ]);

    await runtime.handleMessage(direct("!forget marketing site", "202.000"));
    expect(await FS.readFile(Path.join(memoryDir, "MEMORY.md"), "utf8")).toBe("");
    expect(replies[2]).toContain("Removed from project memory");
    expect(dispatched).toEqual([]);
    await runtime.stop();
  });

  it("saves a finished subagent's REMEMBER: lines once without posting to chat", async () => {
    const { runtime, posts, memoryDir, feed } = await setup();
    await runtime.handleMessage(direct("Reorder the footer"));
    const subagent = {
      id: "sub-1",
      runId: null,
      parentNodeId: "node-1",
      childThreadId: null,
      title: "Find the footer",
      prompt: "Find the footer",
      model: "claude-opus-5-5",
      status: "completed",
      progress: null,
      result: "Done.\n\n- **REMEMBER:** The footer is Code Snippets row 17\nREMEMBER: Purge with wp bs_cache purge_cache",
      updatedAt: new Date(Date.now() + 1000).toISOString(),
    };
    const event = { kind: "event", sequence: 2, event: { type: "subagent.updated", payload: subagent } };
    await feed(event);
    await feed({ ...event, sequence: 3 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const index = await FS.readFile(Path.join(memoryDir, "MEMORY.md"), "utf8");
    expect(index.split("\n").filter(Boolean)).toEqual([
      expect.stringMatching(/^- The footer is Code Snippets row 17 _\(subagent "Find the footer", /),
      expect.stringMatching(/^- Purge with wp bs_cache purge_cache _\(subagent "Find the footer", /),
    ]);
    expect(posts.filter((post) => post.kind === "notice")).toEqual([]);
    await runtime.stop();
  });
});

describe("BotRuntime in locked mode", () => {
  const later = (ms: number) => new Date(Date.now() + ms).toISOString();
  let sequence = 500;
  const event = (type: string, payload: unknown) => ({
    kind: "event",
    sequence: (sequence += 1),
    event: { type, payload },
  });
  const run = (id: string, userMessageId: string, status: string) =>
    event("run.updated", { id, userMessageId, status });
  const reply = (id: string, runId: string, text: string, streaming = false, nodeId: string | null = null) =>
    event("turn-item.updated", {
      type: "assistant_message",
      id,
      runId,
      nodeId,
      text,
      streaming,
      updatedAt: later(1000),
    });
  const threadReply = (text: string, ts = "201.000"): InboundMessage => ({
    ...mention(text, ts, async () => []),
    mentionsBot: false,
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
  const said = (upserts: Array<{ post: OutboundPost }>) =>
    upserts.flatMap(({ post }) => (post.kind === "assistant" ? [post.markdown] : []));
  afterEach(() => {
    delete process.env.T3_BRIDGE_LOCKED_TEAM;
  });

  it("posts only the answer a run ends with, not the notes written on the way", async () => {
    process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
    const { runtime, upserts, dispatched, feed } = await setup();
    await runtime.handleMessage(mention("What changed?", "200.000", async () => []));
    const messageId = dispatched[0]!.messageId;
    expect(dispatched[0]!.text).not.toContain("NO_REPLY");
    await feed(run("run-1", messageId, "running"));
    await feed(reply("a-1", "run-1", "Now reading the code."));
    await feed(reply("a-2", "run-1", "Interim finding."));
    await feed(reply("a-3", "run-1", "The ans", true));
    await feed(reply("a-3", "run-1", "The answer."));
    await settle();
    expect(said(upserts)).toEqual([]);
    await feed(run("run-1", messageId, "completed"));
    await settle();
    expect(said(upserts)).toEqual(["The answer."]);
  });

  it("shows a note as the current step once it has stood for a moment, never the answer", async () => {
    process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
    const { runtime, upserts, dispatched, steps, feed } = await setup();
    await runtime.handleMessage(mention("Fix the PR", "200.000", async () => []));
    const messageId = dispatched[0]!.messageId;
    vi.useFakeTimers();
    try {
      await feed(run("run-1", messageId, "running"));
      await feed(reply("a-1", "run-1", "Reading the PR."));
      await vi.advanceTimersByTimeAsync(1_000);
      await feed(reply("a-2", "run-1", "Running the tests."));
      await vi.advanceTimersByTimeAsync(10_000);
      await feed(reply("a-3", "run-1", "Fixing it took one line."));
      await vi.advanceTimersByTimeAsync(1_000);
      await feed(run("run-1", messageId, "completed"));
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }
    expect(steps).toEqual([expect.stringMatching(/:Running the tests\.$/)]);
    expect(said(upserts)).toEqual(["Fixing it took one line."]);
  });

  describe("while background work goes on after the turn", () => {
    const pending = (...kinds: string[]) =>
      event("provider-thread.updated", {
        id: "p-1",
        ownerNodeId: null,
        pendingBackgroundTasks: kinds.map((kind, index) => ({ taskId: `b-${index}`, kind })),
      });
    const wait = (runId: string) =>
      event("turn-item.updated", {
        type: "dynamic_tool",
        id: `wait-${runId}`,
        runId,
        nodeId: null,
        status: "completed",
        toolName: "mcp__t3-code__t3_background_wait",
        updatedAt: later(1000),
      });
    const wake = (id: string) =>
      event("message.updated", { id, role: "user", text: "", notification: { source: { kind: "command" } } });
    const begin = async (waits = true) => {
      process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
      const made = await setup();
      await made.runtime.handleMessage(mention("Count the specs", "200.000", async () => []));
      await settle();
      vi.useFakeTimers();
      const { feed, dispatched } = made;
      await feed(run("run-1", dispatched[0]!.messageId, "running"));
      await feed(pending("command"));
      if (waits) await feed(wait("run-1"));
      await feed(reply("a-1", "run-1", "Two of five done."));
      made.statuses.length = 0;
      await feed(run("run-1", dispatched[0]!.messageId, "completed"));
      await vi.advanceTimersByTimeAsync(10_000);
      return made;
    };
    const report = async (feed: (item: unknown) => Promise<void>, text: string | null, id = "run-2") => {
      await feed(wake(`w-${id}`));
      await feed(run(id, `w-${id}`, "running"));
      await feed(pending());
      if (text !== null) await feed(reply(`a-${id}`, id, text));
      await feed(run(id, `w-${id}`, "completed"));
      await vi.advanceTimersByTimeAsync(10_000);
    };
    afterEach(() => {
      vi.useRealTimers();
    });

    it("keeps the request running and posts only the report the agent is woken for", async () => {
      const { upserts, statuses, steps, feed } = await begin();
      await vi.advanceTimersByTimeAsync(80_000);
      expect([said(upserts), statuses]).toEqual([[], []]);
      await feed(wake("w-run-2"));
      await feed(run("run-2", "w-run-2", "running"));
      await feed(reply("a-n", "run-2", "Adding up the counts."));
      await vi.advanceTimersByTimeAsync(4_000);
      expect(steps.at(-1)).toMatch(/:Adding up the counts\.$/);
      await report(feed, "107 in all.");
      expect([said(upserts), statuses]).toEqual([["107 in all."], ["200.000:completed"]]);
    });

    it("posts what it held when the wake-up is silent, never comes, or takes long", async () => {
      const silent = await begin();
      await report(silent.feed, "NO_REPLY");
      expect([said(silent.upserts), silent.statuses]).toEqual([["Two of five done."], ["200.000:completed"]]);

      vi.useRealTimers();
      const lost = await begin();
      await lost.feed(pending());
      await vi.advanceTimersByTimeAsync(30_000);
      expect([said(lost.upserts), lost.statuses]).toEqual([["Two of five done."], ["200.000:completed"]]);

      vi.useRealTimers();
      const long = await begin();
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect([said(long.upserts), long.statuses]).toEqual([["Two of five done."], []]);
      await report(long.feed, "107 in all.");
      expect([said(long.upserts), long.statuses]).toEqual([["Two of five done.", "107 in all."], ["200.000:completed"]]);
    });

    it("ends the wait after an hour", async () => {
      const { statuses } = await begin();
      await vi.advanceTimersByTimeAsync(61 * 60_000);
      expect(statuses).toEqual(["200.000:completed"]);
    });

    it("does not wait for a background process the agent did not ask to be woken for", async () => {
      const { upserts, statuses } = await begin(false);
      expect([said(upserts), statuses]).toEqual([["Two of five done."], ["200.000:completed"]]);
    });

    it("answers a question asked during the wait at once", async () => {
      const { runtime, dispatched, upserts, statuses, feed } = await begin();
      await runtime.handleMessage(mention("How far are you?", "202.000", async () => []));
      statuses.length = 0;
      const id = dispatched[1]!.messageId;
      await feed(run("run-q", id, "running"));
      await feed(reply("a-q", "run-q", "Three of five."));
      await feed(run("run-q", id, "completed"));
      await vi.advanceTimersByTimeAsync(1_000);
      expect([said(upserts), statuses]).toEqual([["Three of five."], ["202.000:completed"]]);
    });
  });

  it("hands a message sent while the agent works to the running turn and settles both with it", async () => {
    process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
    const { runtime, dispatched, modes, statuses, feed } = await setup();
    await runtime.handleMessage(mention("Fix the PR", "200.000", async () => []));
    await feed(run("run-1", dispatched[0]!.messageId, "running"));
    await runtime.handleMessage(threadReply("Leave the gems alone"));
    expect(modes).toEqual([{ type: "queue_after_active" }, { type: "steer_active", targetRunId: "run-1" }]);
    expect(dispatched[1]!.text).toMatch(/^\[[^\]]* · sent mid-run\]\n/);
    statuses.length = 0;
    await feed(run("run-1", dispatched[0]!.messageId, "completed"));
    expect(statuses).toEqual(["200.000:completed", "201.000:completed"]);
    await runtime.handleMessage(threadReply("Thanks", "202.000"));
    expect(modes[2]).toEqual({ type: "queue_after_active" });
  });

  it("queues the message when the turn ended before it arrived", async () => {
    process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
    const { runtime, dispatched, modes, statuses, replies, feed } = await setup({ refuseSteering: true });
    await runtime.handleMessage(mention("Fix the PR", "200.000", async () => []));
    await feed(run("run-1", dispatched[0]!.messageId, "running"));
    await runtime.handleMessage(threadReply("Leave the gems alone"));
    expect(modes[2]).toEqual({ type: "queue_after_active" });
    expect(replies).toEqual([]);
    statuses.length = 0;
    await feed(run("run-1", dispatched[0]!.messageId, "completed"));
    expect(statuses).toEqual(["200.000:completed"]);
  });

  it("resumes messages held behind a failed run once, but not behind a stopped one", async () => {
    process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
    for (const [ending, resumed] of [["failed", 1], ["interrupted", 0]] as const) {
      const { runtime, dispatched, commands, feed } = await setup();
      await runtime.handleMessage(mention("Fix the PR", "200.000", async () => []));
      const first = { id: "run-1", ordinal: 1, userMessageId: dispatched[0]!.messageId, threadId: "thread-1" };
      const held = event("run.updated", { id: "run-2", ordinal: 2, userMessageId: "m-2", status: "queued", queueHeld: true, requestedAt: later(0) });
      await feed(held);
      await feed(event("run.updated", { ...first, status: ending }));
      await feed(held);
      expect(commands.filter((type) => type === "queue.resume")).toHaveLength(resumed);
    }
  });

  it("posts nothing when a run ends with NO_REPLY after a note", async () => {
    process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
    const { runtime, upserts, dispatched, feed } = await setup();
    await runtime.handleMessage(mention("Anything new?", "204.000", async () => []));
    const id = dispatched[0]!.messageId;
    await feed(run("run-6", id, "running"));
    await feed(reply("n-1", "run-6", "Reading the open problems"));
    await feed(reply("n-2", "run-6", "No change. Saving the summary."));
    await feed(reply("n-3", "run-6", "NO_REPLY"));
    await feed(run("run-6", id, "completed"));
    await settle();
    expect(said(upserts)).toEqual([]);
  });

  it("keeps the answer when a subagent of the run ends with NO_REPLY", async () => {
    process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
    const { runtime, upserts, dispatched, feed } = await setup();
    await runtime.handleMessage(mention("Anything new?", "204.500", async () => []));
    const id = dispatched[0]!.messageId;
    await feed(run("run-6", id, "running"));
    await feed(event("node.updated", { id: "sub-1", kind: "subagent", parentNodeId: null }));
    await feed(reply("n-1", "run-6", "The answer."));
    await feed(reply("n-2", "run-6", "NO_REPLY", false, "sub-1"));
    await feed(run("run-6", id, "completed"));
    await settle();
    expect(said(upserts)).toEqual(["The answer."]);
  });

  it("does not post the notes of finished runs when a snapshot is read after a restart", async () => {
    process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
    const { runtime, upserts, dispatched, feed } = await setup();
    await runtime.handleMessage(mention("What changed?", "205.000", async () => []));
    await runtime.handleMessage(mention("Anything else?", "206.000", async () => []));
    const first = [
      reply("n-1", "run-7", "Now reading the code."),
      reply("n-2", "run-7", "The answer."),
    ];
    const second = [reply("n-3", "run-8", "Checking once more."), reply("n-4", "run-8", "NO_REPLY")];
    const running = run("run-7", dispatched[0]!.messageId, "running");
    const done = run("run-7", dispatched[0]!.messageId, "completed");
    await feed(running);
    for (const item of first) await feed(item);
    await feed(done);
    await settle();
    expect(said(upserts)).toEqual(["The answer."]);
    upserts.length = 0;
    await feed({
      kind: "snapshot",
      snapshotSequence: (sequence += 1),
      projection: {
        nodes: [],
        runtimeRequests: [],
        messages: [],
        subagents: [],
        runs: [done.event.payload, run("run-8", dispatched[1]!.messageId, "completed").event.payload],
        turnItems: [...first, ...second].map((item) => item.event.payload),
      },
    });
    await settle();
    expect(said(upserts).filter((text) => text !== "The answer.")).toEqual([]);
  });

  it("still posts an answer that finished while the bridge was down", async () => {
    process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
    const { runtime, upserts, dispatched, feed } = await setup();
    await runtime.handleMessage(mention("What changed?", "207.000", async () => []));
    await feed({
      kind: "snapshot",
      snapshotSequence: (sequence += 1),
      projection: {
        nodes: [],
        runtimeRequests: [],
        messages: [],
        subagents: [],
        runs: [run("run-9", dispatched[0]!.messageId, "completed").event.payload],
        turnItems: [
          reply("m-1", "run-9", "Now reading the code."),
          reply("m-2", "run-9", "The answer."),
        ].map((item) => item.event.payload),
      },
    });
    await settle();
    expect(said(upserts)).toEqual(["The answer."]);
  });

  it("tells the agent when a reply did not mention it and keeps its silence out of chat", async () => {
    process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
    const { runtime, upserts, dispatched, feed } = await setup();
    await runtime.handleMessage(mention("What changed?", "210.000", async () => []));
    await runtime.handleMessage({ ...mention("Thanks Sam!", "211.000", async () => []), mentionsBot: false });
    expect(dispatched[0]!.text).not.toContain("not mentioned");
    expect(dispatched[1]!.text).toMatch(/^\[[^\]]* · not mentioned\]\n/);
    await feed(run("run-3", dispatched[1]!.messageId, "running"));
    await feed(reply("c-1", "run-3", "NO_REPLY"));
    await feed(run("run-3", dispatched[1]!.messageId, "completed"));
    await settle();
    expect(said(upserts)).toEqual([]);
  });

  it("tells the agent an alert came from a watched channel and that it may stay silent", async () => {
    process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
    const { runtime, dispatched } = await setup();
    await runtime.handleMessage({
      ...mention("Check failed: shop uptime", "220.000", async () => []),
      mentionsBot: false,
      watched: true,
      replyTo: null,
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.text).toMatch(/^\[[^\]]* · alert, nobody asked you\]\n/);
    expect(dispatched[0]!.text).not.toContain("not mentioned");
  });

  it("names the sender's job title and the channel, with what the channel is for on the first message only", async () => {
    process.env.T3_BRIDGE_LOCKED_TEAM = "T0LOCKED";
    const { runtime, dispatched, feed } = await setup();
    const asked = {
      userTitle: "Finance manager",
      channel: { name: "finance", about: "Questions about invoices" },
      replyTo: null,
    };
    await runtime.handleMessage({ ...mention("How many invoices?", "230.000", async () => []), ...asked });
    expect(dispatched[0]!.text).toMatch(
      /^\[Slack · Riza \(Finance manager\) · #finance: Questions about invoices · new thread "[^"]*"\]\nHow many invoices\?$/,
    );
    await feed(run("run-5", dispatched[0]!.messageId, "completed"));
    await settle();
    await runtime.handleMessage({
      ...mention("And last month?", "231.000", async () => []),
      ...asked,
      replyTo: { channel: "C1", ts: "230.000" },
    });
    expect(dispatched[1]!.text).toMatch(/^\[Slack · Riza \(Finance manager\) · #finance · thread "[^"]*"\]\n/);
  });

  it("drops a thread stream error once the stream is opened again", async () => {
    const { runtime, dispatched, stream } = await setup();
    await runtime.handleMessage(mention("What changed?", "240.000", async () => []));
    expect(dispatched).toHaveLength(1);
    stream().onError(new Error("SocketCloseError: 1001"));
    expect(runtime.lastError).toContain("Thread stream");
    stream().onOpen();
    expect(runtime.lastError).toBeNull();
  });

  it("still posts every message as it is written when not locked", async () => {
    const { runtime, upserts, dispatched, feed } = await setup();
    await runtime.handleMessage(mention("What changed?", "201.000", async () => []));
    const messageId = dispatched[0]!.messageId;
    expect(dispatched[0]!.text).toContain("NO_REPLY");
    await feed(run("run-2", messageId, "running"));
    await feed(reply("b-1", "run-2", "Now reading the code."));
    await feed(reply("b-2", "run-2", "The answer."));
    await feed(run("run-2", messageId, "completed"));
    await settle();
    expect(said(upserts)).toEqual(["Now reading the code.", "The answer."]);
  });
});

describe("BotRuntime wake-ups", () => {
  const later = (ms: number) => new Date(Date.now() + ms).toISOString();
  let sequence = 10;
  const event = (type: string, payload: unknown) => ({
    kind: "event",
    sequence: (sequence += 1),
    event: { type, payload },
  });
  const run = (id: string, userMessageId: string, status: string) =>
    event("run.updated", { id, userMessageId, status });
  const wake = (id: string, parentRunId: string) =>
    event("message.updated", {
      id,
      delegatedCompletion: { parentRunId, generation: 1, taskIds: [] },
    });
  const reply = (id: string, runId: string, text: string, streaming = false) =>
    event("turn-item.updated", {
      type: "assistant_message",
      id,
      runId,
      nodeId: null,
      text,
      streaming,
      updatedAt: later(1000),
    });
  const subagent = (id: string, runId: string, status: string) =>
    event("subagent.updated", {
      id,
      runId,
      parentNodeId: "node-1",
      childThreadId: null,
      title: id,
      prompt: id,
      model: "claude-opus-5-5",
      status,
      progress: null,
      result: status === "completed" ? "Done." : null,
      updatedAt: later(1000),
    });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  it("edits one status message while work runs, then posts the final summary", async () => {
    const { runtime, upserts, feed } = await setup();
    await runtime.handleMessage(direct("Build the report email"));
    await feed(run("run-root", "m-root", "running"));
    await feed(subagent("build", "run-root", "running"));
    await feed(reply("a-root", "run-root", "Building it now."));
    await feed(run("run-root", "m-root", "completed"));

    // Wake-up 1: work still going, a new subagent started; the reply waits for the run to end.
    await feed(wake("m-wake-1", "run-root"));
    await feed(run("run-wake-1", "m-wake-1", "running"));
    await feed(subagent("e2e", "run-wake-1", "running"));
    await feed(reply("a-wake-1", "run-wake-1", "E2E is running."));
    await settle();
    expect(upserts.some(({ post }) => post.kind === "assistant" && post.markdown === "E2E is running.")).toBe(false);
    await feed(run("run-wake-1", "m-wake-1", "completed"));
    await settle();

    // Wake-up 2: still going, and the agent stays silent.
    await feed(wake("m-wake-2", "run-root"));
    await feed(run("run-wake-2", "m-wake-2", "running"));
    await feed(reply("a-wake-2", "run-wake-2", "NO_", true));
    await feed(reply("a-wake-2", "run-wake-2", "NO_REPLY"));
    await feed(run("run-wake-2", "m-wake-2", "completed"));

    // Wake-up 3: still going, so the status message is edited.
    await feed(wake("m-wake-3", "run-root"));
    await feed(run("run-wake-3", "m-wake-3", "running"));
    await feed(reply("a-wake-3", "run-wake-3", "E2E passed, full suite running."));
    await feed(run("run-wake-3", "m-wake-3", "completed"));

    // Wake-up 4: all done; the summary is a new message.
    await feed(subagent("build", "run-root", "completed"));
    await feed(subagent("e2e", "run-wake-1", "completed"));
    await feed(wake("m-wake-4", "run-root"));
    await feed(run("run-wake-4", "m-wake-4", "running"));
    await feed(reply("a-wake-4", "run-wake-4", "Done. PR is open."));
    await feed(run("run-wake-4", "m-wake-4", "completed"));
    await settle();

    const texts = upserts
      .filter(({ post }) => post.kind === "assistant")
      .map(({ post, edit }) => `${edit ? "edit" : "new"}: ${(post as { markdown: string }).markdown}`);
    expect(texts).toEqual([
      "new: Building it now.",
      "new: E2E is running.",
      "edit: E2E passed, full suite running.",
      "new: Done. PR is open.",
    ]);
    expect(texts.join("\n")).not.toContain("NO_");

    // Both subagents share one card, the one the request started.
    const cards = upserts.filter(({ post }) => post.kind === "subagents");
    expect(cards.filter(({ edit }) => !edit)).toHaveLength(1);
    expect(cards.at(-1)!.post).toMatchObject({
      tasks: [
        { id: "build", status: "completed" },
        { id: "e2e", status: "completed" },
      ],
    });
    await runtime.stop();
  });

  const tool = (id: string, runId: string, toolName: string, input: unknown, output: unknown) =>
    event("turn-item.updated", {
      type: "dynamic_tool",
      id,
      runId,
      status: "completed",
      toolName,
      input,
      output,
      updatedAt: later(1000),
    });
  const message = (id: string, fields: object) => event("message.updated", { id, ...fields });
  const delegated = (id: string, runId: string, startedAt: string) =>
    event("subagent.updated", {
      id,
      runId,
      parentNodeId: `root-${runId}`,
      childThreadId: "child-mcp",
      title: "One-click MCP setup",
      prompt: "Set it up",
      model: "claude-opus-5-5",
      status: "completed",
      progress: null,
      result: "Done.",
      startedAt,
      updatedAt: later(1000),
    });
  const threadOf = (
    upserts: Array<{ post: OutboundPost; threadTs: string | undefined }>,
    text: string,
  ) =>
    upserts.find(({ post }) => post.kind === "assistant" && post.markdown === text)?.threadTs;

  it("posts what a launched thread, a scheduled task or a watched PR reports in the thread that started it", async () => {
    const { runtime, dispatched, upserts, feed } = await setup();
    await runtime.handleMessage(direct("Run the MCP program", "200.000"));
    await feed(run("run-mcp", dispatched[0]!.messageId, "completed"));
    await feed(tool("t-1", "run-mcp", "mcp__t3-code__t3_thread_launch", {}, { content: '{"threadId":"owner-1"}' }));
    await feed(tool("t-2", "run-mcp", "t3-code.schedule_task", {}, { scheduledTaskId: "tick-1" }));
    await feed(
      tool("t-3", "run-mcp", "mcp__t3-code__watch_pull_request", { url: "https://github.com/acme/app/pull/316" }, {}),
    );

    // Someone starts another request; the thread, the task and the PR still report to the first.
    await runtime.handleMessage(direct("Write the docs", "300.000"));
    await feed(run("run-docs", dispatched[1]!.messageId, "completed"));
    const origins = {
      "m-owner": { senderThreadId: "owner-1" },
      "m-tick": { scheduledTaskId: "tick-1" },
      "m-pr": {
        notification: { source: { kind: "monitor" }, outcome: "completed", summary: "#316: checks passed" },
        text: "Update on pull request #316 (https://github.com/acme/app/pull/316), which T3 Code is watching:",
      },
    };
    for (const [id, fields] of Object.entries(origins)) {
      await feed(message(id, fields));
      await feed(run(`run-${id}`, id, "completed"));
      await feed(reply(`a-${id}`, `run-${id}`, `Report from ${id}`));
    }
    await settle();
    for (const id of Object.keys(origins)) expect(threadOf(upserts, `Report from ${id}`)).toBe("200.000");
    await runtime.stop();
  });

  it("posts a follow-up to a subagent, sent while handling other work, in the subagent's thread", async () => {
    const { runtime, dispatched, upserts, feed } = await setup();
    await runtime.handleMessage(direct("Give me an update on MCP", "200.000"));
    await feed(run("run-mcp", dispatched[0]!.messageId, "completed"));
    await feed(delegated("task-1", "run-mcp", "2026-10-29T05:31:00.000Z"));
    await runtime.handleMessage(direct("Add Memberful to the compare page", "300.000"));
    await feed(run("run-compare", dispatched[1]!.messageId, "completed"));

    // Handling the compare request's wake-up, the orchestrator sends the MCP subagent a follow-up.
    await feed(delegated("task-2", "run-compare", "2026-10-29T06:05:00.000Z"));
    await feed(
      message("m-wake", {
        delegatedCompletion: { parentRunId: "run-compare", generation: 1, taskIds: ["task-2"] },
      }),
    );
    await feed(run("run-wake", "m-wake", "completed"));
    await feed(reply("a-wake", "run-wake", "PR #310 is ready"));
    await settle();
    expect(threadOf(upserts, "PR #310 is ready")).toBe("200.000");
    const cards = upserts.filter(({ post }) => post.kind === "subagents");
    expect(new Set(cards.map(({ threadTs }) => threadTs))).toEqual(new Set(["200.000"]));
    await runtime.stop();
  });
});
