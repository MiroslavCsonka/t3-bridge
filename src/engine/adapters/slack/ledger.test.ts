import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Ledger } from "./ledger.ts";

let dir = "";
beforeEach(() => {
  dir = FS.mkdtempSync(Path.join(OS.tmpdir(), "ledger-"));
});
afterEach(() => FS.rmSync(dir, { recursive: true, force: true }));

test("records one private line per entry without message text", () => {
  const file = Path.join(dir, "state", "requests.jsonl");
  const ledger = new Ledger(file);
  ledger.append("received", "C1:1.1", { channel: "C1", user: "U1", files: 0 });
  ledger.append("status", "C1:1.1", { status: "completed" });
  const lines = FS.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(lines.map(({ at, ...rest }) => rest)).toEqual([
    { kind: "received", event: "C1:1.1", channel: "C1", user: "U1", files: 0 },
    { kind: "status", event: "C1:1.1", status: "completed" },
  ]);
  expect(lines.every((line) => !Number.isNaN(Date.parse(line.at)))).toBe(true);
  expect(FS.statSync(file).mode & 0o777).toBe(0o600);
});

test("a new process recognises events seen before the restart", () => {
  const file = Path.join(dir, "requests.jsonl");
  const first = new Ledger(file);
  first.append("received", "C1:1.1");
  first.append("denied", "C1:2.2", { reason: "member" });
  first.append("status", "C1:9.9", { status: "running" });
  FS.appendFileSync(file, "not json\n{\"kind\":1}\n");
  expect(new Ledger(file).recentEvents(10)).toEqual(["C1:1.1", "C1:2.2"]);
});

test("reads only the end of a very large ledger", () => {
  const file = Path.join(dir, "requests.jsonl");
  const old = JSON.stringify({ at: "2026-01-01T00:00:00.000Z", kind: "received", event: "C1:old" });
  FS.writeFileSync(file, `${old}\n`.repeat(30_000));
  const ledger = new Ledger(file);
  ledger.append("received", "C1:new");
  expect(FS.statSync(file).size).toBeGreaterThan(1_500_000);
  expect(ledger.recentEvents(1000)).toEqual(["C1:old", "C1:new"]);
});

test("starts empty when the ledger cannot be read", () => {
  const file = Path.join(dir, "requests.jsonl");
  FS.mkdirSync(file);
  expect(new Ledger(file).recentEvents(10)).toEqual([]);
});

test("keeps only the newest events and tolerates a missing file", () => {
  const file = Path.join(dir, "requests.jsonl");
  const ledger = new Ledger(file);
  expect(ledger.recentEvents(5)).toEqual([]);
  for (let n = 1; n <= 30; n++) ledger.append("received", `C1:${n}`);
  expect(ledger.recentEvents(3)).toEqual(["C1:28", "C1:29", "C1:30"]);
});
