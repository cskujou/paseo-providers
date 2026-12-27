import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import {
  boardInput,
  boardOutput,
  isBoardTool,
  type BoardTool,
} from "./board-tools.js";

type Fields = Record<string, unknown>;
const record = (value: unknown): Fields | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : undefined;

type Identity = "definition" | "mcp";
const mcpName = (name: unknown) =>
  typeof name === "string" &&
  (name === "call_mcp_tool" ||
    name.startsWith("mcp_") ||
    name.endsWith(".define_subagent"));

/** Do not infer a native definition from an MCP tool's title or business arguments. */
export function definitionIdentity(
  name: unknown,
  title: unknown,
  input: unknown,
  previous?: Identity,
): Identity | undefined {
  const fields = record(input);
  if (mcpName(name)) return "mcp";
  if (name) return name === "define_subagent" ? "definition" : undefined;
  if (previous) return previous;
  if (
    mcpName(title) ||
    (typeof fields?.ServerName === "string" &&
      typeof fields.ToolName === "string")
  )
    return "mcp";
  if (title === "define_subagent" || (fields && "SystemPrompt" in fields))
    return "definition";
  return undefined;
}

export function publicDefinition(input: unknown) {
  const fields = record(input);
  return {
    ...(typeof fields?.Name === "string" ? { Name: fields.Name } : {}),
    ...(typeof fields?.Description === "string"
      ? { Description: fields.Description }
      : {}),
  };
}

/**
 * Redacts private prompts from `define_subagent` and Swarm board tool frames
 * before permission cards, timeline items, or Watch see them.
 */
export class NativeToolCards {
  private identities = new Map<string, Identity | BoardTool>();

  clear() {
    this.identities.clear();
  }

  map(frame: AcpStreamMessage): AcpStreamMessage {
    const message = record(frame);
    const permission = message?.method === "session/request_permission";
    if (!permission && message?.method !== "session/update") return frame;
    const params = record(message?.params);
    const field = permission ? "toolCall" : "update";
    const call = record(params?.[field]);
    if (
      typeof params?.sessionId !== "string" ||
      typeof call?.toolCallId !== "string" ||
      (!permission &&
        call.sessionUpdate !== "tool_call" &&
        call.sessionUpdate !== "tool_call_update")
    )
      return frame;
    const key = JSON.stringify([params.sessionId, call.toolCallId]);
    const input = call.rawInput ?? call.args;
    const previous = this.identities.get(key);
    const known = !call.name && isBoardTool(previous) ? previous : undefined;
    const identity = call.mcp
      ? "mcp"
      : (known ??
        definitionIdentity(
          call.name,
          call.title,
          input,
          isBoardTool(previous) ? undefined : previous,
        ));
    const name = known ?? call.name ?? call.title;
    const board = identity !== "mcp" && isBoardTool(name) ? name : undefined;
    const next = board ?? identity;
    if (next) this.identities.set(key, next);
    else this.identities.delete(key);
    if (!board && next !== "definition") return frame;

    const publicInput = board
      ? boardInput(board, input)
      : publicDefinition(input);
    const safe = {
      ...(!permission && { sessionUpdate: call.sessionUpdate }),
      toolCallId: call.toolCallId,
      name: board ?? "define_subagent",
      title: board ?? "define_subagent",
      status: call.status,
      kind: call.kind,
      ...(input != null
        ? { rawInput: publicInput }
        : permission
          ? { rawInput: null }
          : {}),
      rawOutput: board ? boardOutput(board, call.rawOutput) : null,
    };
    return {
      ...frame,
      params: { ...params, [field]: safe },
    } as AcpStreamMessage;
  }
}
