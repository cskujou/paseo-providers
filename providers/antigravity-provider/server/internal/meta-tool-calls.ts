import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { McpProxy } from "./mcp-proxy.js";
import { parseCall, TOOL_CALL, TOOL_SEARCH } from "./mcp-tools.js";

const MAX_REMEMBERED_CALLS = 4_096;
const WIRE_PREFIX = "mcp_paseo_";
const META_CALL = WIRE_PREFIX + TOOL_CALL;
const WRAPPER = "call_mcp_tool";

type Args = Record<string, unknown>;
const record = (value: unknown): Args | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Args)
    : undefined;

interface Remembered {
  wireName: string;
  tool: string;
  target?: string;
  input?: Args;
}

/**
 * Restores proxied Paseo calls (both legacy `mcp_paseo_tool_call` and agy >= 1.5.26
 * `call_mcp_tool({ ServerName: "paseo", ToolName: "tool_call", Arguments })`) and applies
 * live schema coercion so approval cards, timeline rows, and forwarded calls always match.
 */
export class MetaToolCalls {
  private active = new Map<string, Remembered>();
  private retired = new Map<string, Omit<Remembered, "input">>();

  constructor(private readonly servers: readonly string[] = []) {}

  clear() {
    this.active.clear();
    this.retired.clear();
  }

  private retire(key: string, { wireName, tool, target }: Remembered) {
    this.active.delete(key);
    this.retired.set(key, { wireName, tool, target });
    if (this.retired.size > MAX_REMEMBERED_CALLS) {
      const oldest = this.retired.keys().next().value;
      if (oldest !== undefined) this.retired.delete(oldest);
    }
  }

  map(
    frame: AcpStreamMessage,
    restore: (sessionId: string, permission: boolean) => boolean,
    coerce?: McpProxy["coerce"],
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

    const key = JSON.stringify([params.sessionId, call.toolCallId, !!coerce]);
    const previous = this.active.get(key) ?? this.retired.get(key);
    const terminal =
      !permission &&
      (call.status === "completed" ||
        call.status === "failed" ||
        call.status === "cancelled");
    const wireName = call.name === undefined ? previous?.wireName : call.name;
    const input = record(call.rawInput);
    const wrapped = wireName === WRAPPER;
    let saved: Remembered | undefined =
      call.rawInput == null && previous?.wireName === wireName
        ? previous
        : undefined;
    if (!saved && previous) {
      this.active.delete(key);
      this.retired.delete(key);
    }
    if (typeof wireName !== "string") return frame;
    const tool = wrapped
      ? (saved?.tool ??
        (input?.ServerName === "paseo" ? input.ToolName : undefined))
      : wireName.startsWith(WIRE_PREFIX)
        ? wireName.slice(WIRE_PREFIX.length)
        : undefined;
    if (typeof tool !== "string" || !tool || tool === TOOL_SEARCH) return frame;
    const meta = tool === TOOL_CALL;
    if (!meta && !coerce) return frame;
    if (!restore(params.sessionId, permission)) {
      if (terminal && saved) this.retire(key, saved);
      return frame;
    }

    if (!saved) {
      saved = { wireName, tool };
      if (meta) {
        const parsed = parseCall(wrapped ? input?.Arguments : input);
        if (!("error" in parsed)) {
          saved.target = parsed.name;
          const args = coerce
            ? coerce(parsed.name, parsed.arguments).arguments
            : parsed.arguments;
          saved.input = wrapped
            ? { ServerName: "paseo", ToolName: parsed.name, Arguments: args }
            : args;
        }
      } else {
        if (
          !wrapped &&
          this.servers.some(
            (server) =>
              server !== "paseo" && wireName.startsWith(`mcp_${server}_`),
          )
        )
          return frame;
        const args = wrapped ? record(input?.Arguments) : input;
        if (!args || !coerce) return frame;
        const result = coerce(tool, args);
        if (!result.changed) return frame;
        saved.input = wrapped
          ? { ...input, Arguments: result.arguments }
          : result.arguments;
      }
      if (!terminal) this.active.set(key, saved);
    }

    const next: Args = { ...call };
    if (saved.target !== undefined) {
      const target = saved.target;
      next.name = wrapped ? WRAPPER : WIRE_PREFIX + target;
      if (typeof call.title === "string")
        next.title = wrapped
          ? call.title.replace(/\btool_call\b/g, () => target)
          : call.title.replaceAll(META_CALL, WIRE_PREFIX + target);
    }
    if (saved.input && (wrapped || coerce || permission || input)) {
      if (!meta) next.name = wireName;
      next.rawInput = saved.input;
      if (call.args !== undefined) next.args = saved.input;
    }
    const options =
      meta && permission && Array.isArray(params.options)
        ? {
            options: params.options.filter((option) =>
              ["allow_once", "reject_once"].includes(
                String(record(option)?.kind),
              ),
            ),
          }
        : {};
    if (terminal) this.retire(key, saved);
    return {
      ...message,
      params: { ...params, [field]: next, ...options },
    } as AcpStreamMessage;
  }
}
