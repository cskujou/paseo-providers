import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";

type Id = string | number;

export type WireSteerResult =
  { ok: true; wireId: string } | { ok: false; error: string };

export interface WireSteerInbound {
  swallow: boolean;
  handoff?: { sessionId: string; wireId: string };
  settleCore?: { corePromptId: Id; frame: AcpStreamMessage };
  watchFrame?: AcpStreamMessage;
  followUp?: WireSteerInbound;
  retain?: { sessionId: string; predecessorId: Id; wireId: string };
}

interface PendingSteer {
  wireId: string;
  sessionId: string;
  predecessorId: Id;
  startedAt: number;
  timeoutMs: number;
  earlySteerFrame?: AcpStreamMessage;
  resolve?: (result: WireSteerResult) => void;
  stopping?: boolean;
  draining?: boolean;
}

export const DEFAULT_STEER_TIMEOUT_MS = 5_000;

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const hasError = (message: Record<string, unknown>): boolean =>
  "error" in message && message.error !== undefined;

function safeSteerError(error: unknown): string {
  const code = record(error).code;
  return typeof code === "number" && Number.isFinite(code)
    ? `Steer prompt rejected (code ${code}).`
    : "Steer prompt rejected.";
}

/**
 * Coordinates native wire steering for `agy acp` (>= 1.5.10 / 1.6.x), where
 * sending a second `session/prompt` on the same session without `session/cancel`
 * resolves the predecessor prompt with `end_turn` and transfers live stream
 * ownership to the new prompt while keeping background tasks and subagents alive.
 */
export class WireSteer {
  private sessionId?: string;
  private corePromptId?: Id;
  private ownerWireId?: Id;
  private seq = 0;
  private pending?: PendingSteer;

  constructor(
    private readonly handoff: (
      sessionId: string,
      fromId: Id,
      toId: Id,
      now: number,
    ) => boolean,
  ) {}

  get coreId(): Id | undefined {
    return this.corePromptId;
  }

  get ownerId(): Id | undefined {
    return this.ownerWireId;
  }

  get draining(): boolean {
    return Boolean(this.pending?.draining);
  }

  get trackingSteer(): boolean {
    return Boolean(this.pending) || this.ownerWireId !== this.corePromptId;
  }

  resume(rebase: (at: number) => number): void {
    if (this.pending) {
      this.pending.startedAt = rebase(this.pending.startedAt);
    }
  }

  check(now: number): string | undefined {
    const pending = this.pending;
    if (!pending || pending.stopping) return undefined;
    if (pending.resolve) {
      if (now - pending.startedAt >= pending.timeoutMs) {
        this.failReceipt(pending, "Steer prompt timed out.");
        pending.startedAt = now;
      }
    } else if (now - pending.startedAt >= DEFAULT_STEER_TIMEOUT_MS) {
      return "Antigravity could not confirm steer ownership; closed the session without resending.";
    }
    return undefined;
  }

  canSteer(nativeSessionId: string): boolean {
    if (this.pending) return false;
    if (this.sessionId !== nativeSessionId) return false;
    return this.corePromptId !== undefined && this.ownerWireId !== undefined;
  }

  hasPendingSteer(nativeSessionId: string): boolean {
    return this.pending?.sessionId === nativeSessionId;
  }

  observeOutbound(frame: Record<string, unknown>): void {
    const method = typeof frame.method === "string" ? frame.method : undefined;
    const id =
      typeof frame.id === "string" || typeof frame.id === "number"
        ? frame.id
        : undefined;
    const sid =
      typeof record(frame.params).sessionId === "string"
        ? (record(frame.params).sessionId as string)
        : undefined;
    if (method === "session/cancel" && sid) {
      if (this.pending?.sessionId === sid) {
        this.pending.stopping = true;
        this.failReceipt(this.pending, "Session was cancelled during steer.");
      }
      return;
    }
    if (
      (method === "session/load" || method === "session/resume") &&
      sid &&
      this.sessionId === sid
    ) {
      this.clearActive();
      return;
    }
    if (method === "session/prompt" && sid && id !== undefined) {
      this.sessionId = sid;
      this.corePromptId = id;
      this.ownerWireId = id;
    }
  }

  begin(
    nativeSessionId: string,
    prompt: readonly Record<string, unknown>[],
    timeoutMs: number = DEFAULT_STEER_TIMEOUT_MS,
  ):
    | {
        ok: true;
        wireId: string;
        frame: Record<string, unknown>;
        promise: Promise<WireSteerResult>;
      }
    | { ok: false; error: string } {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return { ok: false, error: "Invalid steer timeout." };
    }
    if (
      this.pending ||
      !this.sessionId ||
      this.sessionId !== nativeSessionId ||
      this.ownerWireId === undefined ||
      this.corePromptId === undefined
    ) {
      return { ok: false, error: "Wire steer is not available for this turn." };
    }
    const wireId = `agy-steer:${++this.seq}`;
    const predecessorId = this.ownerWireId;
    let resolve!: (result: WireSteerResult) => void;
    const promise = new Promise<WireSteerResult>((r) => {
      resolve = r;
    });
    const pending: PendingSteer = {
      wireId,
      sessionId: nativeSessionId,
      predecessorId,
      startedAt: Date.now(),
      timeoutMs,
      resolve,
    };
    this.pending = pending;
    const frame: Record<string, unknown> = {
      jsonrpc: "2.0",
      id: wireId,
      method: "session/prompt",
      params: { sessionId: nativeSessionId, prompt },
    };
    return { ok: true, wireId, frame, promise };
  }

  inbound(frame: AcpStreamMessage, now = Date.now()): WireSteerInbound {
    const m = record(frame);
    if (typeof m.method === "string") {
      return { swallow: false, watchFrame: frame };
    }
    const id =
      typeof m.id === "string" || typeof m.id === "number" ? m.id : undefined;
    if (id === undefined) {
      return { swallow: false, watchFrame: frame };
    }

    const pending = this.pending;
    if (pending) {
      if (id === pending.wireId) {
        if (!hasError(m) && typeof record(m.result).stopReason !== "string") {
          return { swallow: true };
        }
        if (pending.draining) {
          this.pending = undefined;
          return { swallow: true, watchFrame: frame };
        }
        if (hasError(m)) {
          this.pending = undefined;
          this.failReceipt(pending, safeSteerError(m.error));
          return { swallow: true };
        }
        // Out-of-order race: buffer until predecessor resolves so core settles once.
        pending.earlySteerFrame = frame;
        return { swallow: true };
      }
      if (!pending.draining && id === pending.predecessorId) {
        const stopReason = record(m.result).stopReason;
        if (!hasError(m) && stopReason === "end_turn") {
          if (
            !this.handoff(
              pending.sessionId,
              pending.predecessorId,
              pending.wireId,
              now,
            )
          ) {
            throw new Error(
              "Antigravity lost steer ownership; closing the session without resending.",
            );
          }
          this.pending = undefined;
          this.ownerWireId = pending.wireId;
          const result: WireSteerInbound = {
            swallow: true,
            handoff: { sessionId: pending.sessionId, wireId: pending.wireId },
          };
          pending.resolve?.({ ok: true, wireId: pending.wireId });
          if (pending.earlySteerFrame) {
            result.followUp = this.settleOwner(pending.earlySteerFrame);
          }
          return result;
        }
        const result = this.settleOwner(frame);
        if (pending.earlySteerFrame) {
          this.pending = undefined;
        } else {
          pending.draining = true;
          if (pending.resolve) pending.startedAt = now;
          const { sessionId, predecessorId, wireId } = pending;
          result.retain = { sessionId, predecessorId, wireId };
        }
        this.failReceipt(
          pending,
          stopReason === "cancelled"
            ? "Active prompt was cancelled during steer."
            : "Active prompt failed during steer.",
        );
        return result;
      }
    }

    if (this.ownerWireId !== undefined && id === this.ownerWireId) {
      return this.settleOwner(frame);
    }
    return { swallow: false, watchFrame: frame };
  }

  failWrite(wireId: string, error: string): void {
    if (this.pending?.wireId !== wireId) return;
    const pending = this.pending;
    this.pending = undefined;
    this.failReceipt(pending, error);
  }

  close(error = "Antigravity connection is closed."): void {
    if (this.pending) {
      this.failReceipt(this.pending, error);
      this.pending = undefined;
    }
    this.clearActive();
  }

  private settleOwner(frame: AcpStreamMessage): WireSteerInbound {
    const corePromptId = this.corePromptId!;
    this.clearActive();
    return {
      swallow: false,
      watchFrame: frame,
      settleCore: { corePromptId, frame },
    };
  }

  private failReceipt(pending: PendingSteer, error: string): void {
    pending.resolve?.({ ok: false, error });
    pending.resolve = undefined;
  }

  private clearActive(): void {
    this.sessionId = undefined;
    this.corePromptId = undefined;
    this.ownerWireId = undefined;
  }
}
