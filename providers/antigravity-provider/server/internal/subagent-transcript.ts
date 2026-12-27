import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ProviderLaunch,
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { z } from "zod";
import {
  inSession,
  isSafeSessionId,
  JsonlLines,
  openActivityFile,
  READ_CHUNK_BYTES,
  readFailure,
  type ActivityFile,
  type ReadStatus,
} from "./activity-file.js";
import { boardDetail, isBoardTool } from "./board-tools.js";
import { publicDefinition } from "./subagent-definitions.js";

export { isSafeSessionId } from "./activity-file.js";
export type { JsonValue };

const MAX_CARD_LABEL_LENGTH = 120;
const MAX_CARD_TEXT_LENGTH = 4096;

export const SUBAGENT_CREATED_MARKER = "Created the following subagent:";
const MANAGE_LIST_MARKER_RE = /^You have \d+ active subagent\(s\):\r?\n/;
const TIMESTAMP_HEADER_RE = /^(?:(?:Created At|Completed At): [^\r\n]*\r?\n)+/;
const COMPLETED_AT_HEADER_RE = /^Completed At:\s*([^\r\n]+)/m;
const CREATED_AT_HEADER_RE = /^Created At:\s*([^\r\n]+)/m;
export const IDLE_NOTICE_RE =
  /^Subagent\s+([^\s]+)\s+has gone idle(?:\.(?:\s|$)|$)/;
export const ERROR_NOTICE_RE =
  /^The subagent [^\r\n]+? with id "([^\s"]+)" encountered an error and has either stopped or failed to start execution(?::\s*([\s\S]+))?$/;
export const SENDER_RE = /\bsender=([^\s\]]+)/;
const MESSAGE_TIMESTAMP_RE = /\btimestamp=([^\s\]]+)/;
const SYSTEM_MESSAGE_CONTENT_RE =
  /content=([\s\S]*?)(?:\r?\n<\/SYSTEM_MESSAGE>|<\/SYSTEM_MESSAGE>|$)/;
const USER_REQUEST_RE = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/;

export const createdSubagentSchema = z.object({
  conversationId: z.string().min(1),
  logAbsoluteUri: z.string().optional(),
  workspaceUris: z.array(z.string()).optional(),
});

export type CreatedSubagentRecord = z.infer<typeof createdSubagentSchema>;

const activeSubagentListSchema = z.array(
  z.object({
    conversationId: z.string().min(1),
    state: z.string().optional(),
  }),
);

const shellInputSchema = z.object({ CommandLine: z.string() });
const fileReadSchema = z.object({
  Path: z.string().optional(),
  StartLine: z.number().int().positive().optional(),
  EndLine: z.number().int().positive().optional(),
});
const fileWriteSchema = z.object({
  Path: z.string(),
  Content: z.string().optional(),
});
const fileEditSchema = z.object({
  Path: z.string().optional(),
  Target: z.string().optional(),
  Replacement: z.string().optional(),
  Edits: z
    .array(
      z.object({
        Target: z.string().optional(),
        Replacement: z.string().optional(),
      }),
    )
    .optional(),
});
const webSearchSchema = z.object({ query: z.string() });
const invokeSubagentSchema = z.object({
  TypeName: z.string().optional(),
  Role: z.string().optional(),
  Model: z.string().optional(),
  Prompt: z.string().optional(),
  Workspace: z.string().optional(),
});
const sendMessageSchema = z.object({
  Recipient: z.string().optional(),
  Message: z.string().optional(),
});
const manageSubagentsSchema = z.object({
  Action: z.string().optional(),
  ConversationIds: z.array(z.string()).optional(),
});

export interface AntigravityInvokeSubagentInput {
  typeName?: string;
  role?: string;
  model?: string;
  prompt?: string;
  workspace?: string;
}

export interface AntigravitySendMessageInput {
  recipient?: string;
  message?: string;
}

export interface AntigravityManageSubagentsInput {
  action?: string;
  conversationIds?: string[];
}

export interface RawTranscriptToolCall {
  name?: unknown;
  args?: unknown;
}

export interface RawTranscriptStep {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  status?: unknown;
  created_at?: unknown;
  content?: unknown;
  thinking?: unknown;
  error?: unknown;
  tool_calls?: unknown;
}

export function clippedText(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

function boundedField(
  value: unknown,
  limit = MAX_CARD_TEXT_LENGTH,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? clippedText(trimmed, limit) : undefined;
}

function botDetail(
  label: string,
  ...sections: Array<string | undefined>
): ProviderToolCallDetail {
  const text = sections.filter(Boolean).join("\n\n");
  return {
    type: "plain_text",
    icon: "bot",
    label: clippedText(label, MAX_CARD_LABEL_LENGTH),
    ...(text ? { text: clippedText(text, MAX_CARD_TEXT_LENGTH) } : {}),
  };
}

export function buildToolCallItem(params: {
  id: string;
  name: string;
  status: "running" | "completed" | "canceled" | "failed";
  detail: ProviderToolCallDetail;
  error?: JsonValue | null;
}): Extract<ProviderTimelineItem, { type: "tool_call" }> {
  const base = {
    type: "tool_call" as const,
    id: params.id,
    callId: params.id,
    name: params.name,
    detail: params.detail,
  };
  if (params.status === "failed") {
    return {
      ...base,
      status: "failed",
      error: params.error ?? { message: "Tool failed" },
    };
  }
  return { ...base, status: params.status, error: null };
}

function resolveGeminiDir(
  home: string,
  geminiDirFlag: string | undefined,
): string {
  if (!geminiDirFlag) return path.resolve(home, ".gemini");
  return path.isAbsolute(geminiDirFlag)
    ? path.resolve(geminiDirFlag)
    : path.resolve(home, geminiDirFlag);
}

function readFlagValue(
  args: readonly string[],
  names: readonly string[],
): string | undefined {
  let result: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (names.includes(arg)) {
      if (index + 1 < args.length) {
        result = args[index + 1]!;
        index += 1;
      }
      continue;
    }
    for (const name of names) {
      const prefix = `${name}=`;
      if (arg.startsWith(prefix)) {
        result = arg.slice(prefix.length);
      }
    }
  }
  return result;
}

function hasRemoteAgentFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--remote-agent" || arg === "--remote_agent") return true;
    if (
      arg.startsWith("--remote-agent=") ||
      arg.startsWith("--remote_agent=")
    ) {
      const value = arg
        .slice(arg.indexOf("=") + 1)
        .trim()
        .toLowerCase();
      if (value !== "false" && value !== "0") return true;
    }
  }
  return false;
}

/**
 * Resolves Antigravity's local app data directory from launch flags and environment, matching
 * `agy acp` defaults (`~/.gemini/antigravity-cli`). Returns `null` for `--remote-agent` launches.
 */
export function resolveAntigravityAppDataDir(
  launch: Pick<ProviderLaunch, "args" | "env">,
): string | null {
  if (hasRemoteAgentFlag(launch.args)) return null;
  const geminiDirFlag = readFlagValue(launch.args, [
    "--gemini-dir",
    "--gemini_dir",
  ])?.trim();
  const appDataDirFlag = readFlagValue(launch.args, [
    "--app-data-dir",
    "--app_data_dir",
  ])?.trim();
  const home = launch.env.HOME || launch.env.USERPROFILE || homedir();

  if (appDataDirFlag && path.isAbsolute(appDataDirFlag)) {
    return path.resolve(appDataDirFlag);
  }
  const geminiDir = resolveGeminiDir(home, geminiDirFlag);

  if (appDataDirFlag) {
    return path.resolve(geminiDir, appDataDirFlag);
  }
  if (!geminiDirFlag && launch.env.ANTIGRAVITY_HOME?.trim()) {
    return path.resolve(launch.env.ANTIGRAVITY_HOME.trim());
  }
  return path.resolve(geminiDir, "antigravity-cli");
}

export function defaultTranscriptPath(
  appDataDir: string,
  sessionId: string,
): string {
  return path.join(
    appDataDir,
    "brain",
    sessionId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

export function fileUriToLocalPath(uri: string | undefined): string | null {
  if (!uri) return null;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return null;
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

export function resolveChildTranscriptPath(
  appDataDir: string,
  childId: string,
  logAbsoluteUri?: string,
): string | null {
  if (!isSafeSessionId(childId)) return null;
  if (logAbsoluteUri === undefined)
    return defaultTranscriptPath(appDataDir, childId);
  // URL parsing normalizes dot segments, so reject them before conversion.
  if (/(?:^|[\\/])(?:\.|%2e){1,2}(?:[\\/]|$)/i.test(logAbsoluteUri))
    return null;
  const filePath = fileUriToLocalPath(logAbsoluteUri);
  return filePath &&
    path.basename(filePath) === "transcript.jsonl" &&
    inSession({ appDataDir, sessionId: childId, filePath })
    ? filePath
    : null;
}

export class JsonlFileReader {
  private offset = 0;
  private pending = new JsonlLines();
  private readonly file: ActivityFile;
  lastRead: ReadStatus = "missing";

  constructor(
    appDataDir: string,
    sessionId: string,
    filePath = defaultTranscriptPath(appDataDir, sessionId),
  ) {
    this.file = { appDataDir, sessionId, filePath };
  }

  retire(): void {
    this.pending = new JsonlLines();
  }

  async seekToEnd(signal?: AbortSignal): Promise<ReadStatus> {
    let handle;
    try {
      const opened = await openActivityFile(this.file, signal);
      handle = opened.handle;
      signal?.throwIfAborted();
      const size = opened.info.size;
      const tail = Buffer.alloc(1);
      if (size && !(await handle.read(tail, 0, 1, size - 1)).bytesRead)
        return "error";
      signal?.throwIfAborted();
      this.offset = size;
      this.pending = new JsonlLines(size > 0 && tail[0] !== 0x0a);
      return "ok";
    } catch (error) {
      return readFailure(error);
    } finally {
      await handle?.close();
    }
  }

  async readNewLines(signal?: AbortSignal): Promise<string[]> {
    const lines: string[] = [];
    let handle;
    try {
      const opened = await openActivityFile(this.file, signal);
      handle = opened.handle;
      signal?.throwIfAborted();
      const limit = opened.info.size;
      if (limit < this.offset) {
        this.offset = 0;
        this.pending = new JsonlLines();
      }
      while (!signal?.aborted && this.offset < limit) {
        const chunkSize = Math.min(READ_CHUNK_BYTES, limit - this.offset);
        const buffer = Buffer.allocUnsafe(chunkSize);
        const { bytesRead } = await handle.read(
          buffer,
          0,
          chunkSize,
          this.offset,
        );
        signal?.throwIfAborted();
        if (!bytesRead) throw new Error("Transcript truncated during read");
        this.offset += bytesRead;
        this.pending.push(buffer.subarray(0, bytesRead), (line) =>
          lines.push(line),
        );
      }
      this.lastRead = "ok";
    } catch (error) {
      this.lastRead = readFailure(error);
    } finally {
      await handle?.close();
    }
    return lines;
  }
}

export function parseRawStep(line: string): RawTranscriptStep | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return parsed as RawTranscriptStep;
  } catch {
    return null;
  }
}

export function parseRawToolCalls(
  step: RawTranscriptStep,
): RawTranscriptToolCall[] {
  if (!Array.isArray(step.tool_calls)) return [];
  return step.tool_calls.filter(
    (entry): entry is RawTranscriptToolCall =>
      typeof entry === "object" && entry !== null && !Array.isArray(entry),
  );
}

function toJsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return typeof value === "number" && !Number.isFinite(value) ? null : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => toJsonValue(entry));
  }
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) out[key] = toJsonValue(entry);
    }
    return out;
  }
  return String(value);
}

const JSON_SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

const JSON_UNICODE_ESCAPE_RE = /^[0-9a-fA-F]{4}$/;

function decodeTruncatedJsonString(value: string): string {
  let out = "";
  for (let i = 1; i < value.length; i += 1) {
    const char = value[i]!;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = value[i + 1];
    if (next === undefined) break;
    if (next === "u") {
      const hex = value.slice(i + 2, i + 6);
      if (!JSON_UNICODE_ESCAPE_RE.test(hex)) break;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 5;
      continue;
    }
    out += JSON_SIMPLE_ESCAPES[next] ?? next;
    i += 1;
  }
  return out;
}

export function decodeTranscriptArgs(rawArgs: unknown): JsonValue {
  if (
    typeof rawArgs !== "object" ||
    rawArgs === null ||
    Array.isArray(rawArgs)
  ) {
    return {};
  }
  const decoded: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    if (typeof value === "string") {
      try {
        decoded[key] = toJsonValue(JSON.parse(value));
        continue;
      } catch {
        decoded[key] = value.startsWith('"')
          ? decodeTruncatedJsonString(value)
          : value;
        continue;
      }
    }
    if (value !== undefined) decoded[key] = toJsonValue(value);
  }
  return decoded;
}

export function stripTimestampHeaders(content: string): string {
  return content.replace(TIMESTAMP_HEADER_RE, "");
}

function extractBraceJsonObject(
  text: string,
  fromIndex: number,
): string | null {
  const start = text.indexOf("{", fromIndex);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

export function parseCreatedSubagent(
  content: string,
): CreatedSubagentRecord | null {
  const markerIndex = content.indexOf(SUBAGENT_CREATED_MARKER);
  if (markerIndex < 0) return null;
  const jsonText = extractBraceJsonObject(
    content,
    markerIndex + SUBAGENT_CREATED_MARKER.length,
  );
  if (!jsonText) return null;
  try {
    const parsed = createdSubagentSchema.safeParse(JSON.parse(jsonText));
    if (!parsed.success || !isSafeSessionId(parsed.data.conversationId))
      return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export function parseManagedSubagentsList(
  content: string,
): z.infer<typeof activeSubagentListSchema> | null {
  const match = MANAGE_LIST_MARKER_RE.exec(content);
  if (!match) return null;
  const rest = content.slice(match[0].length);
  const newline = rest.indexOf("\n");
  const jsonLine = (newline >= 0 ? rest.slice(0, newline) : rest).trim();
  if (!jsonLine.startsWith("[")) return null;
  try {
    const parsed = activeSubagentListSchema.safeParse(JSON.parse(jsonLine));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function parseInvokeSubagentInput(
  input: JsonValue,
): AntigravityInvokeSubagentInput | undefined {
  const parsed = invokeSubagentSchema.safeParse(input).data;
  if (!parsed) return undefined;
  const result: AntigravityInvokeSubagentInput = {
    typeName: trimmedString(parsed.TypeName),
    role: trimmedString(parsed.Role),
    model: trimmedString(parsed.Model),
    prompt: trimmedString(parsed.Prompt),
    workspace: trimmedString(parsed.Workspace),
  };
  if (
    !result.typeName &&
    !result.role &&
    !result.model &&
    !result.prompt &&
    !result.workspace
  ) {
    return undefined;
  }
  return result;
}

export function parseSendMessageInput(
  input: JsonValue,
): AntigravitySendMessageInput | undefined {
  const parsed = sendMessageSchema.safeParse(input).data;
  if (!parsed) return undefined;
  const recipient = trimmedString(parsed.Recipient);
  const message = trimmedString(parsed.Message);
  if (!recipient && !message) return undefined;
  return { recipient, message };
}

export function parseManageSubagentsInput(
  input: JsonValue,
): AntigravityManageSubagentsInput | undefined {
  const parsed = manageSubagentsSchema.safeParse(input).data;
  if (!parsed) return undefined;
  const action = trimmedString(parsed.Action);
  const conversationIds = parsed.ConversationIds?.map((id) => id.trim()).filter(
    Boolean,
  );
  if (!action && (!conversationIds || conversationIds.length === 0))
    return undefined;
  return {
    action,
    ...(conversationIds && conversationIds.length > 0
      ? { conversationIds }
      : {}),
  };
}

function parseTranscriptCommandOutput(outputText: string | undefined): {
  output?: string;
  exitCode?: number;
} {
  if (!outputText) return {};
  const exitMatch = /^Command exited with code (-?\d+)\.(?:\r?\n|$)/.exec(
    outputText,
  );
  const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
  const commandOutputMatch = /\r?\nCommand output:\r?\n([\s\S]*)$/.exec(
    outputText,
  );
  if (commandOutputMatch) {
    return { exitCode, output: commandOutputMatch[1] };
  }
  if (exitMatch) {
    const rest = outputText.slice(exitMatch[0].length).trim();
    if (!rest || rest === "No output from the command.") return { exitCode };
    return { exitCode, output: rest };
  }
  return { output: outputText };
}

function stripToolSummary(input: JsonValue): JsonValue {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const { toolSummary: _summary, ...args } = input;
    return args;
  }
  return input;
}

function readLineLimit(
  offset: number | undefined,
  end: number | undefined,
): number | undefined {
  return offset !== undefined && end !== undefined && end >= offset
    ? end - offset + 1
    : undefined;
}

export function mapTranscriptToolDetail(
  name: string,
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail {
  if (isBoardTool(name)) return boardDetail(name, input);
  if (name === "define_subagent") {
    const safe = publicDefinition(input);
    return botDetail(
      boundedField(safe.Name) ?? "Define subagent",
      boundedField(safe.Description),
    );
  }
  const detail = mapTranscriptDetail(name, input, outputText);
  if (detail) return detail;
  return {
    type: "unknown",
    input: name.startsWith("mcp_") ? stripToolSummary(input) : input,
    output: outputText ?? null,
  };
}

function mapTranscriptDetail(
  name: string,
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail | undefined {
  switch (name) {
    case "invoke_subagent": {
      const parsed = parseInvokeSubagentInput(input);
      if (!parsed) return undefined;
      const label = [
        parsed.role ?? parsed.typeName ?? "Invoke subagent",
        parsed.model && `(${parsed.model})`,
      ]
        .filter(Boolean)
        .join(" ");
      const header = [
        parsed.role && `Role: ${parsed.role}`,
        parsed.typeName && `Type: ${parsed.typeName}`,
        parsed.model && `Model: ${parsed.model}`,
        parsed.workspace && `Workspace: ${parsed.workspace}`,
      ]
        .filter(Boolean)
        .join("\n");
      return botDetail(
        label,
        header,
        boundedField(parsed.prompt),
        boundedField(outputText),
      );
    }
    case "send_message": {
      const parsed = parseSendMessageInput(input);
      if (!parsed) return undefined;
      return botDetail(
        parsed.recipient ? `To ${parsed.recipient}` : "Send message",
        boundedField(parsed.message),
      );
    }
    case "manage_subagents": {
      const parsed = parseManageSubagentsInput(input);
      const out = boundedField(outputText);
      if (!parsed && !out) return undefined;
      const count = parsed?.conversationIds?.length
        ? ` (${parsed.conversationIds.length})`
        : "";
      const header = [
        parsed?.action && `Action: ${parsed.action}`,
        parsed?.conversationIds?.length &&
          `Conversation IDs: ${parsed.conversationIds.join(", ")}`,
      ]
        .filter(Boolean)
        .join("\n");
      return botDetail(
        `${parsed?.action ?? "Manage subagents"}${count}`,
        header,
        out,
      );
    }
    case "run_command": {
      const parsed = shellInputSchema.safeParse(input).data;
      if (!parsed) return undefined;
      const { output, exitCode } = parseTranscriptCommandOutput(outputText);
      return { type: "shell", command: parsed.CommandLine, output, exitCode };
    }
    case "read_file": {
      const parsed = fileReadSchema.safeParse(input).data;
      if (!parsed?.Path) return undefined;
      return {
        type: "read",
        filePath: parsed.Path,
        offset: parsed.StartLine,
        limit: readLineLimit(parsed.StartLine, parsed.EndLine),
        ...(outputText !== undefined ? { content: outputText } : {}),
      };
    }
    case "edit_file": {
      const parsed = fileEditSchema.safeParse(input).data;
      if (!parsed?.Path) return undefined;
      return {
        type: "edit",
        filePath: parsed.Path,
        oldString: parsed.Target ?? parsed.Edits?.[0]?.Target,
        newString: parsed.Replacement ?? parsed.Edits?.[0]?.Replacement,
      };
    }
    case "write_file": {
      const parsed = fileWriteSchema.safeParse(input).data;
      if (!parsed) return undefined;
      return { type: "write", filePath: parsed.Path, content: parsed.Content };
    }
    case "search_web": {
      const parsed = webSearchSchema.safeParse(input).data;
      if (!parsed) return undefined;
      return {
        type: "search",
        toolName: "web_search",
        query: parsed.query,
        ...(outputText !== undefined ? { content: outputText } : {}),
      };
    }
    default:
      return undefined;
  }
}

export function extractUserInputText(content: string): string {
  const match = USER_REQUEST_RE.exec(content);
  return (match ? match[1]! : content).trim();
}

export function extractSystemMessageBody(content: string): string {
  const match = SYSTEM_MESSAGE_CONTENT_RE.exec(content);
  return (match ? match[1]! : content).trim();
}

export function isIncomingMessageStep(step: RawTranscriptStep): boolean {
  if (step.type !== "SYSTEM_MESSAGE" || typeof step.content !== "string")
    return false;
  const sender = SENDER_RE.exec(step.content)?.[1];
  return sender !== undefined && sender !== "system";
}

export function parseIsoTimestamp(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const parsed = Date.parse(raw.trim());
  return Number.isNaN(parsed) ? null : parsed;
}

export function messageTimestamp(content: unknown): number | null {
  if (typeof content !== "string") return null;
  const raw = MESSAGE_TIMESTAMP_RE.exec(content)?.[1];
  return parseIsoTimestamp(raw);
}

export function stepCompletedTimestamp(
  rawStepContent: unknown,
  stepCreatedAt: unknown,
): number | null {
  if (typeof rawStepContent === "string") {
    const headerBlock = TIMESTAMP_HEADER_RE.exec(rawStepContent)?.[0];
    if (headerBlock) {
      const completedAt = parseIsoTimestamp(
        COMPLETED_AT_HEADER_RE.exec(headerBlock)?.[1],
      );
      if (completedAt !== null) return completedAt;
      const createdAt = parseIsoTimestamp(
        CREATED_AT_HEADER_RE.exec(headerBlock)?.[1],
      );
      if (createdAt !== null) return createdAt;
    }
  }
  return parseIsoTimestamp(stepCreatedAt);
}

export function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function trimmedString(value: unknown): string | undefined {
  return isNonBlankString(value) ? value.trim() : undefined;
}

export function genericToolStatus(
  stepStatus: string | undefined,
): "completed" | "canceled" | "failed" {
  if (stepStatus === "ERROR") return "failed";
  if (stepStatus === "CANCELED") return "canceled";
  return "completed";
}
