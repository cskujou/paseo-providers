import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { BOARD_FAILURE, boardDetail, isBoardTool } from "./board-tools.js";
import {
  definitionIdentity,
  publicDefinition,
} from "./subagent-definitions.js";

export interface AcpToolCallState {
  toolCallId: string;
  name?: string;
  title: string;
  kind?: string;
  status: "pending" | "in_progress" | "completed" | "failed";
  rawInput: JsonValue;
  rawOutput: JsonValue;
  locations: string[];
  diff?: {
    path?: string;
    oldText?: string | null;
    newText?: string;
  };
  textContent?: string;
}

function asRecord(val: unknown): Record<string, unknown> {
  if (typeof val === "object" && val !== null && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return {};
}

function asString(val: unknown): string | undefined {
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function asNumber(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function asPositiveInt(val: unknown): number | undefined {
  return typeof val === "number" && Number.isInteger(val) && val > 0
    ? val
    : undefined;
}

function readMcpIdentity(
  name: string,
  serverNames: readonly string[],
): { server: string; tool: string } | undefined {
  const matches = [...new Set(serverNames)].flatMap((server) => {
    const prefix = [`mcp__${server}__`, `mcp_${server}_`, `${server}.`].find(
      (candidate) =>
        name.startsWith(candidate) && name.length > candidate.length,
    );
    return prefix ? [{ server, tool: name.slice(prefix.length) }] : [];
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function stripToolSummary(rawInput: JsonValue): JsonValue {
  if (
    typeof rawInput === "object" &&
    rawInput !== null &&
    !Array.isArray(rawInput)
  ) {
    const { toolSummary: _summary, ...args } = rawInput as Record<
      string,
      JsonValue
    >;
    return args;
  }
  return rawInput;
}

function readWrappedMcpCall(
  state: AcpToolCallState,
): { server: string; tool: string; args: JsonValue } | undefined {
  if (state.name !== "call_mcp_tool") return undefined;
  const input = asRecord(state.rawInput);
  const server = asString(input.ServerName);
  const tool = asString(input.ToolName);
  if (!server || !tool) return undefined;
  return {
    server,
    tool,
    args: (input.Arguments !== undefined ? input.Arguments : null) as JsonValue,
  };
}

export function resolveDisplayToolName(
  state: AcpToolCallState,
  mcpServerNames: readonly string[] = [],
): string {
  const wrapped = readWrappedMcpCall(state);
  if (wrapped) return `${wrapped.server}.${wrapped.tool}`;
  const rawName = state.name ?? state.title ?? "Antigravity tool";
  const mcp = state.name
    ? readMcpIdentity(state.name, [...mcpServerNames, "paseo"])
    : undefined;
  return mcp ? `${mcp.server}.${mcp.tool}` : rawName;
}

export function mapUpdateStepsTodo(
  rawInput: JsonValue,
): Extract<ProviderTimelineItem, { type: "todo" }> | null {
  const input = asRecord(rawInput);
  if (!Array.isArray(input.steps)) return null;
  const validStatuses = new Set([
    "pending",
    "in_progress",
    "done",
    "completed",
    "skipped",
    "failed",
  ]);
  const counts = new Map<string, number>();
  const items: Extract<ProviderTimelineItem, { type: "todo" }>["items"] = [];
  for (const entry of input.steps) {
    const rec = asRecord(entry);
    const title = asString(rec.title)?.trim();
    const status = asString(rec.status);
    if (!title || !status || !validStatuses.has(status)) return null;
    const occurrence = (counts.get(title) ?? 0) + 1;
    counts.set(title, occurrence);
    const id = JSON.stringify([title, occurrence]);
    const completed =
      status === "done" || status === "completed" || status === "skipped";
    const text =
      status === "skipped" || status === "failed"
        ? `${title} (${status})`
        : title;
    items.push({
      id,
      text,
      completed,
      status: completed
        ? "completed"
        : status === "in_progress"
          ? "in_progress"
          : "pending",
    });
  }
  return { type: "todo", id: "acp-plan", items };
}

export function mergeAcpToolCall(
  update: Record<string, unknown>,
  previous?: AcpToolCallState,
): AcpToolCallState {
  const toolCallId =
    asString(update.toolCallId) ?? previous?.toolCallId ?? "tool";
  const name = asString(update.name) ?? previous?.name;
  const title =
    asString(update.title) ?? previous?.title ?? name ?? "Antigravity tool";
  const kind = asString(update.kind) ?? previous?.kind;
  const rawStatus =
    asString(update.status) ?? previous?.status ?? "in_progress";
  const status: AcpToolCallState["status"] =
    rawStatus === "pending" ||
    rawStatus === "in_progress" ||
    rawStatus === "completed" ||
    rawStatus === "failed"
      ? rawStatus
      : "in_progress";

  const rawInput = (
    update.rawInput !== undefined
      ? update.rawInput
      : (previous?.rawInput ?? null)
  ) as JsonValue;
  const rawOutput = (
    update.rawOutput !== undefined
      ? update.rawOutput
      : (previous?.rawOutput ?? null)
  ) as JsonValue;

  let locations = previous?.locations ?? [];
  if (Array.isArray(update.locations)) {
    locations = update.locations
      .map((loc) => asString(asRecord(loc).path))
      .filter((p): p is string => Boolean(p));
  }

  let diff = previous?.diff;
  let textContent = previous?.textContent;
  if (Array.isArray(update.content)) {
    const texts: string[] = [];
    for (const entry of update.content) {
      const rec = asRecord(entry);
      if (rec.type === "diff") {
        diff = {
          path: asString(rec.path) ?? diff?.path,
          oldText:
            typeof rec.oldText === "string" || rec.oldText === null
              ? rec.oldText
              : diff?.oldText,
          newText:
            typeof rec.newText === "string" ? rec.newText : diff?.newText,
        };
      } else if (rec.type === "content") {
        const inner = asRecord(rec.content);
        if (inner.type === "text" && typeof inner.text === "string") {
          texts.push(inner.text);
        }
      } else if (rec.type === "text" && typeof rec.text === "string") {
        texts.push(rec.text);
      }
    }
    if (texts.length > 0) {
      textContent = texts.join("\n");
    }
  }

  return {
    toolCallId,
    name,
    title,
    kind,
    status,
    rawInput,
    rawOutput,
    locations,
    diff,
    textContent,
  };
}

export function extractModifiedFilePaths(state: AcpToolCallState): string[] {
  const paths = new Set<string>();
  const lowerName = (state.name ?? state.title).toLowerCase();
  const modifiesFiles =
    ["edit", "delete", "move"].includes(state.kind ?? "") ||
    /edit|write|replace|delete|move/.test(lowerName);
  if (!modifiesFiles && !state.diff) return [];
  const input = asRecord(state.rawInput);
  for (const key of [
    "Path",
    "AbsolutePath",
    "TargetFile",
    "filePath",
    "path",
  ]) {
    const val = asString(input[key]);
    if (val) paths.add(val);
  }
  if (state.diff?.path) paths.add(state.diff.path);
  if (
    state.kind === "edit" ||
    lowerName.includes("edit") ||
    lowerName.includes("write") ||
    lowerName.includes("replace")
  ) {
    for (const loc of state.locations) {
      paths.add(loc);
    }
  }
  return [...paths];
}

export function acpToolToTimelineItem(
  state: AcpToolCallState,
  mcpServerNames: readonly string[] = [],
): Extract<ProviderTimelineItem, { type: "tool_call" }> {
  const detail = buildToolDetail(state, mcpServerNames);
  const name = resolveDisplayToolName(state, mcpServerNames);
  const status =
    state.status === "pending" || state.status === "in_progress"
      ? "running"
      : state.status;

  const base = {
    type: "tool_call" as const,
    id: state.toolCallId,
    callId: state.toolCallId,
    name,
    detail,
  };

  if (status === "failed") {
    return {
      ...base,
      status: "failed",
      error: state.rawOutput ?? state.textContent ?? "Antigravity tool failed",
    };
  }
  return {
    ...base,
    status,
    error: null,
  };
}

export function buildToolDetail(
  state: AcpToolCallState,
  mcpServerNames: readonly string[] = [],
): ProviderToolCallDetail {
  const wrapped = readWrappedMcpCall(state);
  if (wrapped) {
    return {
      type: "unknown",
      input: wrapped.args,
      output: state.rawOutput ?? (state.textContent ? state.textContent : null),
    };
  }
  const mcp = state.name
    ? readMcpIdentity(state.name, [...mcpServerNames, "paseo"])
    : undefined;
  if (mcp || state.name?.startsWith("mcp_")) {
    return {
      type: "unknown",
      input: stripToolSummary(state.rawInput),
      output: state.rawOutput ?? (state.textContent ? state.textContent : null),
    };
  }
  const identity = definitionIdentity(state.name, state.title, state.rawInput);
  const rawToolName = state.name ?? state.title;
  if (identity !== "mcp" && isBoardTool(rawToolName)) {
    return boardDetail(
      rawToolName,
      state.rawInput,
      state.rawOutput,
      state.status === "failed",
    );
  }
  if (identity === "definition") {
    const pub = publicDefinition(state.rawInput);
    return {
      type: "plain_text",
      icon: "bot",
      label: pub.Name ?? "Define subagent",
      ...(pub.Description ? { text: pub.Description } : {}),
    };
  }
  const input = asRecord(state.rawInput);
  const outputStr =
    typeof state.rawOutput === "string"
      ? state.rawOutput
      : (state.textContent ??
        (state.rawOutput !== null && state.rawOutput !== undefined
          ? JSON.stringify(state.rawOutput)
          : undefined));

  const filePath =
    asString(input.Path) ??
    asString(input.AbsolutePath) ??
    asString(input.TargetFile) ??
    asString(input.filePath) ??
    asString(input.path) ??
    state.diff?.path ??
    state.locations[0];

  const lowerName = (state.name ?? state.title).toLowerCase();

  const command =
    asString(input.CommandLine) ??
    asString(input.command) ??
    (state.kind === "execute" ? state.title : undefined);
  if (state.kind === "execute" || lowerName === "run_command" || command) {
    const rawOutRec = asRecord(state.rawOutput);
    const exitCode = asNumber(rawOutRec.exit_code);
    const shellOutputStr =
      typeof state.rawOutput === "string"
        ? state.rawOutput
        : (asString(rawOutRec.output) ?? outputStr);
    return {
      type: "shell",
      command: command ?? state.title,
      cwd: asString(input.Cwd) ?? asString(input.cwd),
      output: shellOutputStr,
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }

  if (
    (lowerName === "write_file" || lowerName === "write_to_file") &&
    filePath
  ) {
    let content = state.diff?.newText;
    if (typeof input.Content === "string") content = input.Content;
    else if (typeof input.CodeContent === "string") content = input.CodeContent;
    return { type: "write", filePath, content };
  }

  if (
    state.diff ||
    state.kind === "edit" ||
    lowerName === "edit_file" ||
    lowerName === "replace_file_content" ||
    lowerName === "multi_replace_file_content"
  ) {
    if (filePath) {
      return {
        type: "edit",
        filePath,
        oldString:
          state.diff?.oldText ??
          asString(input.Target) ??
          asString(input.TargetContent),
        newString:
          state.diff?.newText ??
          asString(input.Replacement) ??
          asString(input.ReplacementContent),
      };
    }
  }

  if (
    state.kind === "read" ||
    lowerName === "read_file" ||
    lowerName === "view_file"
  ) {
    if (filePath) {
      const offset = asPositiveInt(input.StartLine);
      const end = asPositiveInt(input.EndLine);
      const limit =
        offset !== undefined && end !== undefined && end >= offset
          ? end - offset + 1
          : undefined;
      return {
        type: "read",
        filePath,
        content: outputStr,
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };
    }
  }

  if (lowerName === "search_web") {
    const query = asString(input.query) ?? state.title;
    return {
      type: "search",
      toolName: "web_search",
      query,
      content: outputStr,
    };
  }

  if (
    state.kind === "search" ||
    lowerName === "grep_search" ||
    lowerName === "find_by_name"
  ) {
    const query =
      asString(input.Query) ??
      asString(input.Pattern) ??
      asString(input.query) ??
      state.title;
    return {
      type: "search",
      query,
    };
  }

  if (lowerName === "send_message") {
    const recipient = asString(input.Recipient);
    const message = asString(input.Message);
    return {
      type: "plain_text",
      icon: "bot",
      label: recipient ? `To ${recipient}` : "Send message",
      ...(message ? { text: message.slice(0, 4096) } : {}),
    };
  }

  if (lowerName === "manage_subagents") {
    const action = asString(input.Action);
    const ids = Array.isArray(input.ConversationIds)
      ? input.ConversationIds.slice(0, 32)
          .map((id) => asString(id))
          .filter((id): id is string => Boolean(id))
      : [];
    const count = ids.length ? ` (${ids.length})` : "";
    const sections = [
      [
        action ? `Action: ${action}` : undefined,
        ids.length ? `Conversation IDs: ${ids.join(", ")}` : undefined,
      ]
        .filter(Boolean)
        .join("\n"),
      outputStr,
    ].filter(Boolean);
    return {
      type: "plain_text",
      icon: "bot",
      label: (action ?? "Manage subagents") + count,
      ...(sections.length
        ? { text: sections.join("\n\n").slice(0, 4096) }
        : {}),
    };
  }

  if (lowerName === "invoke_subagent" || lowerName.includes("subagent")) {
    return {
      type: "sub_agent",
      subAgentType:
        asString(input.TypeName) ?? asString(input.Role) ?? "subagent",
      description:
        asString(input.Prompt) ?? asString(input.Role) ?? state.title,
      log: outputStr ?? "",
    };
  }

  return {
    type: "unknown",
    input: state.rawInput,
    output: state.rawOutput ?? (state.textContent ? state.textContent : null),
  };
}

export { BOARD_FAILURE };
