import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

import {
  AntigravityError,
  diagnosticDetails,
  logDiagnostic,
} from "./diagnostics.js";
import type { AcpElicitationResponse } from "./elicitation.js";
import { stopProcessGroup } from "./process-group.js";
import { PromptSanitizer } from "./prompt-sanitize.js";
import { NativeToolCards } from "./subagent-definitions.js";
import { ToolResultMapper } from "./tool-results.js";
import { Watch } from "./watch.js";
import {
  JOB_SETUP_FAILED,
  JOB_START_FAILED,
  windowsJobLaunch,
} from "./windows-job.js";
import {
  DEFAULT_STEER_TIMEOUT_MS,
  WireSteer,
  type WireSteerInbound,
  type WireSteerResult,
} from "./wire-steer.js";

const permissionRequestSchema = z.object({
  sessionId: z.string().min(1),
  toolCall: z.record(z.string(), z.unknown()),
  options: z.array(
    z.object({
      optionId: z.string().min(1),
      name: z.string(),
      kind: z.enum([
        "allow_once",
        "allow_always",
        "reject_once",
        "reject_always",
      ]),
    }),
  ),
});
const sessionUpdateSchema = z.object({
  sessionId: z.string().min(1),
  update: z.record(z.string(), z.unknown()),
});
const frameSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).nullable().optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
      data: z.unknown().optional(),
    })
    .optional(),
});
export type AcpPermissionRequestParams = z.infer<
  typeof permissionRequestSchema
>;
export type AcpPermissionOption = AcpPermissionRequestParams["options"][number];
export type AcpSessionUpdateParams = z.infer<typeof sessionUpdateSchema>;
export interface AcpPermissionOutcome {
  outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
}
interface PendingRpc {
  method: string;
  sessionId?: string;
  resolve(result: unknown): void;
  reject(error: Error): void;
  timeoutMs: number | null;
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}
export interface AcpClientOptions {
  launch: ProviderLaunch;
  cwd?: string;
  env?: Record<string, string>;
  skipPermissions?: boolean;
  startupTimeoutMs?: number;
  useWindowsJob?: boolean;
  watch?: Watch;
  onStall?(turnId: string): void;
  onBlockedTurn?(turnId: string): void;
  mapIncomingFrame?(frame: Record<string, unknown>): Record<string, unknown>;
  onSessionUpdate?(params: AcpSessionUpdateParams): void | Promise<void>;
  onWireSteerHandoff?(sessionId: string, wireId: string): void;
  onPermissionRequest?(
    params: AcpPermissionRequestParams,
  ): Promise<AcpPermissionOutcome>;
  onElicitationRequest?(
    params: Record<string, unknown>,
  ): Promise<AcpElicitationResponse>;
  onExit?(error: AntigravityError): void;
}

export class AcpClient {
  private readonly child: ChildProcess;
  private readonly stdinStream: Writable;
  private readonly stdoutStream: Readable;
  private readonly stderrStream: Readable;
  private readonly sentinel?: Readable;
  private readonly useWindowsJob: boolean;
  private treeExited = false;
  private readonly pending = new Map<string | number, PendingRpc>();
  private readonly watchTimer: ReturnType<typeof setInterval> | null = null;
  private sequence = 0;
  private stderr = "";
  private failure: AntigravityError | null = null;
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private updateTail: Promise<void> = Promise.resolve();
  private readonly exited: Promise<void>;
  private readonly wireSteer: WireSteer;
  private readonly promptSanitizer = new PromptSanitizer();
  private readonly nativeCards = new NativeToolCards();
  private readonly toolResults = new ToolResultMapper();
  public readonly skipPermissions: boolean;
  public readonly watch?: Watch;
  public agentCapabilities: Record<string, unknown> = {};
  public agentVersion = "";

  constructor(private readonly options: AcpClientOptions) {
    const { launch, cwd, env } = options;
    this.skipPermissions = Boolean(options.skipPermissions);
    this.watch = options.watch;
    this.wireSteer = new WireSteer((sessionId, fromId, toId, now) =>
      this.watch
        ? this.watch.handoffPrompt(sessionId, fromId, toId, now)
        : true,
    );
    const acpArgs = this.skipPermissions
      ? [...launch.args, "acp", "--dangerously-skip-permissions"]
      : [...launch.args, "acp"];
    this.useWindowsJob =
      process.platform === "win32" && Boolean(options.useWindowsJob);
    if (this.useWindowsJob) {
      const run = windowsJobLaunch(launch.command, acpArgs);
      this.child = spawn(run.command, run.args, {
        env: { ...launch.env, ...env, ...run.env },
        cwd,
        shell: false,
        detached: false,
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore", "pipe", "pipe", "pipe", "pipe"],
      });
      const [stdin, stdout, stderr, sentinel] = this.child.stdio.slice(
        3,
        7,
      ) as [Writable, Readable, Readable, Readable];
      this.stdinStream = stdin;
      this.stdoutStream = stdout;
      this.stderrStream = stderr;
      this.sentinel = sentinel;
      const markTreeExited = () => {
        this.treeExited = true;
      };
      sentinel
        .once("end", markTreeExited)
        .once("close", markTreeExited)
        .once("error", markTreeExited)
        .resume();
    } else {
      const spawned = spawnProcess(launch.command, acpArgs, {
        env: { ...launch.env, ...env },
        cwd,
        stdio: "pipe",
        detached: process.platform !== "win32",
      });
      this.child = spawned;
      this.stdinStream = spawned.stdin;
      this.stdoutStream = spawned.stdout;
      this.stderrStream = spawned.stderr;
    }
    if (this.watch) {
      const watch = this.watch;
      const limits = watch.limits;
      const interval = Math.max(
        10,
        Math.min(
          500,
          limits.startup,
          limits.cancel,
          limits.quietDiag ?? 120_000,
          limits.stall ?? 300_000,
          limits.blockedNotice ?? 300_000,
        ),
      );
      let lastTick = Date.now();
      this.watchTimer = setInterval(() => {
        if (this.closing || this.failure) return;
        const now = Date.now();
        if (now - lastTick > interval + 5000 || now < lastTick) {
          watch.resume(now, lastTick);
          this.wireSteer.resume((at) =>
            (now < lastTick && at > now) || now - at > 5000 ? now : at,
          );
          this.rebasePendingTimers(now);
        }
        lastTick = now;
        const result = watch.check(now);
        const steerFailure = this.wireSteer.check(now);
        if (result.failure || steerFailure) {
          this.fail(
            new AntigravityError(
              result.failure ?? steerFailure!,
              "WATCH_TIMEOUT",
            ),
          );
        } else if (result.stall) {
          this.options.onStall?.(result.stall);
        } else if (result.blockedTurn && !this.treeExited) {
          this.options.onBlockedTurn?.(result.blockedTurn);
        }
      }, interval);
      this.watchTimer.unref?.();
    }
    logDiagnostic("acp.spawn", {
      pid: this.child.pid,
      skipPermissions: this.skipPermissions,
      useWindowsJob: this.useWindowsJob,
    });
    this.stderrStream.setEncoding("utf8");
    this.stderrStream.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-8192);
    });
    const lines = createInterface({ input: this.stdoutStream });
    lines.on("line", (line) => {
      if (!line.trim()) return;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        // Some CLI versions put diagnostic text on stdout.
        return;
      }
      if (this.closing || this.failure) return;
      try {
        this.handleFrame(frameSchema.parse(value));
      } catch (error) {
        this.fail(new AntigravityError(String(error), "INVALID_FRAME"));
      }
    });
    this.stdinStream.on("error", (error) => {
      if (!this.closing)
        this.fail(new AntigravityError(error.message, "TRANSPORT_ERROR"));
    });
    this.child.on("error", (error) => {
      this.fail(
        new AntigravityError(
          "Failed to spawn agy acp: " + error.message,
          "SPAWN_FAILED",
        ),
      );
    });
    this.exited = new Promise<void>((resolve) => {
      this.child.once("close", (code, signal) => {
        lines.close();
        const detail = this.stderr.trim();
        let message =
          detail ||
          "Antigravity ACP exited (" + (signal ?? code ?? "unknown") + ")";
        if (this.useWindowsJob && code === JOB_START_FAILED) {
          message =
            "Failed to start official agy; check Paseo's executable path.";
        } else if (this.useWindowsJob && code === JOB_SETUP_FAILED) {
          message =
            "Could not create a Windows Job Object; the CLI process tree cannot be managed.";
        }
        const error = new AntigravityError(
          message,
          "PROCESS_EXITED",
          diagnosticDetails({ exitCode: code, signal, stderr: detail }),
        );
        logDiagnostic(
          "acp.process_exit",
          {
            pid: this.child.pid,
            exitCode: code,
            signal,
            closing: this.closing,
          },
          this.closing ? undefined : error,
        );
        // Apply already-received text before publishing the terminal event.
        void this.updateTail.then(() => this.fail(error));
        resolve();
      });
    });
  }

  async initialize(): Promise<void> {
    const response = await this.request(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: { name: "paseo", version: "0.22.4" },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
        },
      },
      this.options.startupTimeoutMs ?? 15000,
    );
    const parsed = z
      .object({
        protocolVersion: z.literal(1),
        agentCapabilities: z.record(z.string(), z.unknown()).default({}),
        agentInfo: z.object({ version: z.string().optional() }).optional(),
      })
      .parse(response);
    this.agentCapabilities = parsed.agentCapabilities;
    this.agentVersion = parsed.agentInfo?.version ?? "";
    logDiagnostic("acp.initialized", {
      pid: this.child.pid,
      agentVersion: this.agentVersion,
    });
  }

  private armPendingTimer(
    id: string | number,
    method: string,
    timeoutMs: number,
  ): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      if (!this.pending.has(id)) return;
      const error = new AntigravityError(
        "Antigravity ACP " + method + " timed out",
        "TIMEOUT",
        diagnosticDetails({ method, requestId: id, timeoutMs }),
      );
      logDiagnostic(
        "acp.rpc_timeout",
        { pid: this.child.pid, method, requestId: id },
        error,
      );
      this.rejectOne(id, error);
    }, timeoutMs);
  }

  private rejectOne(id: string | number, error: Error): void {
    const item = this.pending.get(id);
    if (!item) return;
    this.pending.delete(id);
    if (item.timer) clearTimeout(item.timer);
    item.reject(error);
  }

  private rebasePendingTimers(now: number): void {
    for (const [id, pending] of this.pending.entries()) {
      if (!pending.timeoutMs || pending.timeoutMs <= 0) continue;
      if (pending.timer) clearTimeout(pending.timer);
      pending.startedAt = now;
      pending.timer = this.armPendingTimer(
        id,
        pending.method,
        pending.timeoutMs,
      );
    }
  }

  async request<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | null = 30000,
  ): Promise<T> {
    this.assertOpen();
    const id = ++this.sequence;
    const result = await new Promise<unknown>((resolve, reject) => {
      const timer =
        timeoutMs !== null && timeoutMs > 0
          ? this.armPendingTimer(id, method, timeoutMs)
          : null;
      this.pending.set(id, {
        method,
        sessionId:
          typeof params.sessionId === "string" ? params.sessionId : undefined,
        resolve,
        reject,
        timeoutMs,
        startedAt: Date.now(),
        timer,
      });
      void this.write({ jsonrpc: "2.0", id, method, params }).catch(
        (error: unknown) => {
          this.fail(new AntigravityError(String(error), "TRANSPORT_ERROR"));
        },
      );
    });
    return result as T;
  }

  async notify(method: string, params: Record<string, unknown>): Promise<void> {
    this.assertOpen();
    await this.write({ jsonrpc: "2.0", method, params });
  }

  canWireSteer(sessionId: string): boolean {
    if (this.closing || this.failure) return false;
    if (!this.wireSteer.canSteer(sessionId)) return false;
    if (this.watch?.replaying(sessionId)) return false;
    return true;
  }

  async steerPrompt(
    sessionId: string,
    prompt: readonly Record<string, unknown>[],
    timeoutMs = DEFAULT_STEER_TIMEOUT_MS,
  ): Promise<WireSteerResult> {
    if (this.closing || this.failure) {
      return { ok: false, error: "Antigravity ACP connection is closed." };
    }
    const sanitizedPrompt = this.promptSanitizer.sanitizePromptBlocks(
      sessionId,
      prompt,
    );
    const started = this.wireSteer.begin(sessionId, sanitizedPrompt, timeoutMs);
    if (!started.ok) return started;
    const timer = setTimeout(() => {
      const failure = this.wireSteer.check(Date.now());
      if (failure && !this.closing && !this.failure) {
        this.fail(new AntigravityError(failure, "WATCH_TIMEOUT"));
      }
    }, timeoutMs);
    timer.unref?.();
    void this.write(started.frame, { observeWatch: false }).catch(
      (error: unknown) => {
        this.wireSteer.failWrite(started.wireId, String(error));
        if (!this.closing) {
          this.fail(new AntigravityError(String(error), "TRANSPORT_ERROR"));
        }
      },
    );
    try {
      return await started.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  async drainUpdates(): Promise<void> {
    await this.updateTail;
    if (this.failure) throw this.failure;
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.promptSanitizer.clear();
    this.nativeCards.clear();
    this.toolResults.clear();
    this.watch?.dispose();
    this.wireSteer.close("Antigravity ACP closed");
    this.rejectPending(
      new AntigravityError("Antigravity ACP closed", "CLOSED"),
    );
    this.closePromise = this.finishClose();
    return this.closePromise;
  }

  private async finishClose(): Promise<void> {
    this.stdinStream.end();
    try {
      if (await this.exitsWithin(6000)) {
        await stopProcessGroup(this.child.pid, 250, () => this.treeExited);
        return;
      }
      if (process.platform === "win32" && !this.useWindowsJob) {
        await terminateProcess(this.child, "SIGTERM");
        if (await this.exitsWithin(1200)) {
          await terminateProcess(this.child, "SIGKILL");
          return;
        }
        await terminateProcess(this.child, "SIGKILL");
      } else {
        await stopProcessGroup(this.child.pid, 1200, () => this.treeExited);
      }
      if (!(await this.exitsWithin(1000))) {
        throw new AntigravityError(
          "Antigravity ACP did not close its streams",
          "CLOSE_TIMEOUT",
        );
      }
    } finally {
      this.sentinel?.destroy();
    }
  }

  private async exitsWithin(ms: number): Promise<boolean> {
    const controller = new AbortController();
    try {
      return await Promise.race([
        this.exited.then(() => true),
        delay(ms, false, { signal: controller.signal }),
      ]);
    } finally {
      controller.abort();
    }
  }

  private assertOpen(): void {
    if (this.failure) throw this.failure;
    if (this.closing)
      throw new AntigravityError(
        "Antigravity ACP connection is closing",
        "CLOSED",
      );
  }

  private write(
    frame: Record<string, unknown>,
    options: { observeWatch?: boolean } = {},
  ): Promise<void> {
    if (this.closing)
      return Promise.reject(
        new AntigravityError("Antigravity ACP closed", "CLOSED"),
      );
    const outbound = this.promptSanitizer.sanitizeOutbound(frame);
    const observeWatch = options.observeWatch !== false;
    if (observeWatch) {
      this.wireSteer.observeOutbound(outbound);
      this.watch?.observe(
        "out",
        outbound as unknown as AcpStreamMessage,
        Date.now(),
      );
    }
    const seq = this.watch?.activity.writeStart(outbound.method, Date.now());
    const params =
      outbound.params !== null &&
      typeof outbound.params === "object" &&
      !Array.isArray(outbound.params)
        ? (outbound.params as Record<string, unknown>)
        : undefined;
    const cancelWritten =
      this.watch &&
      outbound.method === "session/cancel" &&
      typeof params?.sessionId === "string"
        ? this.watch.beginCancelWrite(params.sessionId)
        : undefined;
    return new Promise((resolve, reject) => {
      this.stdinStream.write(JSON.stringify(outbound) + "\n", (error) => {
        if (seq !== undefined) {
          this.watch?.activity.writeEnd(seq, !error, Date.now());
        }
        if (!error && !this.closing) cancelWritten?.();
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private handleFrame(rawFrame: z.infer<typeof frameSchema>): void {
    const afterProxy = this.options.mapIncomingFrame
      ? this.options.mapIncomingFrame(
          rawFrame as unknown as Record<string, unknown>,
        )
      : (rawFrame as unknown as Record<string, unknown>);
    const afterNative = this.nativeCards.map(
      afterProxy as unknown as AcpStreamMessage,
    );
    this.promptSanitizer.observeInbound(afterNative);
    const mapped = this.toolResults.map(afterNative) as unknown as z.infer<
      typeof frameSchema
    >;
    if (
      mapped.method === "session/request_permission" &&
      mapped.params !== null &&
      typeof mapped.params === "object" &&
      !Array.isArray(mapped.params)
    ) {
      const toolCall = (mapped.params as { toolCall?: Record<string, unknown> })
        .toolCall;
      if (toolCall && toolCall.rawInput === undefined) {
        toolCall.rawInput = null;
      }
    }
    const now = Date.now();
    if (this.wireSteer.trackingSteer) {
      const steerFailure = this.wireSteer.check(now);
      if (steerFailure) {
        this.fail(new AntigravityError(steerFailure, "WATCH_TIMEOUT"));
        return;
      }
    }
    const frame = mapped;
    const id = frame.id;
    const method = frame.method;
    if (method && id !== undefined && id !== null) {
      this.watch?.observe("in", mapped as unknown as AcpStreamMessage, now);
      void this.updateTail
        .then(() => this.handleServerRequest(id, method, frame.params))
        .catch((error: unknown) => {
          if (!this.closing)
            this.fail(
              new AntigravityError(String(error), "CLIENT_REQUEST_FAILED"),
            );
        });
      return;
    }
    if (method) {
      this.watch?.observe("in", mapped as unknown as AcpStreamMessage, now);
      if (method !== "session/update" || !this.options.onSessionUpdate) return;
      const params = sessionUpdateSchema.parse(frame.params);
      this.updateTail = this.updateTail
        .then(async () => {
          if (!this.closing && !this.failure)
            await this.options.onSessionUpdate?.(params);
        })
        .catch((error: unknown) => {
          this.fail(new AntigravityError(String(error), "UPDATE_FAILED"));
        });
      return;
    }
    if (id === undefined || id === null) {
      this.watch?.observe("in", mapped as unknown as AcpStreamMessage, now);
      return;
    }
    this.applySteerInbound(
      this.wireSteer.inbound(mapped as unknown as AcpStreamMessage, now),
      id,
      frame,
      now,
    );
  }

  private applySteerInbound(
    step: WireSteerInbound,
    wireId: string | number,
    rawFrame: z.infer<typeof frameSchema>,
    now: number,
  ): void {
    if (step.retain) {
      this.watch?.retainSteer(
        step.retain.sessionId,
        step.retain.predecessorId,
        step.retain.wireId,
        now,
      );
    }
    if (step.handoff) {
      const { sessionId, wireId: nextWireId } = step.handoff;
      this.updateTail = this.updateTail.then(() => {
        if (!this.closing && !this.failure) {
          this.options.onWireSteerHandoff?.(sessionId, nextWireId);
        }
      });
    }
    if (step.watchFrame) {
      this.watch?.observe("in", step.watchFrame, now);
    }
    if (!step.swallow) {
      const targetId = step.settleCore ? step.settleCore.corePromptId : wireId;
      const targetFrame = step.settleCore
        ? (step.settleCore.frame as z.infer<typeof frameSchema>)
        : rawFrame;
      this.settlePendingResponse(targetId, targetFrame);
    }
    if (step.followUp) {
      this.applySteerInbound(step.followUp, wireId, rawFrame, now);
    }
  }

  private settlePendingResponse(
    id: string | number,
    frame: z.infer<typeof frameSchema>,
  ): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = null;
    void this.updateTail.then(() => {
      if (!this.pending.delete(id)) return;
      if (this.failure) pending.reject(this.failure);
      else if (frame.error) {
        const error = new AntigravityError(
          frame.error.message,
          "RPC_" + frame.error.code,
          diagnosticDetails({
            method: pending.method,
            requestId: id,
            rpcCode: frame.error.code,
            data: frame.error.data,
            stderr: this.stderr.trim(),
          }),
          frame.error.data,
        );
        logDiagnostic(
          "acp.rpc_failed",
          {
            pid: this.child.pid,
            sessionId: pending.sessionId,
            method: pending.method,
            requestId: id,
            rpcCode: frame.error.code,
          },
          error,
        );
        pending.reject(error);
      } else pending.resolve(frame.result);
    });
  }

  private async handleServerRequest(
    id: string | number,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (this.closing || this.failure) return;
    if (
      (method === "session/elicitation" || method === "elicitation/create") &&
      this.options.onElicitationRequest
    ) {
      const recordParams =
        params !== null && typeof params === "object" && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {};
      let result: AcpElicitationResponse;
      try {
        result = await this.options.onElicitationRequest(recordParams);
      } catch (error) {
        logDiagnostic(
          "acp.elicitation_request_failed",
          { pid: this.child.pid, method, requestId: id },
          error,
        );
        result = { action: "cancel" };
      }
      if (!this.closing && !this.failure) {
        await this.write({ jsonrpc: "2.0", id, result });
      }
      return;
    }
    if (
      method !== "session/request_permission" ||
      !this.options.onPermissionRequest
    ) {
      await this.write({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: "Unsupported client method: " + method,
        },
      });
      return;
    }
    let result: AcpPermissionOutcome;
    try {
      result = await this.options.onPermissionRequest(
        permissionRequestSchema.parse(params),
      );
    } catch (error) {
      logDiagnostic(
        "acp.client_request_failed",
        { pid: this.child.pid, method, requestId: id },
        error,
      );
      result = { outcome: { outcome: "cancelled" } };
    }
    if (!this.closing && !this.failure)
      await this.write({ jsonrpc: "2.0", id, result });
  }

  private rejectPending(error: AntigravityError): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private fail(error: AntigravityError): void {
    if (this.failure) return;
    this.failure = error;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.promptSanitizer.clear();
    this.nativeCards.clear();
    this.toolResults.clear();
    this.watch?.dispose();
    this.wireSteer.close(error.message);
    if (!this.closing)
      logDiagnostic("acp.transport_failed", { pid: this.child.pid }, error);
    this.rejectPending(error);
    if (!this.closing) {
      this.options.onExit?.(error);
      void this.close().catch((closeError: unknown) => {
        this.options.onExit?.(
          new AntigravityError(String(closeError), "CLOSE_FAILED"),
        );
      });
    }
  }
}
