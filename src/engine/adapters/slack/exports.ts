import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import * as Path from "node:path";
import type { ConversationRef } from "../../core/types.ts";

export function exportDirectory(conversation: ConversationRef) {
  const root = process.env.T3_SLACK_EXPORT_DIR;
  const { id, threadTs } = conversation;
  if (!root || !Path.isAbsolute(root) || !/^[CDG][A-Z0-9]+$/.test(id) ||
      !threadTs || !/^\d+\.\d+$/.test(threadTs)) return undefined;
  return Path.join(root, id, threadTs);
}

export function exportHint(conversation: ConversationRef) {
  const dir = exportDirectory(conversation);
  return dir
    ? [`For Slack CSV, Markdown or PNG downloads, create ${dir} and save only requested exports directly there. Link them in your final answer as [label](absolute-path) for automatic upload. Pass this directory to delegates.`]
    : [];
}

// Only assistant links are eligible. The core renderer already holds back incomplete links.
export function extractExports(markdown: string) {
  const paths = new Set<string>();
  const text = markdown.replace(
    /!?\[([^\]]*)\]\(\s*<?(?:file:\/\/)?(\/(?!\/)[^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/gi,
    (match, label: string, target: string) => {
      let path: string;
      try {
        path = decodeURIComponent(target.split(/[?#]/)[0]!);
      } catch {
        return label || "Invalid file link";
      }
      if (!/\.(csv|md)$/i.test(path)) return match;
      paths.add(path);
      return label.replace(/^download\s+(?:the\s+)?/i, "") || "File";
    },
  );
  return { markdown: text, paths: [...paths] };
}

// The core takes local media links out of the text first, so a PNG export arrives as an image.
export function exportImages(dir: string, images: ReadonlyArray<{ readonly path?: string }>) {
  return images.flatMap(({ path }) =>
    path !== undefined && Path.dirname(path) === dir && /\.png$/i.test(path) ? [path] : []);
}

// Reject the whole batch before calling Slack if any file is outside this thread or unsafe.
export async function readExports(dir: string, paths: string[]) {
  if (paths.length > 10 || await realpath(dir) !== dir) throw new Error("Invalid export directory or count");
  let remaining = 20 * 1024 * 1024;
  const uploads = [];
  for (const path of paths) {
    const filename = Path.basename(path);
    if (Path.join(dir, filename) !== path || filename.startsWith(".") ||
        /[\x00-\x1f\\]/.test(filename) || !/\.(csv|md|png)$/i.test(filename)) {
      throw new Error("Invalid export path");
    }
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > remaining) {
        throw new Error("Invalid export file or size");
      }
      const file = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(file);
      if (bytesRead !== stat.size) throw new Error("Incomplete export");
      remaining -= stat.size;
      uploads.push({ filename, file });
    } finally {
      await handle.close();
    }
  }
  return uploads;
}
