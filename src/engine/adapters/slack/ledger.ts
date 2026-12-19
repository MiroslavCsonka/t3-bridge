import * as FS from "node:fs";
import * as Path from "node:path";

export type LedgerFields = Record<string, string | number | null>;

const TAIL_BYTES = 1_000_000;

export class Ledger {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    FS.mkdirSync(Path.dirname(file), { recursive: true, mode: 0o700 });
  }

  append(kind: "received" | "denied" | "status", event: string, fields: LedgerFields = {}): void {
    const line = JSON.stringify({ at: new Date().toISOString(), kind, event, ...fields });
    FS.appendFileSync(this.file, `${line}\n`, { mode: 0o600 });
  }

  recentEvents(limit: number): string[] {
    const events = new Set<string>();
    for (const line of this.tail().split("\n")) {
      const entry = parse(line);
      if (entry !== null && entry.kind !== "status") events.add(entry.event);
    }
    return [...events].slice(-limit);
  }

  threads(): Set<string> {
    const threads = new Set<string>();
    let text = "";
    try {
      text = FS.readFileSync(this.file, "utf8");
    } catch {
      return threads;
    }
    for (const line of text.split("\n")) {
      const entry = parse(line);
      if (entry?.kind === "received" && entry.channel !== undefined && entry.thread !== undefined)
        threads.add(`${entry.channel}:${entry.thread}`);
    }
    return threads;
  }

  private tail(): string {
    try {
      const { size } = FS.statSync(this.file);
      const length = Math.min(size, TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      const descriptor = FS.openSync(this.file, "r");
      try {
        FS.readSync(descriptor, buffer, 0, length, size - length);
      } finally {
        FS.closeSync(descriptor);
      }
      return buffer.toString("utf8");
    } catch {
      return "";
    }
  }
}

function parse(line: string): { kind: string; event: string; channel?: string; thread?: string } | null {
  try {
    const entry: unknown = JSON.parse(line);
    if (typeof entry !== "object" || entry === null) return null;
    const { kind, event, channel, thread } = entry as Record<string, unknown>;
    if (typeof kind !== "string" || typeof event !== "string") return null;
    return {
      kind,
      event,
      ...(typeof channel === "string" ? { channel } : {}),
      ...(typeof thread === "string" ? { thread } : {}),
    };
  } catch {
    return null;
  }
}
