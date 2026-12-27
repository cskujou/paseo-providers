import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

export type ReadStatus = "ok" | "missing" | "error";

export function readFailure(error: unknown): "missing" | "error" {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT"
    ? "missing"
    : "error";
}

export function isSafeSessionId(id: string): boolean {
  return id.length > 0 && id !== "." && id !== ".." && !/[\\/:\0]/.test(id);
}

export interface ActivityFile {
  appDataDir: string;
  sessionId: string;
  filePath: string;
}

export function inSession({
  appDataDir,
  sessionId,
  filePath,
}: ActivityFile): boolean {
  if (!isSafeSessionId(sessionId) || !path.isAbsolute(filePath)) return false;
  const session = path.join(appDataDir, "brain", sessionId);
  return (
    filePath === path.resolve(filePath) &&
    filePath.startsWith(session + path.sep)
  );
}

// The launch-selected root may itself have a canonical alias (e.g. /tmp on macOS).
// Below it, require the exact directory chain, not even a link to a sibling session.
export async function openActivityFile(
  file: ActivityFile,
  signal?: AbortSignal,
) {
  if (!inSession(file)) throw new Error("Invalid activity path");
  signal?.throwIfAborted();
  if (!(await lstat(file.appDataDir)).isDirectory())
    throw new Error("Invalid activity root");
  signal?.throwIfAborted();
  const root = await realpath(file.appDataDir);
  signal?.throwIfAborted();
  const parts = path.relative(file.appDataDir, file.filePath).split(path.sep);
  let target = root;
  for (const part of parts.slice(0, -1)) {
    target = path.join(target, part);
    if (!(await lstat(target)).isDirectory())
      throw new Error("Invalid activity directory");
    signal?.throwIfAborted();
  }
  target = path.join(target, parts.at(-1)!);
  const before = await lstat(target);
  signal?.throwIfAborted();
  if (!before.isFile() || (await realpath(target)) !== target)
    throw new Error("Invalid activity file");
  signal?.throwIfAborted();
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    signal?.throwIfAborted();
    const info = await handle.stat();
    signal?.throwIfAborted();
    if (
      !info.isFile() ||
      info.dev !== before.dev ||
      info.ino !== before.ino ||
      (await realpath(target)) !== target
    ) {
      throw new Error("Activity file changed during open");
    }
    signal?.throwIfAborted();
    return { handle, info };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export const READ_CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;

// Incremental readers keep this state across polls; snapshot readers also flush at EOF.
export class JsonlLines {
  private parts: Buffer[] = [];
  private length = 0;

  constructor(private discarding = false) {}

  push(chunk: Buffer, onLine: (line: string) => void): void {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      if (!this.discarding) {
        this.length += end - start;
        if (this.length > MAX_LINE_BYTES) {
          this.discarding = true;
          this.parts = [];
        } else {
          this.parts.push(chunk.subarray(start, end));
        }
      }
      if (newline === -1) break;
      this.flush(onLine);
      start = newline + 1;
    }
  }

  flush(onLine: (line: string) => void): void {
    if (!this.discarding && this.length) {
      const line = Buffer.concat(this.parts, this.length)
        .toString("utf8")
        .replace(/\r$/, "");
      if (line) onLine(line);
    }
    this.parts = [];
    this.length = 0;
    this.discarding = false;
  }
}
