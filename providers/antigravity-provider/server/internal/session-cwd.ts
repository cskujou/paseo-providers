import { lstatSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

type StatPath = (path: string) => { isDirectory(): boolean };

/** Normalize ACP session summaries only; never rewrite persistence or history. */
export function normalizeSessionCwd(
  cwd: string,
  fs: { lstat: StatPath; stat: StatPath } = {
    lstat: lstatSync,
    stat: statSync,
  },
): string {
  if (
    /%(?:2f|5c|00)/i.test(cwd) ||
    cwd.includes("\0") ||
    cwd.split("/").some((segment) => {
      if (!/%2e/i.test(segment)) return false;
      const decoded = segment.replace(/%2e/gi, ".");
      return decoded === "." || decoded === "..";
    })
  )
    return cwd;

  if (/^file:/i.test(cwd)) {
    if (
      !/^file:(?:\/(?!\/)|\/\/(?:localhost)?\/)/i.test(cwd) ||
      /* oxlint-disable-next-line no-control-regex -- reject control bytes in file URIs */
      /[\\?#\u0000-\u0020]/.test(cwd)
    )
      return cwd;
    try {
      return fileURLToPath(cwd);
    } catch {
      return cwd;
    }
  }

  if (!isAbsolute(cwd) || !cwd.includes("%")) return cwd;
  let decoded: string;
  try {
    decoded = decodeURIComponent(cwd);
  } catch {
    return cwd;
  }
  if (decoded === cwd) return cwd;

  try {
    fs.lstat(cwd);
    return cwd;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") return cwd;
  }
  try {
    return fs.stat(decoded).isDirectory() ? decoded : cwd;
  } catch {
    return cwd;
  }
}

/** Cache only within one event: later lists must observe filesystem changes. */
export function normalizeSessionCwds<T extends { cwd: string }>(
  sessions: readonly T[],
  normalize: (cwd: string) => string = normalizeSessionCwd,
): T[] {
  const cache = new Map<string, string>();
  return sessions.map((session) => {
    let cwd = cache.get(session.cwd);
    if (cwd === undefined) {
      cwd = normalize(session.cwd);
      cache.set(session.cwd, cwd);
    }
    return { ...session, cwd };
  });
}
