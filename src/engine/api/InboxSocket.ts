import * as FS from "node:fs/promises";
import * as Http from "node:http";

import type { Engine } from "../Engine.ts";
import { HttpError, readBody, sendJson, statusOf } from "./ControlServer.ts";

/**
 * Lets another program on this computer talk to T3 threads through the bridge without the control
 * token, which would also let it read and change the bots. It offers asking, reading the answer,
 * announcing it in chat and settling, on a Unix socket: file permissions decide who may connect.
 */
export class InboxSocket {
  private server: Http.Server | null = null;
  private readonly engine: Engine;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  async start(path: string): Promise<void> {
    await FS.rm(path, { force: true });
    const server = Http.createServer((request, response) => void this.handle(request, response));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    await FS.chmod(path, 0o660);
    this.engine.log.info(`Inbox socket on ${path}`);
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server !== null) await new Promise((resolve) => server.close(resolve));
  }

  private async handle(request: Http.IncomingMessage, response: Http.ServerResponse) {
    try {
      const url = new URL(request.url ?? "/", "http://bridge.local");
      sendJson(response, 200, await this.route(request, url));
    } catch (error) {
      const status = statusOf(error);
      if (status === 500) this.engine.log.warn(`Inbox socket ${request.method} ${request.url}`, error);
      sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async route(request: Http.IncomingMessage, url: URL): Promise<unknown> {
    if (request.method === "GET" && url.pathname === "/answer")
      return this.engine.answer(url.searchParams.get("messageId") ?? "");
    if (request.method !== "POST") throw new HttpError(404, "No such route");
    const body = (await readBody(request)) as Record<string, unknown>;
    if (url.pathname === "/ask") return this.engine.ask(this.botId(body), body);
    if (url.pathname === "/announce") return this.engine.announce(this.botId(body), body);
    if (url.pathname === "/settle") {
      await this.engine.settle(String(body.threadId ?? ""));
      return { ok: true };
    }
    throw new HttpError(404, "No such route");
  }

  /** The bot named in the request, or the only one there is. */
  private botId(body: Record<string, unknown>): string {
    if (typeof body.botId === "string") return body.botId;
    const bots = this.engine.config.get().bots;
    if (bots.length !== 1) throw new HttpError(400, "Say which bot with botId.");
    return bots[0]!.id;
  }
}
