import { setTimeout as sleep } from "node:timers/promises";
import { performance } from "node:perf_hooks";

export interface GroupOps {
  signal(signal: NodeJS.Signals | 0): void;
  sleep(ms: number): Promise<void>;
  /** Monotonic elapsed time, not wall-clock time. */
  now(): number;
}
/** ESRCH is terminal: never signal that numeric group again after it has disappeared. */
export async function stopGroup(
  ops: GroupOps,
  graceMs = 1000,
): Promise<string | undefined> {
  let gone = false;
  const attempt = async (
    signal: NodeJS.Signals | 0,
  ): Promise<"ok" | "gone" | "denied"> => {
    if (gone) return "gone";
    for (let retry = 0; retry < 3; retry++) {
      try {
        ops.signal(signal);
        return "ok";
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ESRCH") {
          gone = true;
          return "gone";
        }
        if (code !== "EPERM") return "denied";
        // macOS can return EPERM until SIGCHLD has reaped an exited leader.
        if (retry < 2) await ops.sleep(25);
      }
    }
    return "denied";
  };
  if ((await attempt("SIGTERM")) === "gone") return;
  const until = ops.now() + Math.max(0, graceMs);
  while (ops.now() < until) {
    const state = await attempt(0);
    if (state === "gone") return;
    if (state === "denied") break;
    await ops.sleep(20);
  }
  // A failed graceful signal must not skip the force-stop attempt.
  if ((await attempt("SIGKILL")) === "denied")
    return "Could not confirm that the Antigravity process group exited (signal denied by OS). Check local process permissions.";
}
/**
 * `treeExited` is required on Windows: it reports that the CLI itself is gone (see
 * windows-job.ts), so cleanup resolves only after the tree exits, as on POSIX.
 */
export function stopProcessGroup(
  pid: number | undefined,
  graceMs = 1000,
  treeExited?: () => boolean,
) {
  return pid === undefined
    ? Promise.resolve(undefined)
    : stopGroup(
        {
          signal:
            process.platform === "win32"
              ? windowsSignal(pid, treeExited ?? (() => false))
              : (s) => {
                  process.kill(-pid, s);
                },
          sleep,
          now: () => performance.now(),
        },
        graceMs,
      );
}
// On Windows the pid is the Job Object helper (see windows-job.ts). Terminating it
// closes the job, which kills every descendant, including orphans. Windows has no
// graceful console signal, so SIGTERM and SIGKILL are both TerminateProcess. The
// kernel tears the job down asynchronously, so the group counts as gone only once
// `treeExited` confirms the CLI has exited, not when the helper has.
export function windowsSignal(
  pid: number,
  treeExited: () => boolean,
): GroupOps["signal"] {
  return (signal) => {
    if (signal !== 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    if (treeExited())
      throw Object.assign(new Error("Process tree exited."), { code: "ESRCH" });
  };
}
