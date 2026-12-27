import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// Windows has no process groups, and an orphaned grandchild loses its parent link,
// so tree walks (taskkill /T) miss it. Instead a tiny helper puts itself in a Job
// Object with KILL_ON_JOB_CLOSE and launches the CLI inside it. Every descendant
// inherits the job, so terminating the helper, or the helper exiting after the CLI
// does, kills the whole tree, orphans included.
const source = String.raw`
using System; using System.Runtime.InteropServices; using System.Text;
public static class PaseoJob {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr h, int c, ref Ext i, int l);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref Startup si, out ProcInfo pi);
  [DllImport("msvcrt.dll")] static extern IntPtr _get_osfhandle(int fd);
  struct Basic { public long A, B; public uint LimitFlags; public UIntPtr C, D; public uint E; public UIntPtr F; public uint G, H; }
  struct Io { public ulong A, B, C, D, E, F; }
  struct Ext { public Basic Basic; public Io Io; public UIntPtr P1, P2, P3, P4; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Startup { public int cb; public string Reserved, Desktop, Title; public int X, Y, W, H, CX, CY, Fill, Flags; public short Show, Reserved2Len; public IntPtr Reserved2, In, Out, Err; }
  struct ProcInfo { public IntPtr Process, Thread; public int Pid, Tid; }
  public static int Main() {
    var job = CreateJobObject(IntPtr.Zero, null);
    var info = new Ext(); info.Basic.LimitFlags = 0x2000;
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(info)) || !AssignProcessToJobObject(job, GetCurrentProcess()))
      return ${0x2330};
    var si = new Startup(); si.cb = Marshal.SizeOf(si); si.Flags = 0x100;
    si.In = _get_osfhandle(3); si.Out = _get_osfhandle(4); si.Err = _get_osfhandle(5);
    var sentinel = _get_osfhandle(6);
    foreach (var h in new[] { si.In, si.Out, si.Err, sentinel }) if (h == new IntPtr(-1)) return ${0x2330};
    var cmd = new StringBuilder(Environment.GetEnvironmentVariable("PASEO_JOB_CMDLINE"));
    Environment.SetEnvironmentVariable("PASEO_JOB_CMDLINE", null);
    ProcInfo pi;
    var started = CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, null, ref si, out pi);
    CloseHandle(si.In); CloseHandle(si.Out); CloseHandle(si.Err); CloseHandle(sentinel);
    if (!started) return ${0x2331};
    CloseHandle(pi.Thread);
    WaitForSingleObject(pi.Process, 0xFFFFFFFF);
    uint code; GetExitCodeProcess(pi.Process, out code);
    return (int)code;
  }
}`;
export const JOB_SETUP_FAILED = 0x2330;
export const JOB_START_FAILED = 0x2331;
const COMPILE_TIMEOUT_MS = 60_000;
export class WindowsHelperError extends Error {
  override readonly name = "WindowsHelperError";
}
const failure = (reason: string) =>
  new WindowsHelperError(
    `Failed to prepare Windows process cleanup (Job Object helper ${reason}).`,
  );

function compileWithPowerShell(out: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Add-Type -TypeDefinition $env:PASEO_JOB_SRC -OutputAssembly $env:PASEO_JOB_OUT -OutputType ConsoleApplication",
      ],
      {
        env: { ...process.env, PASEO_JOB_SRC: source, PASEO_JOB_OUT: out },
        windowsHide: true,
        timeout: COMPILE_TIMEOUT_MS,
      },
      (error) =>
        error
          ? reject(
              failure(
                error.killed
                  ? `compile timed out after ${COMPILE_TIMEOUT_MS / 1000}s`
                  : "compile failed; check PowerShell Add-Type policy",
              ),
            )
          : resolvePromise(),
    );
  });
}

function systemDirectory(get: () => string | undefined) {
  try {
    const base = get()?.trim();
    if (base && isAbsolute(base) && statSync(base).isDirectory())
      return realpathSync(base);
  } catch {
    /* try next */
  }
  return undefined;
}

export function helperDirectory(
  local = process.env.LOCALAPPDATA,
  home = homedir,
) {
  const base = systemDirectory(() => local);
  if (base) return join(base, "antigravity-provider", "helpers");
  const profile = systemDirectory(home);
  if (profile)
    return join(profile, ".cache", "antigravity-provider", "helpers");
  const temp = systemDirectory(tmpdir);
  if (!temp) throw failure("no usable cache directory");
  return join(temp, "antigravity-provider-helpers");
}

function ensureDirectory(dir: string) {
  const parent = dirname(dir);
  if (parent !== dir) ensureDirectory(parent);
  let stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    stat = lstatSync(dir);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw failure("unsafe cache directory");
}

function regular(filePath: string) {
  const stat = lstatSync(filePath, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1))
    throw failure("unsafe cache entry");
  return stat;
}

function digest(filePath: string) {
  const file = regular(filePath);
  if (!file || file.size < 2 || file.size > 4 * 1024 * 1024) return undefined;
  const bytes = readFileSync(filePath);
  if (bytes[0] === 0x4d && bytes[1] === 0x5a)
    return createHash("sha256").update(bytes).digest("hex");
  return undefined;
}

function valid(target: string) {
  const sidecar = target + ".sha256";
  const hash = digest(target);
  return (
    regular(sidecar)?.size === 64 && hash === readFileSync(sidecar, "utf8")
  );
}

function removeFile(filePath: string) {
  if (regular(filePath)) unlinkSync(filePath);
}

function sameLock(lockPath: string, expected: Stats) {
  const current = lstatSync(lockPath, { throwIfNoEntry: false });
  return (
    current &&
    !current.isSymbolicLink() &&
    current.isDirectory() &&
    current.dev === expected.dev &&
    current.ino === expected.ino &&
    current.mtimeMs === expected.mtimeMs
  );
}

export async function compileHelper(
  dir: string,
  deps = { compile: compileWithPowerShell, rename: renameSync },
): Promise<string> {
  dir = resolve(dir);
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const target = join(dir, `paseo-antigravity-job-${hash}.exe`);
  const lock = target + ".lock";
  const partial = join(dir, `paseo-antigravity-job-${randomUUID()}.exe`);
  const checksum = partial + ".sha256";
  try {
    ensureDirectory(dir);
    if (valid(target)) return target;
    const deadline = Date.now() + COMPILE_TIMEOUT_MS;
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "EEXIST" ||
          Date.now() >= deadline
        )
          throw failure("cache lock unavailable");
        const held = lstatSync(lock, { throwIfNoEntry: false });
        if (!held) continue;
        if (held.isSymbolicLink() || !held.isDirectory())
          throw failure("unsafe cache lock");
        if (Date.now() - held.mtimeMs > COMPILE_TIMEOUT_MS + 10_000) {
          try {
            if (sameLock(lock, held)) rmdirSync(lock);
          } catch (unlinkError) {
            if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT")
              throw failure("cache lock unavailable");
          }
          continue;
        }
        await sleep(50);
        ensureDirectory(dir);
        if (valid(target)) return target;
      }
    }
    const owned = lstatSync(lock);
    if (owned.isSymbolicLink() || !owned.isDirectory())
      throw failure("unsafe cache lock");
    try {
      if (valid(target)) return target;
      removeFile(target);
      removeFile(target + ".sha256");
      await deps.compile(partial);
      ensureDirectory(dir);
      if (!sameLock(lock, owned)) throw failure("cache lock changed");
      const sum = digest(partial);
      if (!sum) throw failure("compile produced no valid executable");
      if (valid(target)) return target;
      try {
        deps.rename(partial, target);
        if (digest(target) !== sum)
          throw failure("published executable mismatch");
        writeFileSync(checksum, sum, { flag: "wx", mode: 0o600 });
        regular(target + ".sha256");
        deps.rename(checksum, target + ".sha256");
      } catch (error) {
        if (error instanceof WindowsHelperError) throw error;
        if (!valid(target)) {
          const code = (error as NodeJS.ErrnoException).code;
          throw failure(
            `publish failed, ${code === "EACCES" || code === "EPERM" ? code : "unknown error"}`,
          );
        }
      }
      if (!valid(target)) throw failure("published checksum mismatch");
      return target;
    } finally {
      try {
        ensureDirectory(dir);
        try {
          removeFile(partial);
          removeFile(checksum);
        } finally {
          if (sameLock(lock, owned)) rmdirSync(lock);
        }
      } catch {
        /* best effort */
      }
    }
  } catch (error) {
    if (error instanceof WindowsHelperError) throw error;
    throw failure("cache access or compile failed");
  }
}

let ready: string | undefined;
let preparing: Promise<string> | undefined;

export function prepareWindowsHelper(): Promise<string> {
  return (preparing ??= compileHelper(helperDirectory()).then(
    (filePath) => {
      preparing = undefined;
      return (ready = filePath);
    },
    (error) => {
      ready = undefined;
      preparing = undefined;
      throw error;
    },
  ));
}

export function quoteWindowsArg(arg: string): string {
  if (arg && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function batchArg(arg: string) {
  if (/\\"/.test(arg))
    throw failure("unsupported backslash before quote in batch argument");
  const quoted = arg.replaceAll('"', '""').replace(/(\\+)$/, "$1$1");
  return '"' + quoted.replaceAll("%", "%%cd:~,%") + '"';
}

export function windowsCommandLine(
  command: string,
  args: readonly string[],
  comSpec = process.env.ComSpec,
) {
  const batch = /\.(?:cmd|bat)$/i.test(command);
  if (
    /[\r\n\0]/.test(command) ||
    args.some((arg) => (batch ? /[\r\n\0]/ : /\0/).test(arg))
  )
    throw failure("invalid command or argument");
  if (!batch) return [command, ...args].map(quoteWindowsArg).join(" ");
  const shell = comSpec?.trim();
  const cmd =
    shell && win32.isAbsolute(shell) && !/["\r\n\0]/.test(shell)
      ? shell
      : "cmd.exe";
  if (command.includes('"')) throw failure("invalid batch path");
  const line =
    quoteWindowsArg(cmd) +
    ' /e:on /v:off /d /s /c "' +
    [command, ...args].map(batchArg).join(" ") +
    '"';
  if (line.length > 8191) throw failure("batch command too long");
  return line;
}

export function windowsJobLaunch(command: string, args: readonly string[]) {
  if (!ready) throw failure("not prepared; await prepareWindowsHelper() first");
  try {
    ensureDirectory(dirname(ready));
    if (!valid(ready)) throw failure("cache changed");
  } catch {
    throw failure("cache changed before launch");
  }
  return {
    command: ready,
    args: [] as string[],
    env: { PASEO_JOB_CMDLINE: windowsCommandLine(command, args) },
  };
}
