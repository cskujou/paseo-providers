import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  spawnProcess,
  terminateProcess,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageDetail,
  type UsageReport,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { AcpClient } from "./internal/acp-client.js";
import {
  AntigravityError,
  providerError,
  logDiagnostic,
} from "./internal/diagnostics.js";
import { stopProcessGroup } from "./internal/process-group.js";
import { DEFAULT_PROVIDER_ID } from "./internal/provider-config.js";
import type {
  UsageSettingsSnapshot,
  UsageSettingsStore,
} from "./internal/settings-store.js";

const usageInputSchema = z
  .object({
    home: z.string().min(1),
    antigravityHome: z.string().min(1).optional(),
  })
  .strict();

const quotaWindowSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  shortLabel: z.string(),
  summary: z.boolean().optional(),
  usedPct: z.number().min(0).max(100).nullable(),
  remainingPct: z.number().min(0).max(100).nullable(),
  resetsAt: z.string().nullable(),
  note: z.string().nullable(),
});

const usageCliResponseSchema = z.object({
  status: z.string(),
  error: z.string().optional(),
  response: z.string().optional(),
  command: z
    .object({
      name: z.literal("usage"),
      data: z.object({
        groups: z.array(
          z.object({
            name: z.string(),
            buckets: z.array(
              z.object({
                id: z.string().min(1),
                name: z.string(),
                window: z.string(),
                remaining_fraction: z.number().min(0).max(1).nullish(),
                reset_time: z.string().nullish(),
                disabled: z.boolean().optional(),
              }),
            ),
          }),
        ),
      }),
    })
    .optional(),
});

const usageFailureResponseSchema = z.object({
  status: z.literal("ERROR"),
  error: z.string().nullish(),
  response: z.string().nullish(),
});

function usageJson(stdout: unknown): unknown {
  if (typeof stdout !== "string") return undefined;
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

type UsageFailureClassification =
  | { kind: "error"; message: string }
  | { kind: "unavailable"; report: UsageReport };

function classifyUsageFailure(
  value: unknown,
): UsageFailureClassification | undefined {
  const parsed = usageFailureResponseSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const detail = `${parsed.data.error ?? ""}\n${parsed.data.response ?? ""}`;
  if (
    /\bnot (?:currently )?available in your location\b|\bnot eligible\b|\blocation is not supported\b/i.test(
      detail,
    )
  ) {
    return {
      kind: "error",
      message:
        "Headless agy /usage was rejected by its account/location eligibility check. Interactive /usage may behave differently; this does not by itself mean you are signed out.",
    };
  }
  if (/\bGEMINI_API_KEY\b|\bapi[ _-]?key\b/i.test(detail)) {
    return {
      kind: "unavailable",
      report: unavailable({
        kind: "no_quota",
        detail:
          "Antigravity reports quota only for Google sign-in. API key billing has no subscription quota.",
      }),
    };
  }
  if (
    /\bauthentication required\b|\bnot (?:logged|signed) in\b|\bplease (?:log|sign) in\b|\blogin required\b/i.test(
      detail,
    )
  ) {
    return {
      kind: "error",
      message:
        "Antigravity usage requires sign-in. Run agy in a terminal on this host and complete sign-in.",
    };
  }
  return undefined;
}

function directoryArgs(args: readonly string[]): string[] {
  return args.flatMap((arg, index) =>
    /^(--app[-_]data[-_]dir|--gemini[-_]dir|--cli_dir_name)(=|$)/.test(arg)
      ? [arg, ...(arg.includes("=") ? [] : [args[index + 1] ?? ""])]
      : [],
  );
}

function resetTime(value: string | null | undefined): string | null {
  const timestamp = value == null ? NaN : Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? value! : null;
}

function formatWindowLabel(name: string, window: string): string {
  if (window.trim().toLowerCase() === "5h") return "5h";
  return name.trim().replace(/(?:\s+Limit)?\s+Remaining$/i, "");
}

function shortWindow(window: string): string {
  const trimmed = window.trim();
  const normalized = trimmed.toLowerCase();
  if (normalized === "weekly") return "wk";
  if (normalized === "monthly") return "mo";
  return trimmed;
}

function formatGroupLabel(name: string): string {
  return name
    .trim()
    .replace(/(?:^|\s+)models$/i, "")
    .trim();
}

function formatShortLabel(groupLabel: string, window: string): string {
  const period = shortWindow(window);
  return groupLabel ? `${groupLabel} ${period}` : period;
}

function isAllowedSnapshot(snapshot: UsageSettingsSnapshot): boolean {
  return snapshot.status === "ready" && snapshot.values.enabled;
}

function blockedReport(snapshot: UsageSettingsSnapshot | null): UsageReport {
  if (snapshot === null) {
    return unavailable({
      kind: "no_quota",
      detail: "Antigravity plan-quota usage source was stopped.",
    });
  }
  if (snapshot.status === "ready") {
    return unavailable({
      kind: "no_quota",
      detail:
        "Plan-quota usage queries are disabled in Antigravity plugin settings.",
    });
  }
  return {
    status: "error",
    error:
      "Antigravity plan-quota settings could not be verified. Open Antigravity plugin settings to reload or reset defaults.",
  };
}

export interface UsageOptions {
  settingsStore?: UsageSettingsStore;
  timeoutMs?: number;
  killGraceMs?: number;
}

type CancelReason = "disabled" | "disposed";

interface ActiveRun {
  cancel(reason: CancelReason): void;
}

type RunCommandResult =
  | { cancelled: CancelReason }
  | { cancelled: null; stdout: string; exitCode: number | null };

const DEFAULT_USAGE_TIMEOUT_MS = 18_000;
const DEFAULT_USAGE_KILL_GRACE_MS = 500;
const DEFAULT_USAGE_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const cachedUsageSchema = z.object({
  email: z.string().optional(),
  tierName: z.string().optional(),
  tierId: z.string().optional(),
  observedAtMs: z.number().nonnegative(),
  windows: z.array(quotaWindowSchema),
});
type QuotaWindowSnapshot = z.infer<typeof quotaWindowSchema>;
type CachedUsageSnapshot = z.infer<typeof cachedUsageSchema>;

const PTY_USAGE_PYTHON_SCRIPT = `
import pty, os, time, select, sys, fcntl, struct, termios, signal, json

cmd = sys.argv[1:]
if not cmd:
    cmd = ["agy"]

pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.execvp(cmd[0], cmd)
else:
    winsize = struct.pack("HHHH", 80, 120, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    out = b""
    start = time.time()
    stage = 0
    stage_time = start
    failure = None
    while time.time() - start < 14.0:
        r, _, _ = select.select([fd], [], [], 0.15)
        if r:
            try:
                data = os.read(fd, 8192)
                if not data:
                    break
                out = (out + data)[-512 * 1024:]
            except OSError:
                break
        now = time.time()
        if stage == 0 and (b"Do you trust" in out or b"trust the contents" in out):
            failure = "workspace_trust_required"
            break
        if stage == 0 and b"for shortcuts" in out:
            os.write(fd, b"\\x1b")
            stage = 1
            stage_time = now
        elif stage == 1 and now - stage_time > 0.35:
            os.write(fd, b"/usage")
            stage = 2
            stage_time = now
        elif stage == 2 and now - stage_time > 0.35:
            os.write(fd, b"\\r")
            stage = 3
            stage_time = now
        elif stage == 3:
            tail = out.split(b"CLAUDE AND GPT MODELS")[-1] if b"CLAUDE AND GPT MODELS" in out else b""
            if b"Quota available" in tail or tail.count(b"%") >= 2:
                if now - stage_time > 0.6:
                    break
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    deadline = time.time() + 1.0
    while time.time() < deadline:
        ended, _ = os.waitpid(pid, os.WNOHANG)
        if ended:
            break
        time.sleep(0.05)
    else:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
        os.waitpid(pid, 0)
    try:
        os.close(fd)
    except OSError:
        pass
    sys.stdout.write(json.dumps({"output": out.decode("utf-8", "replace"), "stage": stage, "failure": failure}))
`;

function resolveHome(env?: Record<string, string | undefined>): string {
  return env?.HOME?.trim() || env?.USERPROFILE?.trim() || os.homedir();
}

function resolveAntigravityHome(
  env?: Record<string, string | undefined>,
): string | undefined {
  const value = env?.ANTIGRAVITY_HOME?.trim();
  return value ? path.resolve(value) : undefined;
}

function locatorKey(home: string, antigravityHome?: string): string {
  return antigravityHome ? `${home}\0${antigravityHome}` : home;
}

function cacheFilePath(home: string, antigravityHome?: string): string {
  if (antigravityHome) {
    return path.join(antigravityHome, "paseo-usage-cache.json");
  }
  return path.join(
    home,
    ".gemini",
    "antigravity-cli",
    "paseo-usage-cache.json",
  );
}

function hasAntigravityState(home: string, antigravityHome?: string): boolean {
  if (antigravityHome) {
    return existsSync(antigravityHome);
  }
  return (
    existsSync(path.join(home, ".gemini", "antigravity-cli")) ||
    existsSync(path.join(home, ".gemini", "antigravity"))
  );
}

/* oxlint-disable no-control-regex -- PTY output contains ANSI terminal control bytes. */
function stripAnsi(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;:?]*m/g, "")
    .replace(/\x1b\[\d*C/g, " ")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "\n")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/* oxlint-enable no-control-regex */
function parseRefreshDurationMs(note: string | null): number | null {
  if (!note) return null;
  const match = /Refreshes\s+in\s+(.+)/i.exec(note);
  if (!match) return null;
  const body = match[1]!;
  let totalMs = 0;
  let matchedAny = false;
  for (const [regex, unitMs] of [
    [/(\d+)\s*d(?:ays?)?\b/i, 86400_000],
    [/(\d+)\s*h(?:ours?|r|rs)?\b/i, 3600_000],
    [/(\d+)\s*m(?:in(?:ute)?s?)?\b/i, 60_000],
    [/(\d+)\s*s(?:ec(?:ond)?s?)?\b/i, 1_000],
  ] as const) {
    const m = regex.exec(body);
    if (m) {
      totalMs += Number(m[1]) * unitMs;
      matchedAny = true;
    }
  }
  return matchedAny && totalMs > 0 ? totalMs : null;
}

export function parsePtyUsageOutput(
  rawOutput: string,
  observedAtMs = Date.now(),
): { email?: string; tierName?: string; windows: QuotaWindowSnapshot[] } {
  const clean = stripAnsi(rawOutput);
  const lines = clean
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let email: string | undefined;
  let tierName: string | undefined;
  let currentGroup: "gemini" | "claude_gpt" | null = null;
  let currentPeriod: "weekly" | "five_hour" | null = null;
  let lastWindowId: string | null = null;
  const byId = new Map<string, QuotaWindowSnapshot>();

  for (const line of lines) {
    const accountMatch = /Account:\s*([^\s]+@[^\s]+)/i.exec(line);
    if (accountMatch) {
      email = accountMatch[1]!.trim();
    }

    const tierMatch = /\((Google AI [^)\r\n]+)\)/i.exec(line);
    if (tierMatch) {
      tierName = tierMatch[1]!.trim();
    }

    if (/GEMINI\s+MODELS/i.test(line)) {
      currentGroup = "gemini";
      currentPeriod = null;
      lastWindowId = null;
      continue;
    }
    if (/CLAUDE\s+AND\s+GPT\s+MODELS/i.test(line)) {
      currentGroup = "claude_gpt";
      currentPeriod = null;
      lastWindowId = null;
      continue;
    }

    if (/Weekly\s+Limit/i.test(line)) {
      currentPeriod = "weekly";
      lastWindowId = null;
      continue;
    }
    if (/Five\s+Hour\s+Limit/i.test(line)) {
      currentPeriod = "five_hour";
      lastWindowId = null;
      continue;
    }

    const pctMatch =
      /(?:Remaining:\s*)?(\d+(?:\.\d+)?)%\s*(?:\(([^)]+)\))?/i.exec(line);
    if (pctMatch && currentGroup && currentPeriod) {
      const remainingPct = Number(Number(pctMatch[1]).toFixed(2));
      const usedPct = Number(Math.max(0, 100 - remainingPct).toFixed(2));
      const inlineNote = pctMatch[2]?.trim() ?? null;
      const refreshMs = parseRefreshDurationMs(inlineNote);
      const resetsAt =
        refreshMs !== null
          ? new Date(observedAtMs + refreshMs).toISOString()
          : null;

      const groupLabel = currentGroup === "gemini" ? "Gemini" : "Claude & GPT";
      const groupShort = currentGroup === "gemini" ? "Gemini" : "Claude/GPT";
      const periodLabel = currentPeriod === "five_hour" ? "5-hour" : "Weekly";
      const periodShort = currentPeriod === "five_hour" ? "5h" : "wk";
      const id = `${currentGroup}:${currentPeriod}`;

      byId.set(id, {
        id,
        label: `${groupLabel} · ${periodLabel}`,
        shortLabel: `${groupShort} ${periodShort}`,
        usedPct,
        remainingPct,
        resetsAt,
        note: inlineNote,
      });
      lastWindowId = id;
      currentPeriod = null;
      continue;
    }

    if (lastWindowId) {
      const noteMatch =
        /^(Refreshes\s+in\s+[0-9dhms\s]+|Quota\s+available)/i.exec(line);
      if (noteMatch) {
        const win = byId.get(lastWindowId);
        if (win) {
          const note = noteMatch[1]!.trim();
          const refreshMs = parseRefreshDurationMs(note);
          win.note = note;
          if (refreshMs !== null) {
            win.resetsAt = new Date(observedAtMs + refreshMs).toISOString();
          }
        }
        lastWindowId = null;
      }
    }
  }

  const orderedIds = [
    "gemini:five_hour",
    "gemini:weekly",
    "claude_gpt:five_hour",
    "claude_gpt:weekly",
  ];
  const windows: QuotaWindowSnapshot[] = [];
  for (const id of orderedIds) {
    const win = byId.get(id);
    if (win) windows.push(win);
  }
  for (const [id, win] of byId.entries()) {
    if (!orderedIds.includes(id)) windows.push(win);
  }

  return { email, tierName, windows };
}

export class AntigravityUsage {
  private readonly launches = new Map<string, ProviderLaunch>();
  private readonly activeRuns = new Set<ActiveRun>();
  private readonly settingsStore?: UsageSettingsStore;
  private readonly unsubscribeSettings?: () => void;
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;
  private generation = 1;
  private lastAllowed: boolean;
  private closed = false;
  private readonly memoryCache = new Map<string, CachedUsageSnapshot>();
  private readonly inflightProbes = new Map<
    string,
    Promise<CachedUsageSnapshot | { unavailable: UsageReport }>
  >();

  constructor(options?: UsageOptions) {
    this.settingsStore = options?.settingsStore;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
    this.killGraceMs = options?.killGraceMs ?? DEFAULT_USAGE_KILL_GRACE_MS;
    this.lastAllowed = this.settingsStore
      ? isAllowedSnapshot(this.settingsStore.get())
      : true;

    if (this.settingsStore) {
      this.unsubscribeSettings = this.settingsStore.onChange((snapshot) => {
        if (this.closed) return;
        const allowed = isAllowedSnapshot(snapshot);
        if (allowed === this.lastAllowed) return;
        this.lastAllowed = allowed;
        this.generation++;
        if (!allowed) {
          this.cancelActiveRuns("disabled");
        }
      });
    }
  }

  private cancelActiveRuns(reason: CancelReason): void {
    for (const run of Array.from(this.activeRuns)) {
      try {
        run.cancel(reason);
      } catch {
        // Isolate cancellation failures across concurrent runs.
      }
    }
  }

  private async ensureSettingsLoaded(): Promise<void> {
    if (this.closed || !this.settingsStore) return;
    await this.settingsStore.ready();
  }

  private currentSnapshotSync(): UsageSettingsSnapshot | null {
    if (this.closed) return null;
    if (!this.settingsStore)
      return { status: "ready", values: { enabled: true } };
    return this.settingsStore.get();
  }

  remember(launch: ProviderLaunch): {
    home: string;
    antigravityHome?: string;
  } {
    const home = resolveHome(launch.env);
    const antigravityHome = resolveAntigravityHome(launch.env);
    this.launches.set(locatorKey(home, antigravityHome), launch);
    return antigravityHome ? { home, antigravityHome } : { home };
  }

  recordTier(
    env: Record<string, string | undefined>,
    tierName?: string,
    tierId?: string,
  ): void {
    if (!tierName || this.closed) return;
    const home = resolveHome(env);
    const antigravityHome = resolveAntigravityHome(env);
    const key = locatorKey(home, antigravityHome);
    const existing = this.memoryCache.get(key);
    const updated: CachedUsageSnapshot = {
      email: existing?.email,
      tierName,
      tierId: tierId ?? existing?.tierId,
      observedAtMs: existing?.observedAtMs ?? 0,
      windows: existing?.windows ?? [],
    };
    this.memoryCache.set(key, updated);
    void this.saveDiskCache(home, updated, antigravityHome);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.generation++;
    try {
      this.unsubscribeSettings?.();
    } catch {
      // Ignore cleanup failures during teardown.
    }
    this.cancelActiveRuns("disposed");
    await Promise.allSettled(this.inflightProbes.values());
    this.launches.clear();
    this.memoryCache.clear();
  }

  private runUsageCommand(
    command: string,
    args: string[],
    env: ProviderLaunch["env"],
    cwd?: string,
  ): Promise<RunCommandResult> {
    return new Promise<RunCommandResult>((resolve, reject) => {
      const useProcessGroup = process.platform !== "win32";
      let child: ReturnType<typeof spawnProcess>;
      try {
        child = spawnProcess(command, args, {
          cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: useProcessGroup,
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      let settled = false;
      let termination: "none" | "timeout" | "maxBuffer" | CancelReason = "none";
      let killing = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks: Buffer[] = [];

      const activeRun: ActiveRun = {
        cancel: (reason) => {
          if (settled || termination !== "none") return;
          termination = reason;
          void terminateAndSettle(() => finishResolve({ cancelled: reason }));
        },
      };
      this.activeRuns.add(activeRun);

      const cleanupTimersAndTracking = () => {
        clearTimeout(timer);
        this.activeRuns.delete(activeRun);
      };

      const finishResolve = (result: RunCommandResult) => {
        if (settled) return;
        settled = true;
        cleanupTimersAndTracking();
        resolve(result);
      };

      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanupTimersAndTracking();
        reject(error);
      };

      const terminateChildTree = async () => {
        if (killing) return;
        killing = true;
        try {
          if (useProcessGroup) {
            await stopProcessGroup(child.pid, this.killGraceMs);
          } else {
            await terminateProcess(child, "SIGKILL");
          }
        } catch {
          // Best-effort cleanup; final rejection uses our explicit reason.
        } finally {
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
      };

      const terminateAndSettle = async (onSettled: () => void) => {
        clearTimeout(timer);
        await terminateChildTree();
        onSettled();
      };

      const timer = setTimeout(() => {
        if (settled || termination !== "none") return;
        termination = "timeout";
        void terminateAndSettle(() =>
          finishReject(
            new AntigravityError(
              "Antigravity usage exceeded the 18-second timeout or was interrupted.",
              "QUOTA_TIMEOUT",
            ),
          ),
        );
      }, this.timeoutMs);
      timer.unref?.();

      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (settled || termination !== "none") return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        stdoutBytes += buf.byteLength;
        if (stdoutBytes > DEFAULT_USAGE_MAX_BUFFER_BYTES) {
          termination = "maxBuffer";
          void terminateAndSettle(() =>
            finishReject(
              new AntigravityError(
                "Antigravity usage output exceeded the size limit.",
                "QUOTA_OUTPUT_LIMIT",
              ),
            ),
          );
          return;
        }
        stdoutChunks.push(buf);
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (settled || termination !== "none") return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        stderrBytes += buf.byteLength;
        if (stderrBytes > DEFAULT_USAGE_MAX_BUFFER_BYTES) {
          termination = "maxBuffer";
          void terminateAndSettle(() =>
            finishReject(
              new AntigravityError(
                "Antigravity usage output exceeded the size limit.",
                "QUOTA_OUTPUT_LIMIT",
              ),
            ),
          );
        }
      });

      child.on("error", (error) => {
        if (settled) return;
        if (termination === "disabled" || termination === "disposed") {
          finishResolve({ cancelled: termination });
          return;
        }
        if (termination === "timeout") {
          finishReject(
            new AntigravityError(
              "Antigravity usage exceeded the 18-second timeout or was interrupted.",
              "QUOTA_TIMEOUT",
            ),
          );
          return;
        }
        if (termination === "maxBuffer") {
          finishReject(
            new AntigravityError(
              "Antigravity usage output exceeded the size limit.",
              "QUOTA_OUTPUT_LIMIT",
            ),
          );
          return;
        }
        finishReject(error instanceof Error ? error : new Error(String(error)));
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        if (termination === "disabled" || termination === "disposed") {
          finishResolve({ cancelled: termination });
          return;
        }
        if (termination === "timeout") {
          finishReject(
            new AntigravityError(
              "Antigravity usage exceeded the 18-second timeout or was interrupted.",
              "QUOTA_TIMEOUT",
            ),
          );
          return;
        }
        if (termination === "maxBuffer") {
          finishReject(
            new AntigravityError(
              "Antigravity usage output exceeded the size limit.",
              "QUOTA_OUTPUT_LIMIT",
            ),
          );
          return;
        }
        if (signal !== null) {
          finishReject(
            new AntigravityError(
              "Antigravity usage command was interrupted by a signal.",
              "QUOTA_SIGNALLED",
            ),
          );
          return;
        }
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        finishResolve({ cancelled: null, stdout, exitCode: code });
      });
    });
  }

  private async loadDiskCache(
    home: string,
    antigravityHome?: string,
  ): Promise<CachedUsageSnapshot | null> {
    const key = locatorKey(home, antigravityHome);
    const mem = this.memoryCache.get(key);
    if (mem && mem.windows.length > 0) return mem;
    const file = cacheFilePath(home, antigravityHome);
    if (!existsSync(file)) return mem ?? null;
    try {
      const raw = cachedUsageSchema.parse(
        JSON.parse(await readFile(file, "utf8")),
      );
      if (raw && typeof raw === "object" && Array.isArray(raw.windows)) {
        const merged: CachedUsageSnapshot = {
          email: raw.email ?? mem?.email,
          tierName: mem?.tierName ?? raw.tierName,
          tierId: mem?.tierId ?? raw.tierId,
          observedAtMs:
            typeof raw.observedAtMs === "number" ? raw.observedAtMs : 0,
          windows: raw.windows,
        };
        this.memoryCache.set(key, merged);
        return merged;
      }
    } catch {
      // Ignore corrupt cache
    }
    return mem ?? null;
  }

  private async saveDiskCache(
    home: string,
    snapshot: CachedUsageSnapshot,
    antigravityHome?: string,
  ): Promise<void> {
    const file = cacheFilePath(home, antigravityHome);
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(snapshot, null, 2), "utf8");
    } catch {
      // Non-fatal
    }
  }

  private resolveLaunchForHome(
    home: string,
    antigravityHome?: string,
  ): ProviderLaunch {
    const remembered = this.launches.get(locatorKey(home, antigravityHome));
    if (remembered) return remembered;
    const candidates = [
      path.join(home, ".local", "bin", "agy"),
      "/root/.local/bin/agy",
      "/usr/local/bin/agy",
    ];
    const command = candidates.find((c) => existsSync(c)) ?? "agy";
    const baseEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") baseEnv[k] = v;
    }
    baseEnv.HOME = home;
    if (antigravityHome) baseEnv.ANTIGRAVITY_HOME = antigravityHome;
    return { command, args: [], env: baseEnv };
  }

  private async probeTierViaAcp(launch: ProviderLaunch): Promise<{
    tierName?: string;
    tierId?: string;
  }> {
    const client = new AcpClient({
      launch,
      cwd: os.tmpdir(),
      startupTimeoutMs: 8000,
    });
    try {
      await client.initialize();
      const res = await client.request<Record<string, unknown>>(
        "session/new",
        { cwd: os.tmpdir(), mcpServers: [] },
        8000,
      );
      const sessionId =
        typeof res.sessionId === "string" ? res.sessionId : undefined;
      if (sessionId) {
        await client
          .request("session/close", { sessionId }, 2000)
          .catch(() => undefined);
      }
      const meta =
        typeof res._meta === "object" && res._meta !== null
          ? (res._meta as Record<string, unknown>)
          : undefined;
      const agyMeta =
        meta &&
        typeof meta.antigravity === "object" &&
        meta.antigravity !== null
          ? (meta.antigravity as Record<string, unknown>)
          : undefined;
      const tier =
        agyMeta && typeof agyMeta.tier === "object" && agyMeta.tier !== null
          ? (agyMeta.tier as Record<string, unknown>)
          : undefined;
      return {
        tierName: typeof tier?.name === "string" ? tier.name : undefined,
        tierId: typeof tier?.id === "string" ? tier.id : undefined,
      };
    } catch {
      return {};
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  private async probeLiveUsage(
    home: string,
    antigravityHome?: string,
  ): Promise<CachedUsageSnapshot | { unavailable: UsageReport }> {
    if (this.closed) throw new Error("Antigravity usage source is closed");
    const key = locatorKey(home, antigravityHome);
    const inflight = this.inflightProbes.get(key);
    if (inflight) return inflight;

    const promise = (async (): Promise<
      CachedUsageSnapshot | { unavailable: UsageReport }
    > => {
      const prior = await this.loadDiskCache(home, antigravityHome);
      const now = Date.now();
      if (
        prior &&
        prior.windows.length > 0 &&
        now - prior.observedAtMs < 15_000
      ) {
        return prior;
      }

      if (this.closed) throw new Error("Antigravity usage source is closed");
      const launch = this.resolveLaunchForHome(home, antigravityHome);
      if (directoryArgs(launch.args).length > 0) {
        throw new AntigravityError(
          "Usage queries with custom ACP data directories are not supported; no default account was queried.",
          "QUOTA_UNSUPPORTED_DIR",
        );
      }

      const acpIndex = launch.args.indexOf("acp");
      const prefixArgs =
        acpIndex >= 0 ? launch.args.slice(0, acpIndex) : launch.args;

      // Prefer official non-interactive JSON usage reporting before falling back to PTY scraping.
      let jsonWindows: QuotaWindowSnapshot[] | null = null;
      let observedAtMs = Date.now();
      try {
        const jsonRun = await this.runUsageCommand(
          launch.command,
          [...prefixArgs, "-p", "/usage", "--output-format", "json"],
          launch.env,
          home,
        );
        if (jsonRun.cancelled !== null) {
          return {
            unavailable: blockedReport(
              jsonRun.cancelled === "disposed"
                ? null
                : this.currentSnapshotSync(),
            ),
          };
        }
        const payload = usageJson(jsonRun.stdout);
        const failure = classifyUsageFailure(payload);
        if (failure) {
          if (failure.kind === "unavailable") {
            return { unavailable: failure.report };
          }
          throw new AntigravityError(failure.message, "QUOTA_CLI_REJECTED");
        }
        if (jsonRun.exitCode === 0 && payload !== undefined) {
          const data = usageCliResponseSchema.safeParse(payload);
          if (
            data.success &&
            data.data.status === "SUCCESS" &&
            data.data.command
          ) {
            observedAtMs = Date.now();
            const groups = data.data.command.data.groups;
            const includeGroup = groups.length > 1;
            jsonWindows = groups.flatMap((group) => {
              const groupLabel = formatGroupLabel(group.name);
              return group.buckets.flatMap((bucket) => {
                if (!bucket.disabled && bucket.remaining_fraction == null) {
                  return [];
                }
                const remainingPct = bucket.disabled
                  ? null
                  : Number((bucket.remaining_fraction! * 100).toFixed(2));
                const usedPct = bucket.disabled
                  ? null
                  : Number(Math.max(0, 100 - remainingPct!).toFixed(2));
                return [
                  {
                    id: bucket.id,
                    label: [
                      groupLabel,
                      formatWindowLabel(bucket.name, bucket.window),
                      bucket.disabled ? "Disabled" : null,
                    ]
                      .filter(Boolean)
                      .join(" · "),
                    shortLabel: formatShortLabel(
                      includeGroup ? groupLabel : "",
                      bucket.window,
                    ),
                    summary:
                      !bucket.disabled &&
                      bucket.window.trim().toLowerCase() === "weekly",
                    usedPct,
                    remainingPct,
                    resetsAt: bucket.disabled
                      ? null
                      : resetTime(bucket.reset_time),
                    note: bucket.disabled ? "Disabled" : null,
                  },
                ];
              });
            });
            if (jsonWindows.length === 0) {
              return {
                unavailable: unavailable({
                  kind: "no_quota",
                  detail: "No usage quota reported by agy",
                }),
              };
            }
          } else if (data.success && data.data.status !== "SUCCESS") {
            throw new AntigravityError(
              "Antigravity usage query was not successful.",
              "QUOTA_CLI_UNSUCCESSFUL",
            );
          }
        }
      } catch (error) {
        if (error instanceof AntigravityError) throw error;
        // Fall through to legacy PTY probe if JSON CLI invocation failed before parsing.
      }

      if (jsonWindows) {
        logDiagnostic("quota.refreshed", {
          mode: "json",
          windows: jsonWindows.length,
        });
        const snapshot: CachedUsageSnapshot = cachedUsageSchema.parse({
          email: prior?.email,
          tierName: prior?.tierName,
          tierId: prior?.tierId,
          observedAtMs,
          windows: jsonWindows,
        });
        if (this.closed) return snapshot;
        this.memoryCache.set(key, snapshot);
        await this.saveDiskCache(home, snapshot, antigravityHome);
        return snapshot;
      }

      let stdout: string;
      try {
        const result = await this.runUsageCommand(
          "python3",
          ["-c", PTY_USAGE_PYTHON_SCRIPT, launch.command, ...launch.args],
          launch.env,
          home,
        );
        if (result.cancelled !== null) {
          return {
            unavailable: blockedReport(
              result.cancelled === "disposed"
                ? null
                : this.currentSnapshotSync(),
            ),
          };
        }
        stdout = result.stdout;
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        const error = new AntigravityError(
          "Antigravity quota probe could not run: " + detail,
          "QUOTA_PROBE_FAILED",
        );
        logDiagnostic("quota.probe_failed", { stage: "process" }, error);
        throw error;
      }
      const probe = z
        .object({
          output: z.string(),
          stage: z.number().int().min(0).max(3),
          failure: z.string().nullable(),
        })
        .parse(JSON.parse(stdout));
      observedAtMs = Date.now();
      const parsed = parsePtyUsageOutput(probe.output, observedAtMs);
      if (parsed.windows.length === 0) {
        let message =
          "Antigravity /usage returned no quota windows; its output format may have changed.";
        let code = "QUOTA_OUTPUT_UNRECOGNIZED";
        if (probe.failure === "workspace_trust_required") {
          message =
            "Antigravity quota probe is waiting for trust approval in the account home directory. Open agy there and review the trust prompt; the provider will not approve it automatically.";
          code = "QUOTA_TRUST_REQUIRED";
        } else if (probe.stage < 3) {
          message =
            "Antigravity quota probe did not reach the /usage prompt. Open agy in the account home directory to review its startup screen.";
          code = "QUOTA_STARTUP_FAILED";
        }
        const error = new AntigravityError(message, code);
        logDiagnostic(
          "quota.probe_failed",
          { stage: probe.stage, outputBytes: probe.output.length },
          error,
        );
        throw error;
      }
      logDiagnostic("quota.refreshed", {
        mode: "pty",
        windows: parsed.windows.length,
      });
      const tierResult =
        parsed.tierName || prior?.tierName
          ? {
              tierName: parsed.tierName ?? prior?.tierName,
              tierId: prior?.tierId,
            }
          : await this.probeTierViaAcp(launch);

      const snapshot: CachedUsageSnapshot = cachedUsageSchema.parse({
        email: parsed.email ?? prior?.email,
        tierName: tierResult.tierName ?? prior?.tierName,
        tierId: tierResult.tierId ?? prior?.tierId,
        observedAtMs,
        windows: parsed.windows,
      });

      if (this.closed) return snapshot;
      this.memoryCache.set(key, snapshot);
      if (snapshot.windows.length > 0 || snapshot.email || snapshot.tierName) {
        await this.saveDiskCache(home, snapshot, antigravityHome);
      }
      return snapshot;
    })();

    this.inflightProbes.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inflightProbes.delete(key);
    }
  }

  registration(
    owner: { id: string; label?: string } = {
      id: DEFAULT_PROVIDER_ID,
      label: "Antigravity",
    },
  ): UsageSourceRegistration & {
    provider?: string;
    providers?: readonly string[];
    locatorEnvKeys?: readonly string[];
  } {
    const id = owner.id;
    const ownerLabel = owner.label ?? "Antigravity";
    return {
      id,
      label: ownerLabel,
      icon: "icon.svg",
      input: usageInputSchema,
      provider: id,
      providers: [id],
      locatorEnvKeys: ["ANTIGRAVITY_HOME"],
      discover: async (scope): Promise<UsageAccount[]> => {
        await this.ensureSettingsLoaded();
        const settingsSnapshot = this.currentSnapshotSync();
        if (!settingsSnapshot || !isAllowedSnapshot(settingsSnapshot)) {
          return [];
        }
        const targets = new Map<
          string,
          { home: string; antigravityHome?: string; directories: string[] }
        >();
        const addTarget = (
          home: string,
          antigravityHome?: string,
          directories: string[] = [],
        ) => {
          const key = locatorKey(home, antigravityHome);
          if (!targets.has(key)) {
            targets.set(key, { home, antigravityHome, directories });
          }
        };
        if (scope.kind === "global") {
          // Only the default provider probes during host-wide discovery; additional
          // configured clone providers discover through their own session launches.
          if (id !== DEFAULT_PROVIDER_ID) return [];
          const launchCandidate =
            "launch" in scope &&
            scope.launch &&
            typeof scope.launch === "object"
              ? (scope.launch as ProviderLaunch)
              : undefined;
          if (launchCandidate) {
            const remembered = this.remember(launchCandidate);
            addTarget(
              remembered.home,
              remembered.antigravityHome,
              directoryArgs(launchCandidate.args),
            );
          }
          for (const [key, launch] of this.launches.entries()) {
            const [home, antigravityHome] = key.split("\0");
            addTarget(
              home!,
              antigravityHome || undefined,
              directoryArgs(launch.args),
            );
          }
          const defaultHome = resolveHome();
          const defaultAgHome = resolveAntigravityHome(process.env);
          if (hasAntigravityState(defaultHome, defaultAgHome)) {
            addTarget(defaultHome, defaultAgHome);
          }
        } else {
          if (scope.provider !== id) return [];
          const launchCandidate =
            "launch" in scope &&
            scope.launch &&
            typeof scope.launch === "object"
              ? (scope.launch as ProviderLaunch)
              : undefined;
          if (launchCandidate) {
            const mergedLaunch: ProviderLaunch = {
              ...launchCandidate,
              env: { ...launchCandidate.env, ...scope.env },
            };
            const remembered = this.remember(mergedLaunch);
            addTarget(
              remembered.home,
              remembered.antigravityHome,
              directoryArgs(mergedLaunch.args),
            );
          } else {
            const sessionHome = resolveHome(scope.env);
            const sessionAgHome = resolveAntigravityHome(scope.env);
            const key = locatorKey(sessionHome, sessionAgHome);
            if (
              this.launches.has(key) ||
              hasAntigravityState(sessionHome, sessionAgHome)
            ) {
              addTarget(sessionHome, sessionAgHome);
            }
          }
        }

        const accounts: UsageAccount[] = [];
        for (const target of targets.values()) {
          let cached = await this.loadDiskCache(
            target.home,
            target.antigravityHome,
          );
          if (
            target.directories.length === 0 &&
            !cached?.email &&
            cached?.windows.length === 0
          ) {
            const live = await this.probeLiveUsage(
              target.home,
              target.antigravityHome,
            ).catch(() => cached);
            if (live && "windows" in live) cached = live;
          }
          const label = cached?.email || ownerLabel;
          const identityParts = [
            id,
            cached?.email ?? target.antigravityHome ?? target.home,
            ...(target.directories.length > 0 ? [target.directories] : []),
          ];
          const key = hashAccountKey(
            id === DEFAULT_PROVIDER_ID &&
              !target.antigravityHome &&
              target.directories.length === 0
              ? `antigravity:${cached?.email ?? target.home}`
              : JSON.stringify(identityParts),
          );
          accounts.push({
            key,
            label,
            input: target.antigravityHome
              ? { home: target.home, antigravityHome: target.antigravityHome }
              : { home: target.home },
          });
        }
        return accounts;
      },
      fetch: async (rawInput): Promise<UsageReport> => {
        await this.ensureSettingsLoaded();
        const startSnapshot = this.currentSnapshotSync();
        if (!startSnapshot || !isAllowedSnapshot(startSnapshot)) {
          return blockedReport(startSnapshot);
        }
        const startGeneration = this.generation;
        const { home, antigravityHome } = usageInputSchema.parse(rawInput);
        try {
          const result = await this.probeLiveUsage(home, antigravityHome);
          const endSnapshot = this.currentSnapshotSync();
          if (
            this.closed ||
            this.generation !== startGeneration ||
            !endSnapshot ||
            !isAllowedSnapshot(endSnapshot)
          ) {
            return blockedReport(
              this.closed
                ? null
                : !endSnapshot || !isAllowedSnapshot(endSnapshot)
                  ? endSnapshot
                  : { status: "ready", values: { enabled: false } },
            );
          }
          if ("unavailable" in result) {
            return result.unavailable;
          }
          const snapshot = result;
          if (snapshot.windows.length === 0) {
            return unavailable({
              kind: "no_quota",
              detail:
                "No Antigravity quota reported. Ensure `agy` is signed in.",
            });
          }

          const windows: UsageWindow[] = snapshot.windows.map((w) =>
            windowFromUsedPct({
              id: w.id,
              label: w.label,
              shortLabel: w.shortLabel,
              summary: w.summary ?? true,
              utilizationPct: w.usedPct,
              resetsAt: w.resetsAt,
              tone: w.usedPct === null ? "default" : toneFromUsedPct(w.usedPct),
            }),
          );

          const details: UsageDetail[] = [
            {
              id: "observed_at",
              label: "Updated",
              value: new Date(snapshot.observedAtMs).toISOString(),
            },
          ];
          if (snapshot.email) {
            details.push({
              id: "account",
              label: "Account",
              value: snapshot.email,
            });
          }
          if (snapshot.tierName) {
            details.push({
              id: "tier",
              label: "Tier",
              value: snapshot.tierName,
            });
          }
          for (const w of snapshot.windows) {
            if (w.note) {
              details.push({
                id: `${w.id}:note`,
                label: `${w.shortLabel} status`,
                value: w.note,
              });
            }
          }

          return {
            status: "available",
            planLabel: snapshot.tierName ?? "Antigravity",
            windows,
            details,
          };
        } catch (error) {
          return {
            status: "error",
            error: providerError(error).message,
          };
        }
      },
    };
  }
}
