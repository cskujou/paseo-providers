import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";

const DEFAULT_SLASH_COMMANDS = [
  "teamwork",
  "swarm",
  "plan",
  "compact",
  "goal",
  "schedule",
  "browser",
  "grill-me",
  "learn",
  "boost",
  "review",
] as const;

const DEFAULT_COMMAND_SET: ReadonlySet<string> = new Set(
  DEFAULT_SLASH_COMMANDS,
);
const CHAT_HISTORY_BLOCK_RE =
  /<chat-history-summary>[\s\S]*?<\/chat-history-summary>/g;
const URL_TOKEN = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"'`]+/;
const PATH_TOKEN = /\/[\p{L}\p{M}\p{N}._~%+-]+\/[\p{L}\p{M}\p{N}._~%+/-]*/u;
const COMMAND_TOKEN =
  /(?<![A-Za-z0-9._~:/\\-])\/([A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)*)(?![A-Za-z0-9_/-]|\.[\p{L}\p{N}])/u;
const SLASH_TOKEN_RE = new RegExp(
  [URL_TOKEN.source, PATH_TOKEN.source, COMMAND_TOKEN.source].join("|"),
  "gu",
);
const FULLWIDTH_SOLIDUS = "\uFF0F";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Neutralize standalone slash-command tokens inside Paseo `<chat-history-summary>`
 * blocks so `agy acp`'s slash-command scanner does not execute quoted commands from
 * prior conversations while leaving user text outside the block and file paths intact.
 */
export function sanitizeChatHistoryText(
  text: string,
  knownCommands: ReadonlySet<string> = DEFAULT_COMMAND_SET,
): string {
  if (!text.includes("<chat-history-summary>")) return text;
  return text.replace(CHAT_HISTORY_BLOCK_RE, (block) =>
    block.replace(SLASH_TOKEN_RE, (match, name: string | undefined) =>
      name && knownCommands.has(name.toLowerCase())
        ? `${FULLWIDTH_SOLIDUS}${name}`
        : match,
    ),
  );
}

export class PromptSanitizer {
  private readonly commandsBySession = new Map<string, Set<string>>();

  observeInbound(frame: AcpStreamMessage): void {
    const message = asRecord(frame);
    if (!message || message.method !== "session/update") return;
    const params = asRecord(message.params);
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) return;
    const update = asRecord(params?.update);
    if (!update || update.sessionUpdate !== "available_commands_update") return;
    if (!Array.isArray(update.availableCommands)) return;

    const commands = new Set<string>(DEFAULT_SLASH_COMMANDS);
    for (const entry of update.availableCommands) {
      const rawName = asRecord(entry)?.name;
      if (typeof rawName !== "string") continue;
      const normalized = rawName.trim().replace(/^\/+/, "").toLowerCase();
      if (normalized.length > 0) commands.add(normalized);
    }
    this.commandsBySession.set(sessionId, commands);
  }

  sanitizePromptBlocks(
    sessionId: string,
    prompt: readonly Record<string, unknown>[],
  ): readonly Record<string, unknown>[] {
    const knownCommands =
      this.commandsBySession.get(sessionId) ?? DEFAULT_COMMAND_SET;
    let changed = false;
    const next = prompt.map((block) => {
      const record = asRecord(block);
      if (record?.type !== "text" || typeof record.text !== "string")
        return block;
      const sanitized = sanitizeChatHistoryText(record.text, knownCommands);
      if (sanitized === record.text) return block;
      changed = true;
      return { ...block, text: sanitized };
    });
    return changed ? next : prompt;
  }

  sanitizeOutbound(frame: Record<string, unknown>): Record<string, unknown> {
    if (frame.method !== "session/prompt") return frame;
    const params = asRecord(frame.params);
    const sessionId = params?.sessionId;
    const prompt = params?.prompt;
    if (typeof sessionId !== "string" || !Array.isArray(prompt)) return frame;
    const nextPrompt = this.sanitizePromptBlocks(
      sessionId,
      prompt as readonly Record<string, unknown>[],
    );
    if (nextPrompt === prompt) return frame;
    return {
      ...frame,
      params: {
        ...params,
        prompt: nextPrompt,
      },
    };
  }

  clear(): void {
    this.commandsBySession.clear();
  }
}
