import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { Activity } from "./activity.js";
import { BackgroundTasks } from "./background-tasks.js";
import { BOARD_TOOLS } from "./board-tools.js";

export interface Limits {
  startup: number;
  cancel: number;
  quietDiag?: number;
  stall?: number;
  blockedNotice?: number;
}
export interface StallWatchConfig {
  enabled: boolean;
  stallMs: number;
}
export const defaults: Limits = {
  startup: 90_000,
  cancel: 5_000,
  stall: 300_000,
  blockedNotice: 300_000,
};
export type StopSource = "user" | "recovery";
type Id = string | number;
// Scalar metadata only; completed/failed count foreground tools, results includes detached tools.
interface Turn {
  turnId: string;
  nativeSessionId?: string;
  startedAt: number;
  responseAt?: number;
  stopReason?: string;
  errorCode?: number;
  canceled: boolean;
  stopTokens: Set<number>;
  userStopTokens: Set<number>;
  userStopped: boolean;
  wireCanceled: boolean;
  replaced: boolean;
  text: boolean;
  textSequence: number;
  trailingText: boolean;
  resumed: boolean;
  bareCompact?: boolean;
  compacted: boolean;
  results: number;
  completed: number;
  failed: number;
}
interface StopDelivery {
  owner?: Turn;
  written: boolean;
}
interface PendingStop {
  delivery: StopDelivery;
  source: StopSource;
  acknowledged: boolean;
  failed: boolean;
}
interface Call {
  method: string;
  session?: string;
  at: number;
  turn?: Turn;
}
interface Tool {
  status: string;
  detached: boolean;
  name?: string;
  kind?: string;
  turn?: Turn;
  textsAtStart?: number;
}
interface Session {
  prompts: Set<Id>;
  tools: Map<string, Tool>;
  approvals: Set<Id>;
  cancelPrompts: Map<Id, number>;
  cancelTools: Map<string, number>;
  cancelApprovals: Map<Id, number>;
  replay: boolean;
  retiredTools: Set<string>;
  messages: Map<string, Turn | "retired">;
  background: BackgroundTasks;
}
export type WatchResult = {
  failure?: string;
  stall?: string;
  blockedTurn?: string;
};
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function isBareCompactPrompt(prompt: unknown): boolean {
  if (!Array.isArray(prompt) || prompt.length === 0) return false;
  let text = "";
  for (const block of prompt) {
    const item = record(block);
    if (item.type !== "text" || typeof item.text !== "string") return false;
    text += item.text;
  }
  return text.trim() === "/compact";
}

/** One state per native session. Tool payloads are inspected only for background safety. */
export class Watch {
  private calls = new Map<Id, Call>();
  private sessions = new Map<string, Session>();
  /** True while `session/load` history for this native session is still being replayed. */
  replaying(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.replay === true;
  }
  private permissions = new Map<Id, string>();
  private stops = new Map<number, PendingStop>();
  turn?: Turn;
  private recoveryDisabled = false;
  private quietSince?: number;
  private stallReported = false;
  private blocked?: { compacting: boolean; reported: boolean };
  readonly activity: Activity;
  constructor(
    readonly limits: Limits = defaults,
    private readonly stallConfig?: () => StallWatchConfig,
  ) {
    this.activity = new Activity(limits.quietDiag);
  }
  private stallEnabled(): boolean {
    return this.stallConfig ? this.stallConfig().enabled : true;
  }
  private stallThresholdMs(): number {
    return this.stallConfig
      ? this.stallConfig().stallMs
      : (this.limits.stall ?? defaults.stall!);
  }
  private counts() {
    let openPrompts = 0,
      openTools = 0,
      approvals = 0;
    for (const s of this.sessions.values()) {
      if (s.replay) continue;
      openPrompts += s.prompts.size;
      openTools += [...s.tools.values()].filter((t) => !t.detached).length;
      approvals += s.approvals.size;
    }
    // Restored permissions count even during replay for Stop admission.
    return { openPrompts, openTools, approvals };
  }
  /** User input invalidates recovery immediately, before SDK admission/dispatch. */
  suspendRecovery() {
    this.recoveryDisabled = true;
    this.quietSince = undefined;
  }
  private safeWorkState() {
    return (
      this.stops.size === 0 &&
      [...this.sessions.values()].every(
        (s) =>
          !s.replay &&
          !s.background.size &&
          !s.cancelPrompts.size &&
          !s.cancelTools.size &&
          !s.cancelApprovals.size,
      )
    );
  }
  canContinue() {
    const c = this.counts();
    return (
      !this.turn &&
      this.safeWorkState() &&
      c.openPrompts === 0 &&
      c.openTools === 0 &&
      c.approvals === 0
    );
  }
  /** Return the unique open prompt wire id eligible for native wire steer, if any. */
  steerTarget(nativeSessionId?: string): Id | undefined {
    const t = this.turn;
    if (
      !t?.nativeSessionId ||
      t.canceled ||
      t.stopTokens.size ||
      this.stops.size
    )
      return undefined;
    const target = nativeSessionId ?? t.nativeSessionId;
    if (target !== t.nativeSessionId) return undefined;
    for (const s of this.sessions.values())
      if (
        s.replay ||
        s.cancelPrompts.size ||
        s.cancelTools.size ||
        s.cancelApprovals.size
      )
        return undefined;
    const c = this.counts();
    if (c.openPrompts !== 1 || c.approvals !== 0) return undefined;
    const s = this.sessions.get(target);
    if (!s || s.prompts.size !== 1) return undefined;
    return s.prompts.values().next().value;
  }
  /** Keep a still-unanswered steered RPC visible to Stop and canContinue() after predecessor fails. */
  retainSteer(sessionId: string, fromId: Id, wireId: Id, now: number): void {
    const s = this.sessions.get(sessionId);
    if (!s?.prompts.has(fromId) || this.calls.has(wireId)) return;
    this.calls.set(wireId, {
      method: "session/prompt",
      session: sessionId,
      at: now,
    });
    s.prompts.add(wireId);
    const cancelAt = s.cancelPrompts.get(fromId);
    if (cancelAt !== undefined) s.cancelPrompts.set(wireId, cancelAt);
  }
  /** Transfer active prompt tracking across a native wire steer without ending the turn. */
  handoffPrompt(sessionId: string, fromId: Id, toId: Id, now: number): boolean {
    const s = this.sessions.get(sessionId);
    const call = this.calls.get(fromId);
    if (
      !s ||
      !call ||
      call.method !== "session/prompt" ||
      call.session !== sessionId ||
      !s.prompts.has(fromId) ||
      this.calls.has(toId)
    )
      return false;
    this.calls.delete(fromId);
    this.calls.set(toId, call);
    s.prompts.delete(fromId);
    s.prompts.add(toId);
    const cancelAt = s.cancelPrompts.get(fromId);
    if (cancelAt !== undefined) {
      s.cancelPrompts.delete(fromId);
      s.cancelPrompts.set(toId, cancelAt);
    }
    if (this.turn) {
      this.turn.trailingText = false;
    }
    this.quietSince = undefined;
    this.activity.resetQuiet(now);
    this.reconcileRecovery(now);
    return true;
  }
  /** Authoritative per-turn wire progress; ignores replay, retired echoes, and prior-turn tools. */
  turnProgress(turnId: string): { resumed: boolean; progress: boolean } {
    const t = this.turn;
    if (!t || t.turnId !== turnId) return { resumed: false, progress: false };
    return { resumed: t.resumed, progress: t.text || t.results > 0 };
  }
  /** Closed, content-free reasons shared by the gate and quiet diagnostics. */
  private recoveryBlockReasons(): string[] {
    const reasons: string[] = [],
      t = this.turn,
      c = this.counts();
    if (!this.stallEnabled()) reasons.push("stall_disabled");
    if (!t) reasons.push("no_turn");
    else if (!t.nativeSessionId) reasons.push("no_native_session");
    // A response can mean deferred/steered work; interrupt may retire its runtime.
    if (t?.responseAt !== undefined) reasons.push("turn_responded");
    if (t?.canceled) reasons.push("turn_canceled");
    if (t?.stopTokens.size) reasons.push("turn_stop_pending");
    if (this.recoveryDisabled) reasons.push("recovery_disabled");
    if (c.openPrompts !== 1) reasons.push("open_prompts");
    if (c.openTools) reasons.push("open_tools");
    if (c.approvals) reasons.push("approvals");
    if (this.stops.size) reasons.push("pending_stop");
    const sessions = [...this.sessions.values()];
    if (sessions.some((s) => s.replay)) reasons.push("replay");
    if (sessions.some((s) => s.background.counts().turn))
      reasons.push("background_turn");
    if (sessions.some((s) => s.background.counts().transport))
      reasons.push("background_transport");
    if (
      sessions.some(
        (s) =>
          s.cancelPrompts.size || s.cancelTools.size || s.cancelApprovals.size,
      )
    )
      reasons.push("pending_cancel");
    return reasons;
  }
  private recoveryEligible() {
    return this.recoveryBlockReasons().length === 0;
  }
  private reconcileRecovery(now: number) {
    if (!this.recoveryEligible()) this.quietSince = undefined;
    else this.quietSince ??= now;
  }
  /** Re-evaluate recovery eligibility immediately after a runtime config change. */
  syncRecovery(now = Date.now()) {
    this.reconcileRecovery(now);
  }
  /** Allow re-checking stall on this turn when Recovery defers for a transient pending control request. */
  clearStallReported(turnId: string) {
    if (this.turn?.turnId === turnId) this.stallReported = false;
  }
  requestStop(
    now = Date.now(),
    source: StopSource = "user",
  ): number | undefined {
    const c = this.counts();
    const approvals = [...this.sessions.values()].some((s) => s.approvals.size);
    if (
      !this.turn &&
      !c.openPrompts &&
      !c.openTools &&
      !approvals &&
      !this.activity.hasPendingWrite
    )
      return;
    const token = this.activity.requestStop(now);
    // SDKs can coalesce concurrent interrupts into one cancel write. Join that
    // delivery only while a Stop for this exact turn is still outstanding.
    const delivery = [...this.stops.values()].find(
      (s) => s.delivery.owner === this.turn,
    )?.delivery ?? { owner: this.turn, written: false };
    this.stops.set(token, {
      delivery,
      source,
      acknowledged: false,
      failed: false,
    });
    this.turn?.stopTokens.add(token);
    if (source === "user") this.turn?.userStopTokens.add(token);
    return token;
  }
  /** SDK completion alone is not proof that its queued cancel reached the pipe. */
  acknowledgeStop(token: number, succeeded = true) {
    const stop = this.stops.get(token);
    if (!stop) return;
    stop.acknowledged = true;
    stop.failed ||= !succeeded;
    // A failed request still waits for delivery, but is no longer user-stop evidence.
    if (stop.failed) stop.delivery.owner?.userStopTokens.delete(token);
    if (stop.delivery.written) this.settleStop(token);
  }
  /** Credit only turns whose prompt preceded this cancel in the local wire queue. */
  beginCancelWrite(sessionId: string): () => void {
    const deliveries = new Set(
      [...this.stops.values()]
        .map((s) => s.delivery)
        // A queued new turn has an owner but no nativeSessionId yet. An old
        // activeInterrupt may acknowledge its Stop without sending a new cancel;
        // the old queued cancel must not discharge that new turn's deadline.
        // Ownerless Stops cover restored approvals / blocked writes after turn end.
        .filter((d) => !d.owner || d.owner.nativeSessionId === sessionId),
    );
    return () => {
      for (const delivery of deliveries) delivery.written = true;
      for (const [token, stop] of this.stops)
        if (stop.acknowledged && deliveries.has(stop.delivery))
          this.settleStop(token);
    };
  }
  /** Rejection or disposal may release a guard without a successful cancel write. */
  settleStop(
    token: number,
    rejected: boolean | "settled" | "rejected" | "disposed" = false,
  ) {
    const phase =
      typeof rejected === "boolean"
        ? rejected
          ? "rejected"
          : "settled"
        : rejected;
    const stop = this.stops.get(token),
      owner = stop?.delivery.owner;
    if (owner) {
      owner.stopTokens.delete(token);
      owner.userStopTokens.delete(token);
      // Rejection rolls back only this token, on the captured original turn.
      if (phase !== "rejected") owner.canceled = true;
      if (phase === "settled" && !stop.failed && stop.source === "user")
        owner.userStopped = true;
    }
    this.stops.delete(token);
    this.activity.settleStop(token, phase);
  }
  dispose() {
    // Preserve turn diagnostics until the SDK's late terminal events arrive.
    for (const token of this.stops.keys()) this.settleStop(token, "disposed");
    this.activity.clear();
    this.blocked = undefined;
  }
  endTurn(
    turnId: string,
    outcome: boolean | "completed" | "canceled" | "failed" = true,
  ) {
    if (this.turn?.turnId !== turnId) return;
    const normalized =
      typeof outcome === "boolean"
        ? outcome
          ? "completed"
          : "failed"
        : outcome;
    const t = this.turn,
      s = t.nativeSessionId ? this.sessions.get(t.nativeSessionId) : undefined;
    if (
      normalized === "completed" &&
      t.nativeSessionId &&
      t.stopReason === "end_turn" &&
      t.errorCode === undefined &&
      !t.canceled &&
      !t.stopTokens.size &&
      !t.replaced
    )
      s?.background.endTurn(turnId);
    // User cancellation only marks this generation for release on NEW user work.
    // Pending user tokens cover SDK turn-end arriving before request completion.
    if (
      normalized === "canceled" &&
      s &&
      t.stopReason === "cancelled" &&
      t.errorCode === undefined &&
      !t.replaced &&
      t.wireCanceled &&
      (t.userStopped || t.userStopTokens.size > 0) &&
      !s.prompts.size &&
      !s.approvals.size &&
      !s.cancelPrompts.size &&
      !s.cancelTools.size &&
      !s.cancelApprovals.size &&
      [...s.tools.values()].every((tool) => tool.detached)
    )
      s.background.endTurn(turnId);
    this.turn = undefined;
    this.quietSince = undefined;
    this.blocked = undefined;
    this.activity.end();
  }
  startTurn(turnId: string, now = Date.now()) {
    // Release only scopes marked by normal completion or clean USER cancellation.
    // Automatic cancellation alone cannot discharge its canceled scope.
    for (const s of this.sessions.values()) s.background.startTurn(turnId);
    this.activity.start(turnId, now);
    this.recoveryDisabled = false;
    this.quietSince = undefined;
    this.stallReported = false;
    this.blocked = { compacting: false, reported: false };
    this.turn = {
      turnId,
      startedAt: now,
      canceled: false,
      stopTokens: new Set(),
      userStopTokens: new Set(),
      userStopped: false,
      wireCanceled: false,
      replaced: false,
      text: false,
      textSequence: 0,
      trailingText: false,
      resumed: false,
      compacted: false,
      results: 0,
      completed: 0,
      failed: 0,
    };
  }
  private session(id: string): Session {
    let s = this.sessions.get(id);
    if (!s) {
      s = {
        prompts: new Set(),
        tools: new Map(),
        approvals: new Set(),
        cancelPrompts: new Map(),
        cancelTools: new Map(),
        cancelApprovals: new Map(),
        replay: false,
        retiredTools: new Set(),
        messages: new Map(),
        background: new BackgroundTasks(),
      };
      this.sessions.set(id, s);
    }
    return s;
  }
  private rememberMessage(s: Session, key: string, owner: Turn | "retired") {
    // Retain distinct message keys for the transport lifetime (like SDK message
    // tracking) without storing payloads; evicting would misclassify old echoes.
    if (!s.messages.has(key)) s.messages.set(key, owner);
  }
  private retireTool(s: Session, id: string) {
    s.tools.delete(id);
    s.cancelTools.delete(id);
    // Retain distinct retired tool IDs for the transport lifetime (without
    // payloads) so late echoes never re-enter live turn or progress tracking.
    s.retiredTools.add(id);
  }
  /** A completed turn can preserve background tools. Only actual tool terminal events retire them. */
  finishTool(id: string, now = Date.now()) {
    for (const s of this.sessions.values())
      if (!s.replay && s.tools.has(id)) this.retireTool(s, id);
    this.reconcileRecovery(now);
  }
  /** Reset pre-suspension clocks, including the final timer slice, but preserve fresh post-wake work. */
  resume(now: number, lastTick: number) {
    const rebase = (at: number) =>
      (now < lastTick && at > now) || now - at > 5000 ? now : at;
    this.activity.resume(rebase);
    if (this.quietSince !== undefined)
      this.quietSince = rebase(this.quietSince);
    for (const c of this.calls.values()) c.at = rebase(c.at);
    for (const s of this.sessions.values()) {
      for (const [id, at] of s.cancelPrompts)
        s.cancelPrompts.set(id, rebase(at));
      for (const [id, at] of s.cancelTools) s.cancelTools.set(id, rebase(at));
      for (const [id, at] of s.cancelApprovals)
        s.cancelApprovals.set(id, rebase(at));
    }
  }
  observe(direction: "out" | "in", frame: AcpStreamMessage, now: number): void {
    this.observeFrame(direction, frame, now);
    this.reconcileRecovery(now);
  }
  private observeFrame(
    direction: "out" | "in",
    frame: AcpStreamMessage,
    now: number,
  ): void {
    const m = frame as unknown as Record<string, unknown>;
    const id =
      typeof m.id === "string" || typeof m.id === "number" ? m.id : undefined;
    const p = record(m.params);
    const sid = typeof p.sessionId === "string" ? p.sessionId : undefined;
    if (direction === "out") {
      if (typeof m.method === "string" && id !== undefined) {
        this.calls.set(id, {
          method: m.method,
          session: sid,
          at: now,
          turn: m.method === "session/prompt" ? this.turn : undefined,
        });
        if (m.method === "session/load" && sid) this.session(sid).replay = true;
        if (m.method === "session/prompt" && sid) {
          if (this.turn) {
            this.turn.nativeSessionId = sid;
            const bareCompact = isBareCompactPrompt(p.prompt);
            this.turn.bareCompact =
              this.turn.bareCompact === undefined
                ? bareCompact
                : this.turn.bareCompact && bareCompact;
          }
          const s = this.session(sid);
          s.replay = false;
          s.prompts.add(id);
        }
      }
      if (m.method === "session/cancel" && sid) {
        if (this.turn?.nativeSessionId === sid) {
          this.turn.canceled = true;
          this.turn.wireCanceled = true;
        }
        const s = this.session(sid);
        // Snapshot only the targets that exist now. Repeated Stop keeps each old
        // target's first deadline; newly targeted work receives its own deadline.
        for (const id of s.prompts)
          if (!s.cancelPrompts.has(id)) s.cancelPrompts.set(id, now);
        for (const [id, tool] of s.tools)
          if (!tool.detached && !s.cancelTools.has(id))
            s.cancelTools.set(id, now);
        // Restored approvals may have no active prompt or live tool at all.
        for (const id of s.approvals)
          if (!s.cancelApprovals.has(id)) s.cancelApprovals.set(id, now);
      }
      if (!m.method && id !== undefined) {
        const session = this.permissions.get(id);
        if (session) {
          const s = this.session(session);
          s.approvals.delete(id);
          s.cancelApprovals.delete(id);
          this.permissions.delete(id);
        }
      }
      return;
    }
    if (!m.method && id !== undefined) {
      const call = this.calls.get(id);
      this.calls.delete(id);
      if (call?.method === "session/load" && call.session)
        this.session(call.session).replay = false;
      if (call?.method === "session/prompt" && call.session) {
        const s = this.session(call.session);
        s.prompts.delete(id);
        s.cancelPrompts.delete(id);
        if (call.turn === this.turn) this.activity.incoming("response", now);
        if (call.turn) {
          const t = call.turn,
            reason = record(m.result).stopReason;
          t.responseAt = now;
          t.stopReason = [
            "end_turn",
            "max_tokens",
            "max_turn_requests",
            "refusal",
            "cancelled",
          ].includes(String(reason))
            ? String(reason)
            : "unknown";
          const code = record(m.error).code;
          if (typeof code === "number") t.errorCode = code;
          console.log(
            "[antigravity:prompt-end]",
            JSON.stringify({
              ...turnMetadata(t),
              openTools: [...s.tools.values()].filter((t) => !t.detached)
                .length,
            }),
          );
        }
        // Tool and approval completion comes from explicit wire/SDK events, not
        // from a prompt's stop reason, which may coexist with other active work.
      }
    }
    // Both methods wait for user input. Track wire IDs, not toolCallId: several
    // forms can belong to one tool. The SDK owns validation/card mapping; even a
    // declined/unsupported session-scoped form stays guarded until its wire reply.
    // The shared reply/Stop paths above also settle JSON-RPC errors from older SDKs.
    if (
      (m.method === "session/request_permission" ||
        m.method === "session/elicitation" ||
        m.method === "elicitation/create") &&
      sid &&
      id !== undefined
    ) {
      const s = this.session(sid);
      s.approvals.add(id);
      const tool = record(p.toolCall);
      if (
        m.method === "session/request_permission" &&
        !s.replay &&
        typeof tool.toolCallId === "string"
      ) {
        const name =
          typeof tool.name === "string"
            ? tool.name
            : typeof tool.title === "string" &&
                [
                  "run_command",
                  "invoke_subagent",
                  "schedule",
                  ...BOARD_TOOLS,
                ].includes(tool.title)
              ? tool.title
              : undefined;
        const kind = typeof tool.kind === "string" ? tool.kind : undefined;
        s.background.observe(
          tool.toolCallId,
          name,
          tool,
          false,
          this.turn?.nativeSessionId === sid ? this.turn.turnId : undefined,
          kind,
        );
      }
      this.permissions.set(id, sid);
      if (!s.replay && this.turn?.nativeSessionId === sid)
        this.activity.incoming("permission", now);
    }
    if (m.method !== "session/update" || !sid) return;
    const u = record(p.update),
      s = this.session(sid);
    const priorTool =
      typeof u.toolCallId === "string" ? s.tools.get(u.toolCallId) : undefined;
    const name =
      typeof u.name === "string"
        ? u.name
        : (priorTool?.name ??
          (typeof u.title === "string" &&
          [
            "run_command",
            "invoke_subagent",
            "schedule",
            ...BOARD_TOOLS,
          ].includes(u.title)
            ? u.title
            : undefined));
    const kind = typeof u.kind === "string" ? u.kind : priorTool?.kind;
    const isTextOrThought =
      u.sessionUpdate === "agent_message_chunk" ||
      u.sessionUpdate === "agent_thought_chunk";
    const messageKey =
      isTextOrThought && typeof u.messageId === "string" && u.messageId
        ? `${u.sessionUpdate}\0${u.messageId}`
        : undefined;
    if (s.replay) {
      if (typeof u.toolCallId === "string") this.retireTool(s, u.toolCallId);
      if (messageKey) this.rememberMessage(s, messageKey, "retired");
      return;
    }
    if (
      typeof u.toolCallId === "string" &&
      (u.sessionUpdate === "tool_call" ||
        u.sessionUpdate === "tool_call_update") &&
      (!s.retiredTools.has(u.toolCallId) || s.background.has(u.toolCallId))
    ) {
      const terminal = ["completed", "failed", "cancelled"].includes(
        String(u.status),
      );
      s.background.observe(
        u.toolCallId,
        name,
        u,
        terminal,
        this.turn?.nativeSessionId === sid ? this.turn.turnId : undefined,
        kind,
      );
    }
    if (typeof u.toolCallId === "string" && s.retiredTools.has(u.toolCallId))
      return;
    const turn = this.turn?.nativeSessionId === sid ? this.turn : undefined,
      content = record(u.content);
    if (messageKey) this.rememberMessage(s, messageKey, turn ?? "retired");
    const messageOwned = !messageKey || s.messages.get(messageKey) === turn;
    // Carry-over tools and prior-turn message chunks retain their owner. Their
    // late updates must not look like progress by a newer, otherwise silent prompt.
    if (turn && (!priorTool || priorTool.turn === turn) && messageOwned)
      this.activity.incoming(u.sessionUpdate, now);
    if (
      turn &&
      messageOwned &&
      u.sessionUpdate === "agent_message_chunk" &&
      content.type === "text" &&
      typeof content.text === "string" &&
      content.text.trim()
    ) {
      turn.text = turn.trailingText = turn.resumed = true;
      turn.textSequence++;
    }
    if (
      turn &&
      messageOwned &&
      u.sessionUpdate === "agent_thought_chunk" &&
      content.type === "text" &&
      typeof content.text === "string" &&
      content.text.trim()
    )
      turn.resumed = true;
    if (turn && u.sessionUpdate === "compaction_update") {
      if (this.blocked) {
        this.blocked.compacting = ![
          "completed",
          "failed",
          "cancelled",
          "canceled",
        ].includes(String(u.status));
      }
      if (u.status === "completed") turn.compacted = true;
    }
    if (
      turn &&
      (u.sessionUpdate === "compaction_update" ||
        u.sessionUpdate === "compaction_summary_chunk")
    )
      turn.resumed = true;
    if (typeof u.toolCallId === "string") {
      const old = s.tools.get(u.toolCallId),
        input = record(u.rawInput);
      const tool: Tool = {
        name,
        kind,
        turn: old ? old.turn : turn, // Carry-over tools retain their original owner.
        textsAtStart: old ? old.textsAtStart : turn?.textSequence,
        status:
          typeof u.status === "string" ? u.status : (old?.status ?? "pending"),
        detached:
          old?.detached === true ||
          input.IsDaemon === true ||
          (name === "schedule" &&
            typeof input.CronExpression === "string" &&
            input.CronExpression.trim().length > 0),
      };
      if (turn && tool.turn === turn && tool.status !== "canceled")
        turn.resumed = true;
      if (["completed", "failed", "cancelled"].includes(tool.status)) {
        if (
          turn &&
          tool.turn === turn &&
          (u.status === "completed" || u.status === "failed")
        ) {
          turn.results++;
          if (!tool.detached) {
            turn[u.status]++;
            turn.trailingText = false;
          }
        }
        this.retireTool(s, u.toolCallId);
      } else s.tools.set(u.toolCallId, tool);
    }
  }
  private blockedTurn(now: number): string | undefined {
    const t = this.turn,
      state = this.blocked,
      last = this.activity.lastActivityAt;
    const limit = this.limits.blockedNotice ?? defaults.blockedNotice!;
    if (
      !t?.nativeSessionId ||
      !state ||
      state.reported ||
      state.compacting ||
      t.responseAt !== undefined ||
      t.canceled ||
      t.replaced ||
      t.stopTokens.size ||
      this.stops.size ||
      !Number.isFinite(limit) ||
      limit <= 0 ||
      last === undefined ||
      now - last < limit
    )
      return undefined;
    const c = this.counts();
    if (c.openPrompts !== 1 || c.approvals !== 0) return undefined;
    const s = this.sessions.get(t.nativeSessionId);
    if (!s || s.replay || s.cancelPrompts.size || s.cancelTools.size)
      return undefined;
    let openCommand = false;
    for (const [id, tool] of s.tools) {
      if (tool.detached || tool.turn !== t) continue;
      if (
        (tool.name === "run_command" || tool.kind === "execute") &&
        tool.textsAtStart !== undefined &&
        tool.textsAtStart < t.textSequence &&
        !s.background.isPersistent(id)
      ) {
        openCommand = true;
        break;
      }
    }
    if (!openCommand) return undefined;
    state.reported = true;
    return t.turnId;
  }

  deferBlockedNotice(turnId: string): void {
    if (this.turn?.turnId === turnId && this.blocked) {
      this.blocked.reported = false;
    }
  }

  check(now: number): WatchResult {
    for (const call of this.calls.values()) {
      if (
        call.method !== "session/prompt" &&
        now - call.at >= this.limits.startup
      )
        return {
          failure: `Antigravity timed out during ${call.method}. Check the local CLI and network, then refresh the session.`,
        };
    }
    for (const s of this.sessions.values()) {
      if (
        [
          ...s.cancelPrompts.values(),
          ...s.cancelTools.values(),
          ...s.cancelApprovals.values(),
        ].some((at) => now - at >= this.limits.cancel)
      )
        return {
          failure:
            "Antigravity did not finish the cancel request in time; closed this session process without resending the message.",
        };
    }
    let backgroundTurnTasks = 0,
      backgroundTransportTasks = 0;
    for (const s of this.sessions.values()) {
      const counts = s.background.counts();
      backgroundTurnTasks += counts.turn;
      backgroundTransportTasks += counts.transport;
    }
    const failure = this.activity.check(now, this.limits.cancel, {
      ...this.counts(),
      backgroundTasks: backgroundTurnTasks + backgroundTransportTasks,
      backgroundTurnTasks,
      backgroundTransportTasks,
      recoveryBlockedBy: this.recoveryBlockReasons(),
    });
    if (failure) return { failure };
    this.reconcileRecovery(now);
    const since = this.quietSince;
    const stallMs = this.stallThresholdMs();
    if (
      since !== undefined &&
      !this.stallReported &&
      Number.isFinite(stallMs) &&
      stallMs > 0 &&
      now - Math.max(since, this.activity.lastActivityAt ?? since) >= stallMs
    ) {
      this.stallReported = true;
      return { stall: this.turn!.turnId };
    }
    const blockedTurn = this.blockedTurn(now);
    return blockedTurn === undefined ? {} : { blockedTurn };
  }
}

/** Stable legacy log schema; new counters must not leak through object spreading. */
export function turnMetadata(t: Turn) {
  return {
    turnId: t.turnId,
    nativeSessionId: t.nativeSessionId,
    startedAt: t.startedAt,
    responseAt: t.responseAt,
    stopReason: t.stopReason,
    errorCode: t.errorCode,
    canceled: t.canceled || t.stopTokens.size > 0,
    replaced: t.replaced,
    text: t.text,
    trailingText: t.trailingText,
    results: t.results,
    completed: t.completed,
    failed: t.failed,
  };
}
