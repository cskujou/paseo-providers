import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { parseCall, TOOL_CALL } from "./mcp-tools.js";

/** How agy names the proxied call tool on the ACP wire. */
const WIRE_PREFIX = "mcp_paseo_";
const META_CALL = WIRE_PREFIX + TOOL_CALL;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * Presents a proxied `tool_call` as the Paseo tool it actually runs, in the timeline, in
 * history replay and on the approval card. It runs before the watch and the SDK so every
 * consumer sees the real tool.
 *
 * The caller decides per frame whether it may be restored. A session with the proxy owns
 * the name from before agy starts, so its updates and approvals are always restored. A
 * session without it is never touched live, approvals included; only its replayed history
 * rows are restored, so they stay readable after the setting is turned off.
 *
 * The input is read by the same `parseCall` the proxy forwards with, and the restored input
 * is exactly the arguments object the proxy will send: what is approved is what runs.
 * Targets are remembered per transport because a later update may omit name or rawInput.
 */
export class MetaToolCalls {
  private targets = new Map<string, string>();
  clear() {
    this.targets.clear();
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
    if (
      call.name !== META_CALL &&
      !(call.name === undefined && this.targets.has(key))
    )
      return frame;
    if (!restore(params.sessionId, permission)) return frame;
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

    const input = record(call.rawInput);
    const parsed = input ? parseCall(input) : undefined;
    let target = input ? undefined : this.targets.get(key);
    if (parsed && !("error" in parsed))
      this.targets.set(key, (target = parsed.name));
    // An unreadable call stays visible as the meta-tool it is, never as a guessed target.
    const next: Record<string, unknown> = { ...call };
    if (target !== undefined) {
      const wireName = WIRE_PREFIX + target;
      next.name = wireName;
      if (typeof call.title === "string")
        next.title = call.title.replaceAll(META_CALL, wireName);
      if (parsed && !("error" in parsed)) {
        // Exactly what the proxy forwards; agy's toolSummary is never sent to a tool.
        next.rawInput = parsed.arguments;
        if (call.args !== undefined) next.args = parsed.arguments;
      }
    }
    return {
      ...message,
      params: { ...params, [field]: next, ...options },
    } as AcpStreamMessage;
  }
}
