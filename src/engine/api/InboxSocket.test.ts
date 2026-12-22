import * as FS from "node:fs/promises";
import * as Http from "node:http";
import * as OS from "node:os";
import * as Path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { Engine } from "../Engine.ts";
import type { BotConfig, SecretStore } from "../store.ts";
import type { T3Client } from "../t3/T3Client.ts";
import { InboxSocket } from "./InboxSocket.ts";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function call(socketPath: string, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; body: any; }>((resolve, reject) => {
    const request = Http.request({ socketPath, method, path }, (response) => {
      let text = "";
      response.on("data", (chunk) => (text += chunk));
      response.on("end", () => resolve({ status: response.statusCode!, body: JSON.parse(text) }));
    });
    request.on("error", reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function setup() {
  const dataDir = await FS.mkdtemp(Path.join(OS.tmpdir(), "bridge-inbox-"));
  cleanups.push(() => FS.rm(dataDir, { recursive: true, force: true }));
  const secrets: SecretStore = { get: async () => null, set: async () => {}, delete: async () => {} };
  const engine = new Engine({ dataDir, secrets, logSink: () => {} });
  await engine.config.load();
  const bot: BotConfig = {
    id: "bot-1",
    name: "Bot",
    platform: "slack",
    enabled: false,
    threadId: "home",
    instructions: "Be helpful",
    allowedUserIds: [],
    reminder: false,
    conversationMode: "per-thread",
    createdAt: "2026-11-01T00:00:00.000Z",
  };
  await engine.config.update((config) => ({ ...config, bots: [bot] }));
  const thread = (id: string) => ({ id, title: id, projectId: "p1", archivedAt: null, deletedAt: null, modelSelection: { instanceId: "claude", model: "m" } });
  const threads = [thread("home"), thread("open")];
  const launches: any[] = [];
  const commands: any[] = [];
  const projection: { runs: any[]; turnItems: any[] } = { runs: [], turnItems: [] };
  engine.t3 = {
    getShell: async () => ({ projects: [{ id: "p1", title: "P", workspaceRoot: "/w", defaultModelSelection: null }], threads }),
    launchThread: async (input: unknown) => {
      launches.push(input);
      threads.push(thread(`new-${launches.length}`));
      return { threadId: `new-${launches.length}` };
    },
    dispatch: async (command: unknown) => {
      commands.push(command);
      return { sequence: 1 };
    },
    getThreadProjection: async () => projection,
  } as unknown as T3Client;
  const socket = new InboxSocket(engine);
  const path = Path.join(dataDir, "inbox.sock");
  await socket.start(path);
  cleanups.push(() => socket.stop());
  return { path, launches, commands, projection };
}

describe("InboxSocket", () => {
  it("opens one thread for a message, also when the caller asks again", async () => {
    const { path, launches } = await setup();
    const ask = { messageId: "m1", title: "Late order", text: "Look at this" };
    const both = await Promise.all([call(path, "POST", "/ask", ask), call(path, "POST", "/ask", ask)]);
    const later = await call(path, "POST", "/ask", ask);

    expect([...both, later].map((reply) => reply.body)).toEqual(Array(3).fill({ threadId: "new-1" }));
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ title: "Late order", initialMessage: { messageId: "m1" } });
    expect(launches[0].initialMessage.text).toContain("Look at this");
  });

  it("continues an open thread and refuses one T3 no longer has", async () => {
    const { path, commands } = await setup();
    expect((await call(path, "POST", "/ask", { messageId: "m1", threadId: "open", text: "News" })).body).toEqual({ threadId: "open" });
    expect(commands).toMatchObject([{ type: "message.dispatch", threadId: "open", messageId: "m1", text: "News" }]);
    expect((await call(path, "POST", "/ask", { messageId: "m2", threadId: "gone", text: "News" })).status).toBe(404);
  });

  it("returns the last message of the run the asked message started, once it is over", async () => {
    const { path, projection } = await setup();
    await call(path, "POST", "/ask", { messageId: "m1", threadId: "open", text: "News" });
    const answer = async () => (await call(path, "GET", "/answer?messageId=m1")).body;

    expect(await answer()).toMatchObject({ state: "running", text: null });
    projection.runs = [{ id: "r0", userMessageId: "m0", status: "completed" }, { id: "r1", userMessageId: "m1", status: "running" }];
    projection.turnItems = [
      { type: "assistant_message", runId: "r1", text: "Checking" },
      { type: "assistant_message", runId: "r1", text: "Done" },
      { type: "assistant_message", runId: "r0", text: "Something else" },
    ];
    expect(await answer()).toMatchObject({ state: "running", text: null });
    projection.runs[1].status = "completed";
    expect(await answer()).toEqual({ threadId: "open", state: "completed", text: "Done" });
    projection.runs[1].status = "failed";
    expect(await answer()).toMatchObject({ state: "failed", text: null });
    expect((await call(path, "GET", "/answer?messageId=other")).status).toBe(404);
  });

  it("settles only threads it was asked about and offers nothing else", async () => {
    const { path, commands } = await setup();
    expect((await call(path, "POST", "/settle", { threadId: "open" })).status).toBe(404);
    await call(path, "POST", "/ask", { messageId: "m1", threadId: "open", text: "News" });
    expect((await call(path, "POST", "/settle", { threadId: "open" })).status).toBe(200);
    expect(commands.at(-1)).toMatchObject({ type: "thread.settle", threadId: "open" });
    for (const route of ["/api/status", "/api/bots", "/"]) expect((await call(path, "GET", route)).status).toBe(404);
    expect((await call(path, "POST", "/api/bots", {})).status).toBe(404);
  });

  it("is reachable by its owner and group only", async () => {
    const { path } = await setup();
    expect((await FS.stat(path)).mode & 0o777).toBe(0o660);
  });
});
