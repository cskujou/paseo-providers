import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { parseCall, TOOL_CALL } from "./mcp-tools.js";

/** How agy names the proxied call tool on the ACP wire (direct or via call_mcp_tool). */
const WIRE_PREFIX = "mcp_paseo_";
const META_CALL = WIRE_PREFIX + TOOL_CALL;
const WRAPPER = "call_mcp_tool";
const MAX_REMEMBERED_CALLS = 4_096;

interface RememberedCall {
  wrapped: boolean;
  target?: string;
  input?: Record<string, unknown>;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * Presents a proxied `tool_call` (both legacy `mcp_paseo_tool_call` and agy >= 1.5.26
 * `call_mcp_tool({ ServerName: "paseo", ToolName: "tool_call", Arguments })`) as the
 * Paseo tool it actually runs, in the timeline, in history replay, and on approval cards.
 */
export class MetaToolCalls {
  private active = new Map<string, RememberedCall>();
  private retired = new Map<string, Omit<RememberedCall, "input">>();

  clear() {
    this.active.clear();
    this.retired.clear();
  }

  private retire(key: string, entry: RememberedCall) {
    this.active.delete(key);
    this.retired.set(key, { wrapped: entry.wrapped, target: entry.target });
    if (this.retired.size > MAX_REMEMBERED_CALLS) {
      const oldest = this.retired.keys().next().value;
      if (oldest !== undefined) this.retired.delete(oldest);
    }
  }

  map(
    frame: AcpStreamMessage,
    restore: (sessionId: string, permission: boolean) => boolean,
  ): AcpStreamMessage {
    const message = record(frame);
    const params = record(message?.params);
    if (!message || !params || typeof params.sessionId !== "string")
      return frame;
    const permission = message.method === "session/request_permission";
    if (!permission && message.method !== "session/update") return frame;
    const field = permission ? "toolCall" : "update";
    const call = record(params[field]);
    if (!call || typeof call.toolCallId !== "string") return frame;
    if (
      !permission &&
      !["tool_call", "tool_call_update"].includes(String(call.sessionUpdate))
    )
      return frame;

    const key = JSON.stringify([params.sessionId, call.toolCallId]);
    const previous = this.active.get(key) ?? this.retired.get(key);
    const terminal =
      !permission &&
      (call.status === "completed" ||
        call.status === "failed" ||
        call.status === "cancelled");
    const input = record(call.rawInput);
    const isDirectMeta = call.name === META_CALL;
    const isWrappedMeta =
      call.name === WRAPPER &&
      input?.ServerName === "paseo" &&
      input?.ToolName === TOOL_CALL;
    const isContinuation =
      previous !== undefined &&
      (call.name === undefined ||
        (previous.wrapped && call.name === WRAPPER && call.rawInput == null) ||
        (!previous.wrapped &&
          call.name === META_CALL &&
          call.rawInput == null));

    if (!isDirectMeta && !isWrappedMeta && !isContinuation) return frame;
    if (!restore(params.sessionId, permission)) {
      if (terminal && previous) this.retire(key, previous);
      return frame;
    }

    const wrapped = isWrappedMeta || (isContinuation && previous.wrapped);
    let saved: RememberedCall | undefined =
      call.rawInput == null ? previous : undefined;
    if (!saved) {
      const payload = wrapped ? record(input?.Arguments) : input;
      const parsed = payload ? parseCall(payload) : undefined;
      saved = { wrapped };
      if (parsed && !("error" in parsed)) {
        saved.target = parsed.name;
        saved.input = wrapped
          ? {
              ServerName: "paseo",
              ToolName: parsed.name,
              Arguments: parsed.arguments,
            }
          : parsed.arguments;
      }
      if (!terminal) this.active.set(key, saved);
    }

    const options =
      permission && Array.isArray(params.options)
        ? // A lasting grant or denial on the meta-tool would cover every tool behind it.
          {
            options: params.options.filter((option) =>
              ["allow_once", "reject_once"].includes(
                String(record(option)?.kind),
              ),
            ),
          }
        : {};

    const next: Record<string, unknown> = { ...call };
    if (saved.target !== undefined) {
      const target = saved.target;
      const wireName = WIRE_PREFIX + target;
      next.name = wrapped ? WRAPPER : wireName;
      if (typeof call.title === "string") {
        next.title = wrapped
          ? call.title.replace(/\btool_call\b/g, () => target)
          : call.title.replaceAll(META_CALL, wireName);
      }
      if (saved.input && (wrapped || permission || input)) {
        next.rawInput = saved.input;
        if (call.args !== undefined) next.args = saved.input;
      }
    }
    if (terminal && saved) this.retire(key, saved);
    return {
      ...message,
      params: { ...params, [field]: next, ...options },
    } as AcpStreamMessage;
  }
}
